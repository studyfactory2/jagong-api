import { BadRequestException, Injectable } from '@nestjs/common';
import {
  AttendanceStatus,
  CamAlertStatus,
  MemberStatus,
  Prisma,
  Role,
  StudyIntervalState,
  StudySessionEndReason,
  StudyTransitionSource,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { fenceMemberActivity } from '../../../database/member-activity-fence';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { CamSessionDto } from '../../../libs/dto/cam-session/cam-session';
import { seoulDateOnly, startOfSeoulDay } from '../../../libs/seoul-time';
import { VerifiedAttendanceService } from '../../attendance/services/verified-attendance.service';
import { StudyTimeService } from '../../study-time/study-time.service';
import { LIVEKIT_RECONCILIATION_ALERT_PREFIX } from '../domain/livekit-reconciliation.constants';
import { LiveKitCameraPresenceService } from './livekit-camera-presence.service';

const DAILY_WORK_ROOM_SLOT = 0;

type ParticipantBindingResult = 'BOUND' | 'STALE' | 'INELIGIBLE';

class CameraBindingChangedError extends Error {}

@Injectable()
export class LiveKitCameraBindingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly presence: LiveKitCameraPresenceService,
    private readonly studyTime: StudyTimeService,
    private readonly verifiedAttendance: VerifiedAttendanceService,
  ) {}

  // Store the current Seoul calendar date as UTC midnight for @db.Date fields.
  private today(referenceAt: Date = new Date()): Date {
    return seoulDateOnly(referenceAt);
  }

  // The frontend calls this when the active study period changes while the
  // student's all-day camera session is still connected. This keeps attendance
  // correct without asking students to leave/re-enter every period.
  public async syncAttendance(
    userId: string,
    slot?: number,
  ): Promise<CamSessionDto> {
    const referenceAt = new Date();
    const session = await this.prisma.camSession.findFirst({
      where: {
        userId,
        slot: DAILY_WORK_ROOM_SLOT,
        leftAt: null,
        liveKitCameraTrackSid: { not: null },
      },
      orderBy: { joinedAt: 'desc' },
    });

    if (!session || session.leftAt || !session.liveKitCameraTrackSid) {
      throw new BadRequestException(
        '작업장 입장 후 출석을 기록할 수 있습니다.',
      );
    }

    await this.verifiedAttendance.syncCurrentStudyPeriod(
      userId,
      slot,
      referenceAt,
    );
    return this.withoutInternalAlertCount(session);
  }

  // Compatibility endpoint. A caller must prove which LiveKit participant it
  // is closing; requests without an exact SID cannot affect current presence.
  public async leave(userId: string, participantSid?: string, _slot?: number) {
    if (!participantSid) {
      return {
        ok: true,
        ignored: true,
        reason: 'missing_participant_sid',
      };
    }

    const session = await this.prisma.camSession.findUnique({
      where: { liveKitParticipantSid: participantSid },
      select: {
        userId: true,
        slot: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        liveKitBindingAt: true,
        user: { select: { branchId: true } },
      },
    });

    if (
      !session ||
      session.userId !== userId ||
      session.slot !== DAILY_WORK_ROOM_SLOT
    ) {
      return {
        ok: true,
        ignored: true,
        reason: 'stale_or_unknown_participant',
      };
    }

    const occurredAt = new Date();
    const roomSid = session.liveKitRoomSid;
    if (!roomSid) {
      return {
        ok: true,
        ignored: true,
        reason: 'missing_room_binding',
      };
    }

    if (!session.liveKitCameraTrackSid) {
      const cleared = await this.prisma.camSession.updateMany({
        where: {
          userId,
          slot: DAILY_WORK_ROOM_SLOT,
          liveKitRoomSid: roomSid,
          liveKitParticipantSid: participantSid,
          liveKitCameraTrackSid: null,
          OR: [
            { liveKitBindingAt: null },
            { liveKitBindingAt: { lte: occurredAt } },
          ],
        },
        data: {
          leftAt: occurredAt,
          liveKitRoomSid: null,
          liveKitParticipantSid: null,
          liveKitBindingAt: occurredAt,
        },
      });
      return {
        ok: true,
        ignored: cleared.count === 0,
        reason: cleared.count === 0 ? 'stale_participant' : 'no_camera_track',
      };
    }

    const closed = await this.closeExactCameraBinding({
      userId,
      branchId: session.user.branchId,
      roomSid,
      participantSid,
      trackSid: session.liveKitCameraTrackSid,
      reason: StudySessionEndReason.USER_LEFT,
      clearParticipant: true,
      occurredAt,
    });

    return {
      ok: true,
      ignored: !closed,
      reason: closed ? undefined : 'stale_camera_binding',
    };
  }

  public async bindParticipantForToday(
    userId: string,
    roomSid: string,
    participantSid: string,
    boundAt: Date,
    expectedBranchId: string,
  ): Promise<ParticipantBindingResult> {
    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        if (
          !expectedBranchId ||
          !(await this.isEligibleMemberAt(
            tx,
            userId,
            boundAt,
            expectedBranchId,
            true,
          ))
        )
          return 'INELIGIBLE';

        return (await this.bindParticipantInTransaction(
          tx,
          userId,
          roomSid,
          participantSid,
          boundAt,
        ))
          ? 'BOUND'
          : 'STALE';
      },
      '작업장 입장 상태가 동시에 변경되었습니다. 다시 시도해주세요.',
    );
  }

  // Cleanup must retain an ineligible participant for reconciliation retries.
  // This is tracking only: it does not activate a camera or create study time.
  public async trackParticipantForEviction(
    userId: string,
    roomSid: string,
    participantSid: string,
    boundAt: Date,
  ): Promise<boolean> {
    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        return await this.bindParticipantInTransaction(
          tx,
          userId,
          roomSid,
          participantSid,
          boundAt,
        );
      },
      '작업장 퇴장 연결 상태가 동시에 변경되었습니다. 다시 확인해주세요.',
    );
  }

  private async bindParticipantInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    roomSid: string,
    participantSid: string,
    boundAt: Date,
  ): Promise<boolean> {
    const date = this.today();
    const session = await tx.camSession.upsert({
      where: {
        userId_date_slot: {
          userId,
          date,
          slot: DAILY_WORK_ROOM_SLOT,
        },
      },
      create: {
        userId,
        date,
        slot: DAILY_WORK_ROOM_SLOT,
        joinedAt: boundAt,
        leftAt: boundAt,
        liveKitRoomSid: roomSid,
        liveKitParticipantSid: participantSid,
        liveKitBindingAt: boundAt,
      },
      update: {},
      select: {
        id: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        liveKitBindingAt: true,
      },
    });

    if (
      session.liveKitRoomSid === roomSid &&
      session.liveKitParticipantSid === participantSid &&
      (!session.liveKitBindingAt ||
        session.liveKitBindingAt.getTime() <= boundAt.getTime())
    ) {
      return true;
    }
    if (session.liveKitParticipantSid || session.liveKitCameraTrackSid) {
      return false;
    }

    const bound = await tx.camSession.updateMany({
      where: {
        id: session.id,
        liveKitRoomSid: null,
        liveKitParticipantSid: null,
        liveKitCameraTrackSid: null,
        OR: [
          { liveKitBindingAt: null },
          { liveKitBindingAt: { lte: boundAt } },
        ],
      },
      data: {
        leftAt: boundAt,
        liveKitRoomSid: roomSid,
        liveKitParticipantSid: participantSid,
        liveKitBindingAt: boundAt,
      },
    });
    return bound.count === 1;
  }

  public async pauseReconciledCameraBinding(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    trackSid: string;
    occurredAt: Date;
  }): Promise<boolean> {
    try {
      const pausedByThisCall = await runSerializableTransaction(
        this.prisma,
        async (tx) => {
          await fenceMemberActivity(tx, input.userId);
          const current = await tx.camSession.findUnique({
            where: { id: input.sessionId },
            select: {
              id: true,
              userId: true,
              slot: true,
              leftAt: true,
              liveKitRoomSid: true,
              liveKitParticipantSid: true,
              liveKitCameraTrackSid: true,
              liveKitBindingAt: true,
            },
          });
          if (
            !current ||
            current.userId !== input.userId ||
            current.slot !== DAILY_WORK_ROOM_SLOT ||
            !this.sameInstant(current.leftAt, input.expectedLeftAt) ||
            current.liveKitRoomSid !== input.roomSid ||
            current.liveKitParticipantSid !== input.participantSid ||
            current.liveKitCameraTrackSid !== input.trackSid ||
            !this.sameInstant(
              current.liveKitBindingAt,
              input.expectedBindingAt,
            ) ||
            (current.liveKitBindingAt &&
              input.occurredAt.getTime() < current.liveKitBindingAt.getTime())
          ) {
            throw new CameraBindingChangedError();
          }

          const pausedAt = current.leftAt ?? input.occurredAt;
          const pausedByCurrentCall = current.leftAt === null;
          const paused = await tx.camSession.updateMany({
            where: {
              id: current.id,
              userId: input.userId,
              slot: DAILY_WORK_ROOM_SLOT,
              leftAt: input.expectedLeftAt,
              liveKitRoomSid: input.roomSid,
              liveKitParticipantSid: input.participantSid,
              liveKitCameraTrackSid: input.trackSid,
              liveKitBindingAt: input.expectedBindingAt,
            },
            data: {
              leftAt: pausedAt,
            },
          });
          if (paused.count === 0) {
            throw new CameraBindingChangedError();
          }

          const exactStudyBinding = await tx.studySession.findUnique({
            where: { liveKitCameraTrackSid: input.trackSid },
            select: {
              id: true,
              userId: true,
              endedAt: true,
              openUserKey: true,
              liveKitRoomSid: true,
              liveKitParticipantSid: true,
            },
          });
          const exactStudySessionId =
            exactStudyBinding &&
            exactStudyBinding.userId === input.userId &&
            exactStudyBinding.endedAt === null &&
            exactStudyBinding.openUserKey === input.userId &&
            exactStudyBinding.liveKitRoomSid === input.roomSid &&
            exactStudyBinding.liveKitParticipantSid === input.participantSid
              ? exactStudyBinding.id
              : null;

          const study =
            await this.studyTime.pauseForVerifiedCameraInTransaction(
              tx,
              input.userId,
              input.roomSid,
              input.participantSid,
              input.trackSid,
              input.occurredAt,
            );
          if (
            study.active &&
            (study.sessionId !== exactStudySessionId ||
              study.source !== StudyTransitionSource.SYSTEM)
          ) {
            throw new CameraBindingChangedError();
          }

          return pausedByCurrentCall;
        },
        '카메라 연결 상태가 동시에 변경되었습니다. 다시 확인해 주세요.',
        ['P2002', 'P2034'],
      );

      if (pausedByThisCall) {
        await this.presence.emitCameraLeaveIfInactive(
          input.userId,
          input.branchId,
          input.trackSid,
        );
      }
      return true;
    } catch (error) {
      if (error instanceof CameraBindingChangedError) return false;
      throw error;
    }
  }

  public async deactivateIneligibleReconciledCameraBinding(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    expectedTrackSid: string | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    occurredAt: Date;
  }): Promise<{ leftAt: Date; bindingAt: Date } | null> {
    try {
      const result = await runSerializableTransaction(
        this.prisma,
        async (tx) => {
          await fenceMemberActivity(tx, input.userId);
          const current = await tx.camSession.findUnique({
            where: { id: input.sessionId },
            select: {
              id: true,
              userId: true,
              slot: true,
              leftAt: true,
              liveKitRoomSid: true,
              liveKitParticipantSid: true,
              liveKitCameraTrackSid: true,
              liveKitBindingAt: true,
            },
          });
          if (
            !current ||
            current.userId !== input.userId ||
            current.slot !== DAILY_WORK_ROOM_SLOT ||
            !this.sameInstant(current.leftAt, input.expectedLeftAt) ||
            current.liveKitRoomSid !== input.roomSid ||
            current.liveKitParticipantSid !== input.participantSid ||
            current.liveKitCameraTrackSid !== input.expectedTrackSid ||
            !this.sameInstant(current.liveKitBindingAt, input.expectedBindingAt)
          ) {
            throw new CameraBindingChangedError();
          }

          if (
            await this.isEligibleMemberAt(tx, input.userId, input.occurredAt)
          ) {
            return {
              deactivated: false,
              wasActive: false,
              leftAt: null,
              bindingAt: null,
            };
          }

          const leftAt = current.leftAt ?? input.occurredAt;
          const deactivated = await tx.camSession.updateMany({
            where: {
              id: current.id,
              userId: input.userId,
              slot: DAILY_WORK_ROOM_SLOT,
              leftAt: input.expectedLeftAt,
              liveKitRoomSid: input.roomSid,
              liveKitParticipantSid: input.participantSid,
              liveKitCameraTrackSid: input.expectedTrackSid,
              liveKitBindingAt: input.expectedBindingAt,
            },
            data: {
              leftAt,
              liveKitCameraTrackSid: null,
              liveKitBindingAt: input.occurredAt,
            },
          });
          if (deactivated.count === 0) {
            throw new CameraBindingChangedError();
          }

          await this.studyTime.endCurrentForCameraInTransaction(
            tx,
            input.userId,
            StudySessionEndReason.DISCONNECTED,
            input.occurredAt,
          );
          await this.resolveReconciliationAlertsInTransaction(
            tx,
            current.id,
            input.occurredAt,
          );
          return {
            deactivated: true,
            wasActive: current.leftAt === null,
            leftAt,
            bindingAt: input.occurredAt,
          };
        },
        '이용권 종료 상태가 동시에 변경되었습니다. 다시 확인해 주세요.',
      );

      if (result.wasActive) {
        await this.presence.emitCameraLeaveIfInactive(
          input.userId,
          input.branchId,
          input.expectedTrackSid,
        );
      }
      return result.deactivated && result.leftAt && result.bindingAt
        ? {
            leftAt: result.leftAt,
            bindingAt: result.bindingAt,
          }
        : null;
    } catch (error) {
      if (error instanceof CameraBindingChangedError) return null;
      throw error;
    }
  }

  public async clearIneligibleReconciledParticipantBinding(input: {
    sessionId: string;
    expectedLeftAt: Date;
    expectedBindingAt: Date;
    userId: string;
    roomSid: string;
    participantSid: string;
    occurredAt: Date;
  }): Promise<boolean> {
    try {
      return await runSerializableTransaction(
        this.prisma,
        async (tx) => {
          await fenceMemberActivity(tx, input.userId);
          const current = await tx.camSession.findUnique({
            where: { id: input.sessionId },
            select: {
              id: true,
              userId: true,
              slot: true,
              leftAt: true,
              liveKitRoomSid: true,
              liveKitParticipantSid: true,
              liveKitCameraTrackSid: true,
              liveKitBindingAt: true,
            },
          });
          if (
            !current ||
            current.userId !== input.userId ||
            current.slot !== DAILY_WORK_ROOM_SLOT ||
            !this.sameInstant(current.leftAt, input.expectedLeftAt) ||
            current.liveKitRoomSid !== input.roomSid ||
            current.liveKitParticipantSid !== input.participantSid ||
            current.liveKitCameraTrackSid !== null ||
            !this.sameInstant(current.liveKitBindingAt, input.expectedBindingAt)
          ) {
            throw new CameraBindingChangedError();
          }
          if (
            await this.isEligibleMemberAt(tx, input.userId, input.occurredAt)
          ) {
            return false;
          }

          const cleared = await tx.camSession.updateMany({
            where: {
              id: current.id,
              userId: input.userId,
              slot: DAILY_WORK_ROOM_SLOT,
              leftAt: input.expectedLeftAt,
              liveKitRoomSid: input.roomSid,
              liveKitParticipantSid: input.participantSid,
              liveKitCameraTrackSid: null,
              liveKitBindingAt: input.expectedBindingAt,
            },
            data: {
              liveKitRoomSid: null,
              liveKitParticipantSid: null,
              liveKitBindingAt: input.occurredAt,
            },
          });
          if (cleared.count === 0) {
            throw new CameraBindingChangedError();
          }
          return true;
        },
        '이용권 종료 연결 상태가 동시에 변경되었습니다. 다시 확인해 주세요.',
      );
    } catch (error) {
      if (error instanceof CameraBindingChangedError) return false;
      throw error;
    }
  }

  public async resolveReconciledCameraAlerts(input: {
    sessionId: string;
    userId: string;
    roomSid: string;
    participantSid: string;
    trackSid: string;
    expectedBindingAt: Date | null;
    returnedAt: Date;
  }): Promise<boolean> {
    try {
      await runSerializableTransaction(
        this.prisma,
        async (tx) => {
          const current = await tx.camSession.findUnique({
            where: { id: input.sessionId },
            select: {
              userId: true,
              slot: true,
              leftAt: true,
              liveKitRoomSid: true,
              liveKitParticipantSid: true,
              liveKitCameraTrackSid: true,
              liveKitBindingAt: true,
            },
          });
          if (
            !current ||
            current.userId !== input.userId ||
            current.slot !== DAILY_WORK_ROOM_SLOT ||
            current.leftAt !== null ||
            current.liveKitRoomSid !== input.roomSid ||
            current.liveKitParticipantSid !== input.participantSid ||
            current.liveKitCameraTrackSid !== input.trackSid ||
            !this.sameInstant(current.liveKitBindingAt, input.expectedBindingAt)
          ) {
            throw new CameraBindingChangedError();
          }

          return await this.resolveReconciliationAlertsInTransaction(
            tx,
            input.sessionId,
            input.returnedAt,
          );
        },
        '카메라 알림 복구 상태가 동시에 변경되었습니다. 다시 확인해 주세요.',
      );

      return true;
    } catch (error) {
      if (error instanceof CameraBindingChangedError) return false;
      throw error;
    }
  }

  public async restoreReconciledCameraBinding(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    trackSid: string;
    occurredAt: Date;
  }): Promise<Date | null> {
    return await this.activateReconciledCameraBinding({
      ...input,
      expectedTrackSid: input.trackSid,
      nextTrackSid: input.trackSid,
    });
  }

  public async resumeMemberStudyForVerifiedCameraBinding(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    trackSid: string;
    occurredAt: Date;
    studyOccurredAt: Date;
  }): Promise<Date | null> {
    return await this.activateReconciledCameraBinding({
      ...input,
      expectedTrackSid: input.trackSid,
      nextTrackSid: input.trackSid,
      resumeMemberStudy: true,
    });
  }

  public async adoptReconciledCameraTrack(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    trackSid: string;
    occurredAt: Date;
  }): Promise<Date | null> {
    return await this.activateReconciledCameraBinding({
      ...input,
      expectedTrackSid: null,
      nextTrackSid: input.trackSid,
    });
  }

  public async switchReconciledCameraTrack(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    previousTrackSid: string;
    nextTrackSid: string;
    occurredAt: Date;
  }): Promise<Date | null> {
    if (input.previousTrackSid === input.nextTrackSid) {
      return await this.restoreReconciledCameraBinding({
        sessionId: input.sessionId,
        expectedLeftAt: input.expectedLeftAt,
        expectedBindingAt: input.expectedBindingAt,
        userId: input.userId,
        branchId: input.branchId,
        roomSid: input.roomSid,
        participantSid: input.participantSid,
        trackSid: input.nextTrackSid,
        occurredAt: input.occurredAt,
      });
    }

    return await this.activateReconciledCameraBinding({
      sessionId: input.sessionId,
      expectedLeftAt: input.expectedLeftAt,
      expectedBindingAt: input.expectedBindingAt,
      expectedTrackSid: input.previousTrackSid,
      nextTrackSid: input.nextTrackSid,
      userId: input.userId,
      branchId: input.branchId,
      roomSid: input.roomSid,
      participantSid: input.participantSid,
      occurredAt: input.occurredAt,
    });
  }

  public async switchReconciledParticipantBinding(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    userId: string;
    branchId: string | null;
    roomSid: string;
    previousParticipantSid: string;
    nextParticipantSid: string;
    previousTrackSid: string | null;
    nextTrackSid: string;
    occurredAt: Date;
  }): Promise<Date | null> {
    return await this.activateReconciledCameraBinding({
      sessionId: input.sessionId,
      expectedLeftAt: input.expectedLeftAt,
      expectedBindingAt: input.expectedBindingAt,
      expectedTrackSid: input.previousTrackSid,
      nextTrackSid: input.nextTrackSid,
      userId: input.userId,
      branchId: input.branchId,
      roomSid: input.roomSid,
      participantSid: input.previousParticipantSid,
      nextParticipantSid: input.nextParticipantSid,
      occurredAt: input.occurredAt,
    });
  }

  public async switchReconciledRoomBinding(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    userId: string;
    branchId: string | null;
    previousRoomSid: string;
    nextRoomSid: string;
    previousParticipantSid: string;
    nextParticipantSid: string;
    previousTrackSid: string | null;
    nextTrackSid: string;
    occurredAt: Date;
  }): Promise<Date | null> {
    return await this.activateReconciledCameraBinding({
      sessionId: input.sessionId,
      expectedLeftAt: input.expectedLeftAt,
      expectedBindingAt: input.expectedBindingAt,
      expectedTrackSid: input.previousTrackSid,
      nextTrackSid: input.nextTrackSid,
      userId: input.userId,
      branchId: input.branchId,
      roomSid: input.previousRoomSid,
      nextRoomSid: input.nextRoomSid,
      participantSid: input.previousParticipantSid,
      nextParticipantSid: input.nextParticipantSid,
      occurredAt: input.occurredAt,
    });
  }

  public async activateReconciledCameraBinding(input: {
    sessionId: string;
    expectedLeftAt: Date | null;
    expectedBindingAt: Date | null;
    expectedTrackSid: string | null;
    nextTrackSid: string;
    userId: string;
    branchId: string | null;
    roomSid: string;
    nextRoomSid?: string;
    participantSid: string;
    nextParticipantSid?: string;
    occurredAt: Date;
    studyOccurredAt?: Date;
    resumeMemberStudy?: boolean;
  }): Promise<Date | null> {
    const nextRoomSid = input.nextRoomSid ?? input.roomSid;
    const nextParticipantSid = input.nextParticipantSid ?? input.participantSid;
    try {
      const result = await runSerializableTransaction(
        this.prisma,
        async (tx) => {
          await fenceMemberActivity(tx, input.userId);
          const current = await tx.camSession.findUnique({
            where: { id: input.sessionId },
            select: {
              id: true,
              userId: true,
              slot: true,
              leftAt: true,
              liveKitRoomSid: true,
              liveKitParticipantSid: true,
              liveKitCameraTrackSid: true,
              liveKitBindingAt: true,
            },
          });
          if (
            !current ||
            current.userId !== input.userId ||
            current.slot !== DAILY_WORK_ROOM_SLOT ||
            !this.sameInstant(current.leftAt, input.expectedLeftAt) ||
            current.liveKitRoomSid !== input.roomSid ||
            current.liveKitParticipantSid !== input.participantSid ||
            current.liveKitCameraTrackSid !== input.expectedTrackSid ||
            !this.sameInstant(
              current.liveKitBindingAt,
              input.expectedBindingAt,
            ) ||
            (current.liveKitBindingAt &&
              input.occurredAt.getTime() < current.liveKitBindingAt.getTime())
          ) {
            throw new CameraBindingChangedError();
          }

          const eligible = await this.isEligibleMemberAt(
            tx,
            input.userId,
            input.occurredAt,
            input.branchId,
            true,
          );
          if (!eligible) {
            const closedAt = new Date();
            // A delayed event can be outside today's allowed period even when
            // the member is eligible now. Do not rewrite current activity for it.
            if (
              await this.isEligibleMemberAt(
                tx,
                input.userId,
                closedAt,
                input.branchId,
                true,
              )
            )
              throw new CameraBindingChangedError();

            // Access loss is observed now, not at the replayed event timestamp.
            // StudyTime caps this at membershipEnd without erasing valid time.
            const deactivated = await tx.camSession.updateMany({
              where: {
                id: current.id,
                userId: input.userId,
                slot: DAILY_WORK_ROOM_SLOT,
                leftAt: input.expectedLeftAt,
                liveKitRoomSid: input.roomSid,
                liveKitParticipantSid: input.participantSid,
                liveKitCameraTrackSid: input.expectedTrackSid,
                liveKitBindingAt: input.expectedBindingAt,
              },
              data: {
                leftAt: current.leftAt ?? closedAt,
                liveKitCameraTrackSid: null,
                liveKitBindingAt: input.occurredAt,
              },
            });
            if (deactivated.count === 0) {
              throw new CameraBindingChangedError();
            }
            await this.studyTime.endCurrentForCameraInTransaction(
              tx,
              input.userId,
              StudySessionEndReason.DISCONNECTED,
              closedAt,
            );
            await this.resolveReconciliationAlertsInTransaction(
              tx,
              current.id,
              closedAt,
            );
            return {
              session: null,
              becameInactive: current.leftAt === null,
            };
          }

          const study = input.resumeMemberStudy
            ? await this.studyTime.resumeMemberStudyForVerifiedCameraInTransaction(
                tx,
                input.userId,
                nextRoomSid,
                nextParticipantSid,
                input.nextTrackSid,
                input.studyOccurredAt ?? input.occurredAt,
              )
            : await this.studyTime.resumeForVerifiedCameraInTransaction(
                tx,
                input.userId,
                nextRoomSid,
                nextParticipantSid,
                input.nextTrackSid,
                input.occurredAt,
              );
          if (
            !study.active ||
            (input.resumeMemberStudy &&
              study.state !== StudyIntervalState.STUDY)
          ) {
            throw new CameraBindingChangedError();
          }
          const effectiveOccurredAt = [
            input.occurredAt,
            study.sessionStartedAt,
            study.stateStartedAt,
          ].reduce(
            (latest, candidate) =>
              candidate && candidate > latest ? candidate : latest,
            input.occurredAt,
          );
          if (
            !(await this.isEligibleMemberAt(
              tx,
              input.userId,
              effectiveOccurredAt,
              input.branchId,
              true,
            ))
          ) {
            throw new CameraBindingChangedError();
          }

          const activated = await tx.camSession.updateMany({
            where: {
              id: current.id,
              userId: input.userId,
              slot: DAILY_WORK_ROOM_SLOT,
              leftAt: input.expectedLeftAt,
              liveKitRoomSid: input.roomSid,
              liveKitParticipantSid: input.participantSid,
              liveKitCameraTrackSid: input.expectedTrackSid,
              liveKitBindingAt: input.expectedBindingAt,
            },
            data: {
              ...(current.leftAt ||
              current.liveKitCameraTrackSid !== input.nextTrackSid
                ? { joinedAt: effectiveOccurredAt }
                : {}),
              leftAt: null,
              attendanceStatus: AttendanceStatus.PRESENT,
              liveKitRoomSid: nextRoomSid,
              liveKitParticipantSid: nextParticipantSid,
              liveKitCameraTrackSid: input.nextTrackSid,
              // LiveKit event times have second precision. Keep generation
              // ordering in that domain; StudyTime uses effectiveOccurredAt
              // independently to prevent overlapping accounting epochs.
              liveKitBindingAt: input.occurredAt,
            },
          });
          if (activated.count === 0) {
            throw new CameraBindingChangedError();
          }

          const studyBinding = await tx.studySession.findUnique({
            where: { liveKitCameraTrackSid: input.nextTrackSid },
            select: {
              id: true,
              userId: true,
              endedAt: true,
              openUserKey: true,
              liveKitRoomSid: true,
              liveKitParticipantSid: true,
              intervals: {
                where: {
                  endedAt: null,
                  openSessionKey: { not: null },
                  source: { not: StudyTransitionSource.SYSTEM },
                },
                select: { id: true },
              },
            },
          });
          if (
            !studyBinding ||
            study.sessionId !== studyBinding.id ||
            studyBinding.userId !== input.userId ||
            studyBinding.endedAt !== null ||
            studyBinding.openUserKey !== input.userId ||
            studyBinding.liveKitRoomSid !== nextRoomSid ||
            studyBinding.liveKitParticipantSid !== nextParticipantSid ||
            studyBinding.intervals.length === 0
          ) {
            throw new CameraBindingChangedError();
          }

          await this.verifiedAttendance.syncCurrentStudyPeriodInTransaction(
            tx,
            input.userId,
            undefined,
            effectiveOccurredAt,
          );

          const activatedSession = await tx.camSession.findFirst({
            where: {
              id: current.id,
              userId: input.userId,
              slot: DAILY_WORK_ROOM_SLOT,
              leftAt: null,
              liveKitRoomSid: nextRoomSid,
              liveKitParticipantSid: nextParticipantSid,
              liveKitCameraTrackSid: input.nextTrackSid,
              liveKitBindingAt: input.occurredAt,
            },
          });
          if (!activatedSession) {
            throw new CameraBindingChangedError();
          }
          return {
            session: activatedSession,
            becameInactive: false,
          };
        },
        '카메라 복구 상태가 동시에 변경되었습니다. 다시 확인해 주세요.',
      );

      if (!result.session) {
        if (result.becameInactive) {
          await this.presence.emitCameraLeaveIfInactive(
            input.userId,
            input.branchId,
            input.expectedTrackSid,
          );
        }
        return null;
      }

      await this.presence.emitCameraJoinIfActive(
        result.session,
        input.branchId,
      );
      return result.session.liveKitBindingAt;
    } catch (error) {
      const trackAlreadyOwned =
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002';
      if (error instanceof CameraBindingChangedError || trackAlreadyOwned) {
        return null;
      }
      throw error;
    }
  }

  public async closeExactCameraBinding(input: {
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    trackSid: string;
    reason: StudySessionEndReason;
    clearParticipant: boolean;
    allowEqualBindingTime?: boolean;
    occurredAt: Date;
  }): Promise<boolean> {
    try {
      const wasActive = await runSerializableTransaction(
        this.prisma,
        async (tx) => {
          await fenceMemberActivity(tx, input.userId);
          const current = await tx.camSession.findUnique({
            where: { liveKitCameraTrackSid: input.trackSid },
            select: {
              id: true,
              userId: true,
              slot: true,
              joinedAt: true,
              leftAt: true,
              liveKitRoomSid: true,
              liveKitParticipantSid: true,
              liveKitBindingAt: true,
            },
          });
          if (
            !current ||
            current.userId !== input.userId ||
            current.slot !== DAILY_WORK_ROOM_SLOT ||
            current.liveKitRoomSid !== input.roomSid ||
            current.liveKitParticipantSid !== input.participantSid ||
            (current.liveKitBindingAt &&
              (input.allowEqualBindingTime
                ? input.occurredAt.getTime() <
                  current.liveKitBindingAt.getTime()
                : input.occurredAt.getTime() <=
                  current.liveKitBindingAt.getTime()))
          ) {
            throw new CameraBindingChangedError();
          }

          const effectiveClosedAt = [
            current.joinedAt,
            current.leftAt && current.leftAt < input.occurredAt
              ? current.leftAt
              : input.occurredAt,
          ].reduce((latest, candidate) =>
            candidate > latest ? candidate : latest,
          );
          const closed = await tx.camSession.updateMany({
            where: {
              id: current.id,
              userId: input.userId,
              slot: DAILY_WORK_ROOM_SLOT,
              liveKitRoomSid: input.roomSid,
              liveKitParticipantSid: input.participantSid,
              liveKitCameraTrackSid: input.trackSid,
              leftAt: current.leftAt,
              liveKitBindingAt: current.liveKitBindingAt,
            },
            data: {
              leftAt: effectiveClosedAt,
              liveKitCameraTrackSid: null,
              liveKitBindingAt: input.occurredAt,
              ...(input.clearParticipant
                ? { liveKitRoomSid: null, liveKitParticipantSid: null }
                : {}),
            },
          });
          if (closed.count === 0) {
            throw new CameraBindingChangedError();
          }

          await this.studyTime.endForCameraInTransaction(
            tx,
            input.userId,
            input.roomSid,
            input.participantSid,
            input.trackSid,
            input.reason,
            effectiveClosedAt,
          );

          return current.leftAt === null;
        },
        '카메라 종료 상태가 동시에 변경되었습니다. 다시 확인해 주세요.',
        ['P2002', 'P2034'],
      );

      if (wasActive) {
        await this.presence.emitCameraLeaveIfInactive(
          input.userId,
          input.branchId,
          input.trackSid,
        );
      }
      return true;
    } catch (error) {
      if (error instanceof CameraBindingChangedError) return false;
      throw error;
    }
  }

  private sameInstant(left: Date | null, right: Date | null): boolean {
    return left?.getTime() === right?.getTime();
  }

  private withoutInternalAlertCount<T extends { alertCount: number }>(
    session: T,
  ): Omit<T, 'alertCount'> {
    const { alertCount: _alertCount, ...publicSession } = session;
    return publicSession;
  }

  private async resolveReconciliationAlertsInTransaction(
    tx: Prisma.TransactionClient,
    camSessionId: string,
    returnedAt: Date,
  ): Promise<void> {
    const alerts = await tx.camAlert.findMany({
      where: {
        camSessionId,
        alertType: {
          startsWith: LIVEKIT_RECONCILIATION_ALERT_PREFIX,
        },
        returnedAt: null,
        OR: [
          { status: CamAlertStatus.OPEN },
          { status: CamAlertStatus.ACKNOWLEDGED },
        ],
      },
      select: {
        id: true,
        status: true,
        slot: true,
        detectedAt: true,
        duration: true,
      },
    });
    for (const alert of alerts) {
      const elapsed = Math.max(
        0,
        Math.floor((returnedAt.getTime() - alert.detectedAt.getTime()) / 1000),
      );
      await tx.camAlert.updateMany({
        where: {
          id: alert.id,
          camSessionId,
          status: alert.status,
          returnedAt: null,
        },
        data: {
          ...(alert.status === CamAlertStatus.OPEN
            ? { status: CamAlertStatus.RETURNED }
            : {}),
          returnedAt,
          duration: Math.max(alert.duration, elapsed),
        },
      });
    }
  }

  private async isEligibleMemberAt(
    tx: Prisma.TransactionClient,
    userId: string,
    occurredAt: Date,
    expectedBranchId?: string | null,
    requireCurrentAccess = false,
  ): Promise<boolean> {
    const member = await tx.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        branchId: true,
        isActive: true,
        memberStatus: true,
        startDate: true,
        membershipEnd: true,
      },
    });
    const startDate = member?.startDate
      ? startOfSeoulDay(member.startDate)
      : null;
    const membershipEnd = member?.membershipEnd
      ? startOfSeoulDay(member.membershipEnd)
      : null;
    const checkedAt = new Date();

    return Boolean(
      member?.role === Role.MEMBER &&
      (expectedBranchId === undefined ||
        member.branchId === expectedBranchId) &&
      member.isActive &&
      member.memberStatus === MemberStatus.ACTIVE &&
      startDate &&
      startDate <= occurredAt &&
      membershipEnd &&
      membershipEnd > occurredAt &&
      (!requireCurrentAccess ||
        (expectedBranchId &&
          member.branchId === expectedBranchId &&
          startDate <= checkedAt &&
          membershipEnd > checkedAt)),
    );
  }
}
