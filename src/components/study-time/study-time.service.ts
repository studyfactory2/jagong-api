import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  MemberStatus,
  Prisma,
  Role,
  StudyIntervalState,
  StudySessionEndReason,
  StudyTransitionSource,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { StudyTimeStatusDto } from '../../libs/dto/study-time/study-time';
import { startOfSeoulDay } from '../../libs/seoul-time';
import {
  canMemberStartStudyAt,
  defaultStudyStateAt,
  isSameMemberStudyWindow,
  studyScheduleBoundariesBetween,
} from './domain/study-schedule-policy';
import { type TimetableWindow } from '../timetable/domain/timetable-window';

const SERIALIZABLE_ATTEMPTS = 3;
const SCHEDULE_RECONCILIATION_CONCURRENCY = 5;

type ActiveStudySession = Prisma.StudySessionGetPayload<{
  include: {
    intervals: true;
  };
}>;

type ActiveStudyInterval = ActiveStudySession['intervals'][number];

@Injectable()
export class StudyTimeService {
  private readonly logger = new Logger(StudyTimeService.name);
  private scheduleReconciliationRunning = false;

  constructor(private readonly prisma: PrismaService) {}

  public async getStatus(userId: string): Promise<StudyTimeStatusDto> {
    const session = await this.prisma.studySession.findUnique({
      where: { openUserKey: userId },
      include: {
        intervals: {
          where: {
            endedAt: null,
            openSessionKey: { not: null },
          },
          orderBy: { startedAt: 'desc' },
        },
      },
    });

    return session && !session.endedAt
      ? this.toStatus(session)
      : this.inactiveStatus();
  }

  public async startForCamera(
    userId: string,
    roomSid: string,
    participantSid: string,
    trackSid: string,
    occurredAt: Date = this.now(),
  ): Promise<StudyTimeStatusDto> {
    this.assertLiveKitIds(roomSid, participantSid, trackSid);
    const now = this.validTime(occurredAt);

    return await this.runSerializable(async (tx) => {
      const member = await this.getMember(tx, userId, now);
      const existing = await tx.studySession.findUnique({
        where: { liveKitCameraTrackSid: trackSid },
        include: {
          intervals: {
            where: {
              endedAt: null,
              openSessionKey: { not: null },
            },
            orderBy: { startedAt: 'desc' },
          },
        },
      });

      // Webhooks may be delivered more than once. A published track maps to
      // exactly one study session and must never be reopened after it ended.
      if (existing) {
        if (
          existing.userId !== userId ||
          existing.liveKitRoomSid !== roomSid ||
          existing.liveKitParticipantSid !== participantSid
        ) {
          throw new ConflictException(
            '카메라 연결 정보가 기존 공부 세션과 일치하지 않습니다.',
          );
        }

        if (existing.endedAt || existing.openUserKey !== userId) {
          return this.inactiveStatus();
        }

        const currentInterval = this.currentInterval(existing);
        if (currentInterval) {
          return this.toStatus(existing, currentInterval);
        }

        await this.closeOpenIntervalsForSession(tx, existing.id, now);
        const initial = await this.initialScheduleState(tx, now);
        const createdInterval = await tx.studyInterval.create({
          data: {
            sessionId: existing.id,
            userId,
            state: initial.state,
            source: initial.source,
            startedAt: now,
            openSessionKey: existing.id,
          },
        });

        return this.toStatus(existing, createdInterval);
      }

      // A new published camera track is a new verified study epoch. Close any
      // keyed current row and any pre-key migration row before creating it.
      const activeSessions = await tx.studySession.findMany({
        where: {
          userId,
          OR: [{ endedAt: null }, { openUserKey: { not: null } }],
        },
        select: { id: true },
      });
      await this.closeSessions(
        tx,
        activeSessions.map((session) => session.id),
        now,
        StudySessionEndReason.DISCONNECTED,
      );

      const initial = await this.initialScheduleState(tx, now);
      const createdSession = await tx.studySession.create({
        data: {
          userId,
          branchId: member.branchId,
          startedAt: now,
          liveKitRoomSid: roomSid,
          liveKitParticipantSid: participantSid,
          liveKitCameraTrackSid: trackSid,
          openUserKey: userId,
        },
      });
      const createdInterval = await tx.studyInterval.create({
        data: {
          sessionId: createdSession.id,
          userId,
          state: initial.state,
          source: initial.source,
          startedAt: now,
          openSessionKey: createdSession.id,
        },
      });

      return this.toStatus(createdSession, createdInterval);
    });
  }

  public async startBreak(userId: string): Promise<StudyTimeStatusDto> {
    return await this.transition(
      userId,
      StudyIntervalState.BREAK,
      StudyTransitionSource.MEMBER,
    );
  }

  public async endForCamera(
    userId: string,
    roomSid: string,
    participantSid: string,
    trackSid: string,
    reason: StudySessionEndReason,
    occurredAt: Date = this.now(),
  ): Promise<StudyTimeStatusDto> {
    return await this.runSerializable(
      async (tx) =>
        await this.endForCameraInTransaction(
          tx,
          userId,
          roomSid,
          participantSid,
          trackSid,
          reason,
          occurredAt,
        ),
    );
  }

  public async endForCameraInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    roomSid: string,
    participantSid: string,
    trackSid: string,
    reason: StudySessionEndReason,
    occurredAt: Date = this.now(),
  ): Promise<StudyTimeStatusDto> {
    this.assertLiveKitIds(roomSid, participantSid, trackSid);
    const now = this.validTime(occurredAt);

    const session = await tx.studySession.findUnique({
      where: { liveKitCameraTrackSid: trackSid },
      include: {
        intervals: {
          where: {
            endedAt: null,
            openSessionKey: { not: null },
          },
          orderBy: { startedAt: 'desc' },
        },
      },
    });

    // An old track-unpublished/participant-left event must not close the
    // newer keyed session for the same user.
    if (
      !session ||
      session.userId !== userId ||
      session.liveKitRoomSid !== roomSid ||
      session.liveKitParticipantSid !== participantSid ||
      session.endedAt ||
      session.openUserKey !== userId
    ) {
      return await this.statusForCurrent(tx, userId);
    }

    const closure = await this.accessClosureTime(tx, session, now);
    await this.closeSessionAtCameraEnd(
      tx,
      session,
      closure.endedAt,
      closure.membershipEnded ? StudySessionEndReason.ADMIN_CLOSED : reason,
    );
    return await this.statusForCurrent(tx, userId);
  }

  public async endCurrentForCameraInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    reason: StudySessionEndReason,
    occurredAt: Date = this.now(),
  ): Promise<StudyTimeStatusDto> {
    const now = this.validTime(occurredAt);
    const activeSessions = await tx.studySession.findMany({
      where: {
        userId,
        OR: [{ endedAt: null }, { openUserKey: { not: null } }],
      },
      include: {
        intervals: {
          where: {
            endedAt: null,
            openSessionKey: { not: null },
          },
          orderBy: { startedAt: 'desc' },
        },
      },
    });
    for (const session of activeSessions) {
      const closure = await this.accessClosureTime(tx, session, now);
      await this.closeSessions(
        tx,
        [session.id],
        closure.endedAt,
        closure.membershipEnded ? StudySessionEndReason.ADMIN_CLOSED : reason,
      );
    }
    return await this.statusForCurrent(tx, userId);
  }

  public async pauseForVerifiedCamera(
    userId: string,
    roomSid: string,
    participantSid: string,
    trackSid: string,
    occurredAt: Date = this.now(),
  ): Promise<StudyTimeStatusDto> {
    return await this.runSerializable(
      async (tx) =>
        await this.pauseForVerifiedCameraInTransaction(
          tx,
          userId,
          roomSid,
          participantSid,
          trackSid,
          occurredAt,
        ),
    );
  }

  public async pauseForVerifiedCameraInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    roomSid: string,
    participantSid: string,
    trackSid: string,
    occurredAt: Date = this.now(),
  ): Promise<StudyTimeStatusDto> {
    this.assertLiveKitIds(roomSid, participantSid, trackSid);
    const now = this.validTime(occurredAt);

    const session = await tx.studySession.findUnique({
      where: { liveKitCameraTrackSid: trackSid },
      include: {
        intervals: {
          orderBy: { startedAt: 'desc' },
        },
      },
    });
    if (
      !session ||
      session.userId !== userId ||
      session.liveKitRoomSid !== roomSid ||
      session.liveKitParticipantSid !== participantSid ||
      session.endedAt ||
      session.openUserKey !== userId
    ) {
      return await this.statusForCurrent(tx, userId);
    }

    const requestedPauseAt = now < session.startedAt ? session.startedAt : now;
    const closure = await this.accessClosureTime(tx, session, requestedPauseAt);
    if (closure.membershipEnded) {
      await this.closeSessions(
        tx,
        [session.id],
        closure.endedAt,
        StudySessionEndReason.ADMIN_CLOSED,
      );
      return await this.statusForCurrent(tx, userId);
    }

    const pausedAt = closure.endedAt;
    const currentInterval = this.currentInterval(session);
    if (
      currentInterval?.state === StudyIntervalState.BREAK &&
      currentInterval.source === StudyTransitionSource.SYSTEM &&
      currentInterval.startedAt <= pausedAt
    ) {
      return this.toStatus(session, currentInterval);
    }

    await this.reconcileOpenSessionsThrough(tx, [session.id], pausedAt);

    const affectedIntervals = await tx.studyInterval.findMany({
      where: {
        sessionId: session.id,
        OR: [
          { endedAt: null },
          { endedAt: { gt: pausedAt } },
          { startedAt: { gt: pausedAt } },
          { openSessionKey: { not: null } },
        ],
      },
      select: {
        id: true,
        startedAt: true,
        endedAt: true,
      },
    });
    for (const interval of affectedIntervals) {
      const startsAfterPause = interval.startedAt > pausedAt;
      const extendsAfterPause =
        !interval.endedAt || interval.endedAt > pausedAt;
      await tx.studyInterval.update({
        where: { id: interval.id },
        data: {
          ...(startsAfterPause
            ? { endedAt: interval.startedAt }
            : extendsAfterPause
              ? { endedAt: pausedAt }
              : {}),
          openSessionKey: null,
        },
      });
    }

    const pausedInterval = await tx.studyInterval.create({
      data: {
        sessionId: session.id,
        userId,
        state: StudyIntervalState.BREAK,
        source: StudyTransitionSource.SYSTEM,
        startedAt: pausedAt,
        openSessionKey: session.id,
      },
    });

    return this.toStatus(session, pausedInterval);
  }

  public async resumeForVerifiedCamera(
    userId: string,
    roomSid: string,
    participantSid: string,
    trackSid: string,
    occurredAt: Date = this.now(),
  ): Promise<StudyTimeStatusDto> {
    return await this.runSerializable(
      async (tx) =>
        await this.resumeForVerifiedCameraInTransaction(
          tx,
          userId,
          roomSid,
          participantSid,
          trackSid,
          occurredAt,
        ),
    );
  }

  public async resumeForVerifiedCameraInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    roomSid: string,
    participantSid: string,
    trackSid: string,
    occurredAt: Date = this.now(),
  ): Promise<StudyTimeStatusDto> {
    this.assertLiveKitIds(roomSid, participantSid, trackSid);
    const now = this.validTime(occurredAt);

    const member = await this.getMember(tx, userId, now);
    const existing = await tx.studySession.findUnique({
      where: { liveKitCameraTrackSid: trackSid },
      include: {
        intervals: {
          orderBy: { startedAt: 'desc' },
        },
      },
    });

    if (
      existing &&
      (existing.userId !== userId ||
        existing.liveKitRoomSid !== roomSid ||
        existing.liveKitParticipantSid !== participantSid)
    ) {
      throw new ConflictException(
        '카메라 연결 정보가 기존 공부 세션과 일치하지 않습니다.',
      );
    }

    if (existing && !existing.endedAt && existing.openUserKey === userId) {
      const currentInterval = this.currentInterval(existing);
      const recoveryAt = existing.intervals.reduce(
        (latest, interval) =>
          interval.startedAt > latest ? interval.startedAt : latest,
        now,
      );
      if (
        currentInterval &&
        !(
          currentInterval.state === StudyIntervalState.BREAK &&
          currentInterval.source === StudyTransitionSource.SYSTEM
        )
      ) {
        return this.toStatus(existing, currentInterval);
      }
      if (recoveryAt > now) {
        await this.getMember(tx, userId, recoveryAt);
      }

      const memberStateToRestore = currentInterval
        ? await this.memberStateToRestoreAfterCameraRecovery(
            tx,
            existing.id,
            currentInterval,
            recoveryAt,
          )
        : null;
      await this.closeOpenIntervalsForSession(tx, existing.id, recoveryAt);
      const resumedState =
        memberStateToRestore !== null
          ? {
              state: memberStateToRestore,
              source: StudyTransitionSource.MEMBER,
            }
          : await this.initialScheduleState(tx, recoveryAt);
      const resumedInterval = await tx.studyInterval.create({
        data: {
          sessionId: existing.id,
          userId,
          state: resumedState.state,
          source: resumedState.source,
          startedAt: recoveryAt,
          openSessionKey: existing.id,
        },
      });

      return this.toStatus(existing, resumedInterval);
    }

    // An authoritative LiveKit snapshot can prove that a previously ended
    // publication is active again (mute/unmute keeps the same SID). Rotate
    // the historical SID off the ended row before opening a fresh epoch.
    if (existing) {
      if (!existing.endedAt || existing.openUserKey) {
        await this.closeSessions(
          tx,
          [existing.id],
          now,
          StudySessionEndReason.DISCONNECTED,
        );
      }
      await tx.studySession.updateMany({
        where: {
          id: existing.id,
          liveKitCameraTrackSid: trackSid,
        },
        data: {
          liveKitCameraTrackSid: null,
        },
      });
    }

    const activeSessions = await tx.studySession.findMany({
      where: {
        userId,
        OR: [{ endedAt: null }, { openUserKey: { not: null } }],
      },
      include: {
        intervals: {
          orderBy: { startedAt: 'desc' },
        },
      },
    });
    let activationAt = now;
    if (existing) {
      for (const candidate of [
        existing.startedAt,
        existing.endedAt,
        ...existing.intervals.map((interval) => interval.startedAt),
      ]) {
        if (candidate && candidate > activationAt) activationAt = candidate;
      }
    }
    let memberStateToRestore: StudyIntervalState | null = null;
    for (const session of activeSessions) {
      if (session.startedAt > activationAt) activationAt = session.startedAt;
      for (const interval of session.intervals) {
        if (interval.startedAt > activationAt) {
          activationAt = interval.startedAt;
        }
      }
    }
    for (const session of activeSessions) {
      const interval = this.currentInterval(session);
      if (!interval) continue;

      const state = await this.memberStateToRestoreAfterCameraRecovery(
        tx,
        session.id,
        interval,
        activationAt,
      );
      if (state !== null) {
        memberStateToRestore = state;
        break;
      }
    }
    const activeMember =
      activationAt > now
        ? await this.getMember(tx, userId, activationAt)
        : member;
    await this.closeSessions(
      tx,
      activeSessions.map((session) => session.id),
      activationAt,
      StudySessionEndReason.DISCONNECTED,
    );

    const initial =
      memberStateToRestore !== null
        ? {
            state: memberStateToRestore,
            source: StudyTransitionSource.MEMBER,
          }
        : await this.initialScheduleState(tx, activationAt);
    const createdSession = await tx.studySession.create({
      data: {
        userId,
        branchId: activeMember.branchId,
        startedAt: activationAt,
        liveKitRoomSid: roomSid,
        liveKitParticipantSid: participantSid,
        liveKitCameraTrackSid: trackSid,
        openUserKey: userId,
      },
    });
    const createdInterval = await tx.studyInterval.create({
      data: {
        sessionId: createdSession.id,
        userId,
        state: initial.state,
        source: initial.source,
        startedAt: activationAt,
        openSessionKey: createdSession.id,
      },
    });

    return this.toStatus(createdSession, createdInterval);
  }

  public async resumeMemberStudyForVerifiedCameraInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    roomSid: string,
    participantSid: string,
    trackSid: string,
    occurredAt: Date = this.now(),
  ): Promise<StudyTimeStatusDto> {
    const now = this.validTime(occurredAt);
    const verified = await this.resumeForVerifiedCameraInTransaction(
      tx,
      userId,
      roomSid,
      participantSid,
      trackSid,
      now,
    );
    if (!verified.active || !verified.sessionId) return verified;

    const session = await tx.studySession.findUnique({
      where: { openUserKey: userId },
      include: {
        intervals: {
          orderBy: { startedAt: 'desc' },
        },
      },
    });
    if (
      !session ||
      session.id !== verified.sessionId ||
      session.endedAt ||
      session.openUserKey !== userId ||
      session.liveKitRoomSid !== roomSid ||
      session.liveKitParticipantSid !== participantSid ||
      session.liveKitCameraTrackSid !== trackSid
    ) {
      throw new ConflictException(
        '카메라 연결 상태가 변경되었습니다. 다시 시도해 주세요.',
      );
    }

    let currentInterval = this.currentInterval(session);
    if (!currentInterval) {
      throw new ConflictException(
        '카메라 복구 상태가 변경되었습니다. 다시 시도해 주세요.',
      );
    }
    if (session.startedAt > now || currentInterval.startedAt > now) {
      throw new ConflictException(
        '공부 상태가 변경되었습니다. 다시 시도해 주세요.',
      );
    }
    const resumeAt = now;
    const slots = await tx.timetable.findMany({
      select: {
        slot: true,
        startTime: true,
        endTime: true,
        isBreak: true,
      },
    });
    currentInterval = await this.reconcileCurrentIntervalForSchedule(
      tx,
      session,
      currentInterval,
      slots,
      resumeAt,
    );
    if (currentInterval.source === StudyTransitionSource.SYSTEM) {
      throw new ConflictException(
        '카메라 복구 상태가 변경되었습니다. 다시 시도해 주세요.',
      );
    }
    if (!canMemberStartStudyAt(slots, resumeAt)) {
      throw new BadRequestException(
        '공부 교시, 정규 휴식 또는 22시부터 09시 사이에만 공부를 시작할 수 있습니다.',
      );
    }

    const shouldRecordVoluntaryIntent =
      currentInterval.state === StudyIntervalState.STUDY &&
      defaultStudyStateAt(slots, resumeAt) === StudyIntervalState.BREAK &&
      (currentInterval.source !== StudyTransitionSource.MEMBER ||
        !isSameMemberStudyWindow(slots, currentInterval.startedAt, resumeAt));

    if (
      currentInterval.state === StudyIntervalState.STUDY &&
      !shouldRecordVoluntaryIntent
    ) {
      return this.toStatus(session, currentInterval);
    }

    await this.closeOpenIntervalsForSession(tx, session.id, resumeAt);
    const resumedInterval = await tx.studyInterval.create({
      data: {
        sessionId: session.id,
        userId,
        state: StudyIntervalState.STUDY,
        source: StudyTransitionSource.MEMBER,
        startedAt: resumeAt,
        openSessionKey: session.id,
      },
    });

    return this.toStatus(session, resumedInterval);
  }

  public async syncScheduleState(
    slots: TimetableWindow[],
    occurredAt: Date = this.now(),
  ): Promise<void> {
    if (this.scheduleReconciliationRunning) {
      this.logger.warn('Skipping overlapping study schedule reconciliation.');
      return;
    }

    this.scheduleReconciliationRunning = true;
    const now = this.validTime(occurredAt);
    try {
      const sessions = await this.prisma.studySession.findMany({
        where: {
          endedAt: null,
          openUserKey: { not: null },
        },
        select: { userId: true },
        distinct: ['userId'],
      });
      for (
        let offset = 0;
        offset < sessions.length;
        offset += SCHEDULE_RECONCILIATION_CONCURRENCY
      ) {
        const batch = sessions.slice(
          offset,
          offset + SCHEDULE_RECONCILIATION_CONCURRENCY,
        );
        const results = await Promise.allSettled(
          batch.map((session) =>
            this.reconcileScheduleForUser(session.userId, slots, now),
          ),
        );

        results.forEach((result, index) => {
          if (result.status === 'rejected') {
            this.logger.error(
              `Failed to reconcile active study state for ${batch[index].userId}`,
              result.reason,
            );
          }
        });
      }
    } finally {
      this.scheduleReconciliationRunning = false;
    }
  }

  private async reconcileScheduleForUser(
    userId: string,
    slots: TimetableWindow[],
    occurredAt: Date,
  ): Promise<StudyTimeStatusDto> {
    const now = this.validTime(occurredAt);

    return await this.runSerializable(async (tx) => {
      const session = await this.findCurrentSession(tx, userId);
      if (!session) return this.inactiveStatus();

      let currentInterval = this.currentInterval(session);
      if (
        session.startedAt > now ||
        (currentInterval && currentInterval.startedAt > now)
      ) {
        return this.toStatus(session, currentInterval);
      }

      try {
        await this.getMember(tx, userId, now);
      } catch (error) {
        const membershipUnavailable =
          error instanceof BadRequestException ||
          error instanceof NotFoundException;
        if (!membershipUnavailable) throw error;

        const closure = await this.accessClosureTime(tx, session, now);
        await this.closeSessions(
          tx,
          [session.id],
          closure.endedAt,
          StudySessionEndReason.ADMIN_CLOSED,
          slots,
        );
        return await this.statusForCurrent(tx, userId);
      }

      if (!currentInterval) {
        const initialState = defaultStudyStateAt(slots, now);
        currentInterval = await tx.studyInterval.create({
          data: {
            sessionId: session.id,
            userId,
            state: initialState,
            source: StudyTransitionSource.SCHEDULE,
            startedAt: now,
            openSessionKey: session.id,
          },
        });
      }

      currentInterval = await this.reconcileCurrentIntervalForSchedule(
        tx,
        session,
        currentInterval,
        slots,
        now,
      );

      return this.toStatus(session, currentInterval);
    });
  }

  private async reconcileCurrentIntervalForSchedule(
    tx: Prisma.TransactionClient,
    session: ActiveStudySession,
    interval: ActiveStudyInterval,
    slots: TimetableWindow[],
    now: Date,
  ): Promise<ActiveStudyInterval> {
    let currentInterval = interval;
    if (
      currentInterval.state === StudyIntervalState.BREAK &&
      currentInterval.source === StudyTransitionSource.SYSTEM
    ) {
      return currentInterval;
    }

    const stateAtIntervalStart = defaultStudyStateAt(
      slots,
      currentInterval.startedAt,
    );
    const isLegacyDefaultInterval =
      currentInterval.source === StudyTransitionSource.ROOM ||
      (currentInterval.source === StudyTransitionSource.SCHEDULE &&
        currentInterval.state !== stateAtIntervalStart);
    if (isLegacyDefaultInterval) {
      return await this.replaceCurrentInterval(
        tx,
        session,
        currentInterval,
        defaultStudyStateAt(slots, now),
        StudyTransitionSource.SCHEDULE,
        now,
      );
    }

    const invalidMemberStudy =
      currentInterval.state === StudyIntervalState.STUDY &&
      currentInterval.source === StudyTransitionSource.MEMBER &&
      !canMemberStartStudyAt(slots, currentInterval.startedAt);
    if (invalidMemberStudy) {
      return await this.replaceCurrentInterval(
        tx,
        session,
        currentInterval,
        defaultStudyStateAt(slots, now),
        StudyTransitionSource.SCHEDULE,
        now,
      );
    }

    const boundaries = studyScheduleBoundariesBetween(
      slots,
      currentInterval.startedAt,
      now,
    );
    for (const boundary of boundaries) {
      if (
        currentInterval.state === StudyIntervalState.BREAK &&
        currentInterval.source === StudyTransitionSource.SYSTEM
      ) {
        return currentInterval;
      }

      if (currentInterval.source === StudyTransitionSource.MEMBER) {
        if (currentInterval.state === StudyIntervalState.BREAK) {
          if (!boundary.startsStudyWindow) continue;

          currentInterval = await this.replaceCurrentInterval(
            tx,
            session,
            currentInterval,
            StudyIntervalState.STUDY,
            StudyTransitionSource.SCHEDULE,
            boundary.at,
          );
          continue;
        }

        if (
          canMemberStartStudyAt(slots, boundary.at) &&
          isSameMemberStudyWindow(slots, currentInterval.startedAt, boundary.at)
        ) {
          continue;
        }

        currentInterval = await this.replaceCurrentInterval(
          tx,
          session,
          currentInterval,
          boundary.state,
          StudyTransitionSource.SCHEDULE,
          boundary.at,
        );
        continue;
      }

      if (
        currentInterval.state !== boundary.state ||
        currentInterval.source !== StudyTransitionSource.SCHEDULE
      ) {
        currentInterval = await this.replaceCurrentInterval(
          tx,
          session,
          currentInterval,
          boundary.state,
          StudyTransitionSource.SCHEDULE,
          boundary.at,
        );
      }
    }

    return currentInterval;
  }

  private async transition(
    userId: string,
    nextState: StudyIntervalState,
    source: StudyTransitionSource,
    occurredAt: Date = this.now(),
  ): Promise<StudyTimeStatusDto> {
    const now = this.validTime(occurredAt);

    return await this.runSerializable(async (tx) => {
      const session = await this.findCurrentSession(tx, userId);
      if (!session) {
        throw new BadRequestException(
          '작업장에 입장한 뒤 공부 상태를 변경할 수 있습니다.',
        );
      }

      let currentInterval = this.currentInterval(session);
      if (currentInterval && currentInterval.startedAt > now) {
        throw new ConflictException(
          '공부 상태가 변경되었습니다. 다시 시도해 주세요.',
        );
      }

      await this.getMember(tx, userId, now);
      if (currentInterval) {
        const slots = await tx.timetable.findMany({
          select: {
            slot: true,
            startTime: true,
            endTime: true,
            isBreak: true,
          },
        });
        currentInterval = await this.reconcileCurrentIntervalForSchedule(
          tx,
          session,
          currentInterval,
          slots,
          now,
        );
      }

      if (
        currentInterval?.state === StudyIntervalState.BREAK &&
        currentInterval.source === StudyTransitionSource.SYSTEM &&
        nextState === StudyIntervalState.BREAK &&
        source === StudyTransitionSource.MEMBER
      ) {
        await tx.studyInterval.create({
          data: {
            sessionId: session.id,
            userId,
            state: StudyIntervalState.BREAK,
            source: StudyTransitionSource.MEMBER,
            startedAt: now,
            endedAt: now,
          },
        });
        return this.toStatus(session, currentInterval);
      }

      if (currentInterval?.state === nextState) {
        return this.toStatus(session, currentInterval);
      }

      await this.closeOpenIntervalsForSession(tx, session.id, now);

      const nextInterval = await tx.studyInterval.create({
        data: {
          sessionId: session.id,
          userId,
          state: nextState,
          source,
          startedAt: now,
          openSessionKey: session.id,
        },
      });

      return this.toStatus(session, nextInterval);
    });
  }

  private async getMember(
    tx: Prisma.TransactionClient,
    userId: string,
    now: Date,
  ) {
    const member = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        branchId: true,
        isActive: true,
        memberStatus: true,
        role: true,
        startDate: true,
        membershipEnd: true,
      },
    });
    if (!member) throw new NotFoundException('사용자를 찾을 수 없습니다.');
    if (!member.isActive || member.role !== Role.MEMBER) {
      throw new BadRequestException(
        '활성 회원만 공부시간을 기록할 수 있습니다.',
      );
    }
    if (member.memberStatus !== MemberStatus.ACTIVE) {
      throw new BadRequestException(
        '차단된 회원은 공부시간을 기록할 수 없습니다.',
      );
    }
    const startDate = member.startDate
      ? startOfSeoulDay(member.startDate)
      : null;
    const membershipEnd = member.membershipEnd
      ? startOfSeoulDay(member.membershipEnd)
      : null;
    if (!startDate || startDate > now) {
      throw new BadRequestException(
        '이용 시작일부터 공부시간을 기록할 수 있습니다.',
      );
    }
    if (!membershipEnd || membershipEnd <= now) {
      throw new BadRequestException(
        '이용권 기간에만 공부시간을 기록할 수 있습니다.',
      );
    }
    return member;
  }

  private async accessClosureTime(
    tx: Prisma.TransactionClient,
    session: ActiveStudySession,
    now: Date,
  ): Promise<{ endedAt: Date; membershipEnded: boolean }> {
    const user = await tx.user.findUnique({
      where: { id: session.userId },
      select: { membershipEnd: true },
    });
    const membershipEnd = user?.membershipEnd
      ? startOfSeoulDay(user.membershipEnd)
      : null;

    if (!membershipEnd || membershipEnd > now) {
      return { endedAt: now, membershipEnded: false };
    }

    const latestStart = session.intervals
      .filter(
        (interval) =>
          !interval.endedAt && interval.openSessionKey === session.id,
      )
      .reduce(
        (latest, interval) =>
          interval.startedAt > latest ? interval.startedAt : latest,
        session.startedAt,
      );
    return {
      endedAt: new Date(
        Math.min(
          now.getTime(),
          Math.max(membershipEnd.getTime(), latestStart.getTime()),
        ),
      ),
      membershipEnded: true,
    };
  }

  private async replaceCurrentInterval(
    tx: Prisma.TransactionClient,
    session: ActiveStudySession,
    currentInterval: ActiveStudyInterval,
    nextState: StudyIntervalState,
    source: StudyTransitionSource,
    startedAt: Date,
  ): Promise<ActiveStudyInterval> {
    if (startedAt < currentInterval.startedAt) return currentInterval;

    await tx.studyInterval.updateMany({
      where: {
        id: currentInterval.id,
        endedAt: null,
        openSessionKey: session.id,
      },
      data: {
        endedAt: startedAt,
        openSessionKey: null,
      },
    });

    return await tx.studyInterval.create({
      data: {
        sessionId: session.id,
        userId: session.userId,
        state: nextState,
        source,
        startedAt,
        openSessionKey: session.id,
      },
    });
  }

  private async findCurrentSession(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<ActiveStudySession | null> {
    const session = await tx.studySession.findUnique({
      where: { openUserKey: userId },
      include: {
        intervals: {
          where: {
            endedAt: null,
            openSessionKey: { not: null },
          },
          orderBy: { startedAt: 'desc' },
        },
      },
    });

    return session && !session.endedAt ? session : null;
  }

  private async statusForCurrent(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<StudyTimeStatusDto> {
    const current = await this.findCurrentSession(tx, userId);
    return current ? this.toStatus(current) : this.inactiveStatus();
  }

  private currentInterval(session: ActiveStudySession) {
    return session.intervals.find(
      (interval) => !interval.endedAt && interval.openSessionKey === session.id,
    );
  }

  private async memberStateToRestoreAfterCameraRecovery(
    tx: Prisma.TransactionClient,
    sessionId: string,
    currentInterval: ActiveStudyInterval,
    now: Date,
  ): Promise<StudyIntervalState | null> {
    let memberTransition: {
      state: StudyIntervalState;
      startedAt: Date;
    } | null = null;

    if (currentInterval.source === StudyTransitionSource.MEMBER) {
      memberTransition = {
        state: currentInterval.state,
        startedAt: currentInterval.startedAt,
      };
    } else if (currentInterval.source === StudyTransitionSource.SYSTEM) {
      const memberTransitionDuringOutage = await tx.studyInterval.findFirst({
        where: {
          sessionId,
          id: { not: currentInterval.id },
          source: StudyTransitionSource.MEMBER,
          startedAt: {
            gte: currentInterval.startedAt,
            lte: now,
          },
        },
        select: {
          state: true,
          startedAt: true,
        },
        orderBy: { startedAt: 'desc' },
      });
      if (memberTransitionDuringOutage) {
        memberTransition = memberTransitionDuringOutage;
      } else {
        const priorInterval = await tx.studyInterval.findFirst({
          where: {
            sessionId,
            id: { not: currentInterval.id },
            startedAt: { lte: currentInterval.startedAt },
          },
          select: {
            state: true,
            source: true,
            startedAt: true,
            endedAt: true,
          },
          orderBy: { startedAt: 'desc' },
        });
        if (
          priorInterval?.source !== StudyTransitionSource.MEMBER ||
          priorInterval.endedAt?.getTime() !==
            currentInterval.startedAt.getTime()
        ) {
          return null;
        }
        memberTransition = {
          state: priorInterval.state,
          startedAt: priorInterval.startedAt,
        };
      }
    }

    if (!memberTransition) return null;

    const slots = await tx.timetable.findMany({
      select: {
        slot: true,
        startTime: true,
        endTime: true,
        isBreak: true,
      },
    });

    if (memberTransition.state === StudyIntervalState.BREAK) {
      const nextStudyStarted = studyScheduleBoundariesBetween(
        slots,
        memberTransition.startedAt,
        now,
      ).some((boundary) => boundary.startsStudyWindow);
      return nextStudyStarted ? null : StudyIntervalState.BREAK;
    }

    return canMemberStartStudyAt(slots, memberTransition.startedAt) &&
      isSameMemberStudyWindow(slots, memberTransition.startedAt, now)
      ? StudyIntervalState.STUDY
      : null;
  }

  private async closeIntervals(
    tx: Prisma.TransactionClient,
    intervalIds: string[],
    now: Date,
  ): Promise<void> {
    if (intervalIds.length === 0) return;

    const intervals = await tx.studyInterval.findMany({
      where: { id: { in: intervalIds } },
      select: { id: true, startedAt: true },
    });
    for (const interval of intervals) {
      await tx.studyInterval.updateMany({
        where: { id: interval.id, endedAt: null },
        data: {
          endedAt: interval.startedAt > now ? interval.startedAt : now,
          openSessionKey: null,
        },
      });
    }
    await tx.studyInterval.updateMany({
      where: {
        id: { in: intervalIds },
        openSessionKey: { not: null },
      },
      data: { openSessionKey: null },
    });
  }

  private async closeOpenIntervalsForSession(
    tx: Prisma.TransactionClient,
    sessionId: string,
    now: Date,
  ): Promise<void> {
    const intervals = await tx.studyInterval.findMany({
      where: {
        sessionId,
        OR: [{ endedAt: null }, { openSessionKey: { not: null } }],
      },
      select: { id: true },
    });
    await this.closeIntervals(
      tx,
      intervals.map((interval) => interval.id),
      now,
    );
  }

  private async closeSessions(
    tx: Prisma.TransactionClient,
    sessionIds: string[],
    now: Date,
    reason: StudySessionEndReason,
    slots?: TimetableWindow[],
  ): Promise<void> {
    if (sessionIds.length === 0) return;

    await this.reconcileOpenSessionsThrough(tx, sessionIds, now, slots);

    const intervals = await tx.studyInterval.findMany({
      where: {
        sessionId: { in: sessionIds },
        OR: [{ endedAt: null }, { openSessionKey: { not: null } }],
      },
      select: { id: true, sessionId: true, startedAt: true },
    });
    await this.closeIntervals(
      tx,
      intervals.map((interval) => interval.id),
      now,
    );

    const sessions = await tx.studySession.findMany({
      where: { id: { in: sessionIds } },
      select: { id: true, startedAt: true },
    });
    for (const session of sessions) {
      const latestIntervalStart = intervals
        .filter((interval) => interval.sessionId === session.id)
        .reduce(
          (latest, interval) =>
            interval.startedAt > latest ? interval.startedAt : latest,
          session.startedAt,
        );
      const endedAt = latestIntervalStart > now ? latestIntervalStart : now;
      await tx.studySession.updateMany({
        where: { id: session.id, endedAt: null },
        data: {
          endedAt,
          endReason: reason,
          openUserKey: null,
        },
      });
    }
    await tx.studySession.updateMany({
      where: {
        id: { in: sessionIds },
        openUserKey: { not: null },
      },
      data: { openUserKey: null },
    });
  }

  private async closeSessionAtCameraEnd(
    tx: Prisma.TransactionClient,
    session: { id: string; startedAt: Date },
    occurredAt: Date,
    reason: StudySessionEndReason,
  ): Promise<void> {
    const endedAt =
      occurredAt < session.startedAt ? session.startedAt : occurredAt;
    await this.reconcileOpenSessionsThrough(tx, [session.id], endedAt);

    const intervals = await tx.studyInterval.findMany({
      where: {
        sessionId: session.id,
        OR: [
          { endedAt: null },
          { endedAt: { gt: endedAt } },
          { startedAt: { gt: endedAt } },
          { openSessionKey: { not: null } },
        ],
      },
      select: {
        id: true,
        startedAt: true,
        endedAt: true,
      },
    });

    for (const interval of intervals) {
      const startsAfterCameraEnd = interval.startedAt > endedAt;
      const extendsAfterCameraEnd =
        !interval.endedAt || interval.endedAt > endedAt;

      await tx.studyInterval.update({
        where: { id: interval.id },
        data: {
          ...(startsAfterCameraEnd ? { startedAt: endedAt } : {}),
          ...(startsAfterCameraEnd || extendsAfterCameraEnd ? { endedAt } : {}),
          openSessionKey: null,
        },
      });
    }

    await tx.studySession.updateMany({
      where: {
        id: session.id,
        endedAt: null,
      },
      data: {
        endedAt,
        endReason: reason,
        openUserKey: null,
      },
    });
  }

  private async reconcileOpenSessionsThrough(
    tx: Prisma.TransactionClient,
    sessionIds: string[],
    occurredAt: Date,
    slots?: TimetableWindow[],
  ): Promise<void> {
    if (sessionIds.length === 0) return;

    const sessions = await tx.studySession.findMany({
      where: {
        id: { in: sessionIds },
        endedAt: null,
        openUserKey: { not: null },
      },
      include: {
        intervals: {
          where: {
            endedAt: null,
            openSessionKey: { not: null },
          },
          orderBy: { startedAt: 'desc' },
        },
      },
    });
    const candidates = sessions.flatMap((session) => {
      if (
        session.openUserKey !== session.userId ||
        session.startedAt > occurredAt
      ) {
        return [];
      }

      const interval = this.currentInterval(session);
      return interval && interval.startedAt <= occurredAt
        ? [{ session, interval }]
        : [];
    });
    if (candidates.length === 0) return;

    const timetable =
      slots ??
      (await tx.timetable.findMany({
        select: {
          slot: true,
          startTime: true,
          endTime: true,
          isBreak: true,
        },
      }));
    for (const candidate of candidates) {
      await this.reconcileCurrentIntervalForSchedule(
        tx,
        candidate.session,
        candidate.interval,
        timetable,
        occurredAt,
      );
    }
  }

  private async initialScheduleState(
    tx: Prisma.TransactionClient,
    now: Date,
  ): Promise<{
    state: StudyIntervalState;
    source: StudyTransitionSource;
  }> {
    const slots = await tx.timetable.findMany({
      select: {
        slot: true,
        startTime: true,
        endTime: true,
        isBreak: true,
      },
    });

    return {
      state: defaultStudyStateAt(slots, now),
      source: StudyTransitionSource.SCHEDULE,
    };
  }

  private toStatus(
    session:
      | Pick<ActiveStudySession, 'id' | 'startedAt' | 'intervals'>
      | { id: string; startedAt: Date },
    interval?: {
      state: StudyIntervalState;
      source: StudyTransitionSource;
      startedAt: Date;
    },
  ): StudyTimeStatusDto {
    const currentInterval =
      interval ??
      ('intervals' in session
        ? session.intervals.find(
            (candidate) =>
              !candidate.endedAt && candidate.openSessionKey === session.id,
          )
        : undefined);
    return {
      active: true,
      sessionId: session.id,
      state: currentInterval?.state ?? null,
      source: currentInterval?.source ?? null,
      sessionStartedAt: session.startedAt,
      stateStartedAt: currentInterval?.startedAt ?? null,
    };
  }

  private inactiveStatus(): StudyTimeStatusDto {
    return {
      active: false,
      sessionId: null,
      state: null,
      source: null,
      sessionStartedAt: null,
      stateStartedAt: null,
    };
  }

  private now(): Date {
    return new Date();
  }

  private validTime(value: Date): Date {
    const now = this.now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      return now;
    }
    if (value.getTime() > now.getTime()) {
      this.logger.warn('Clamped a future study-time transition timestamp.');
      return now;
    }
    return value;
  }

  private assertLiveKitIds(
    roomSid: string,
    participantSid: string,
    trackSid: string,
  ): void {
    const ids: unknown[] = [roomSid, participantSid, trackSid];
    if (
      ids.some(
        (value) => typeof value !== 'string' || value.trim().length === 0,
      )
    ) {
      throw new BadRequestException(
        'LiveKit 참가자와 카메라 트랙 정보가 필요합니다.',
      );
    }
  }

  private async runSerializable<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < SERIALIZABLE_ATTEMPTS; attempt += 1) {
      try {
        return await this.prisma.$transaction(operation, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
      } catch (error) {
        const retryable =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          (error.code === 'P2002' || error.code === 'P2034');
        if (!retryable || attempt === SERIALIZABLE_ATTEMPTS - 1) {
          if (retryable) {
            throw new ConflictException(
              '공부 상태가 동시에 변경되었습니다. 다시 시도해 주세요.',
            );
          }
          throw error;
        }
      }
    }

    throw new ConflictException('공부 상태 변경을 다시 시도해 주세요.');
  }
}
