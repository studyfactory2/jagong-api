import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  Role,
  StudyIntervalState,
  StudySessionEndReason,
  StudyTransitionSource,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { StudyTimeStatusDto } from '../../libs/dto/study-time/study-time';
import { minuteInSeoul, startOfSeoulDay } from '../../libs/seoul-time';

const SERIALIZABLE_ATTEMPTS = 3;

type ActiveStudySession = Prisma.StudySessionGetPayload<{
  include: {
    intervals: true;
  };
}>;

@Injectable()
export class StudyTimeService {
  private readonly logger = new Logger(StudyTimeService.name);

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
        const initial = await this.initialRoomState(tx, now);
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

      const initial = await this.initialRoomState(tx, now);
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

  public async resumeStudy(userId: string): Promise<StudyTimeStatusDto> {
    return await this.transition(
      userId,
      StudyIntervalState.STUDY,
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
    this.assertLiveKitIds(roomSid, participantSid, trackSid);
    const now = this.validTime(occurredAt);

    return await this.runSerializable(async (tx) => {
      const session = await tx.studySession.findUnique({
        where: { liveKitCameraTrackSid: trackSid },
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

      await this.closeSessions(tx, [session.id], now, reason);
      return await this.statusForCurrent(tx, userId);
    });
  }

  public async applyScheduleState(state: StudyIntervalState): Promise<void> {
    const sessions = await this.prisma.studySession.findMany({
      where: {
        endedAt: null,
        openUserKey: { not: null },
      },
      select: { userId: true },
      distinct: ['userId'],
    });
    const results = await Promise.allSettled(
      sessions.map((session) =>
        this.transition(session.userId, state, StudyTransitionSource.SCHEDULE),
      ),
    );

    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        this.logger.error(
          `Failed to apply scheduled study state for ${sessions[index].userId}`,
          result.reason,
        );
      }
    });
  }

  private async transition(
    userId: string,
    nextState: StudyIntervalState,
    source: StudyTransitionSource,
  ): Promise<StudyTimeStatusDto> {
    const now = this.now();

    return await this.runSerializable(async (tx) => {
      await this.getMember(tx, userId, now);
      const session = await this.findCurrentSession(tx, userId);
      if (!session) {
        throw new BadRequestException(
          '작업장에 입장한 뒤 공부 상태를 변경할 수 있습니다.',
        );
      }

      const currentInterval = this.currentInterval(session);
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

  private async closeIntervals(
    tx: Prisma.TransactionClient,
    intervalIds: string[],
    now: Date,
  ): Promise<void> {
    if (intervalIds.length === 0) return;

    await tx.studyInterval.updateMany({
      where: { id: { in: intervalIds }, endedAt: null },
      data: { endedAt: now, openSessionKey: null },
    });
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
  ): Promise<void> {
    if (sessionIds.length === 0) return;

    const intervals = await tx.studyInterval.findMany({
      where: {
        sessionId: { in: sessionIds },
        OR: [{ endedAt: null }, { openSessionKey: { not: null } }],
      },
      select: { id: true },
    });
    await this.closeIntervals(
      tx,
      intervals.map((interval) => interval.id),
      now,
    );

    await tx.studySession.updateMany({
      where: { id: { in: sessionIds }, endedAt: null },
      data: {
        endedAt: now,
        endReason: reason,
        openUserKey: null,
      },
    });
    await tx.studySession.updateMany({
      where: {
        id: { in: sessionIds },
        openUserKey: { not: null },
      },
      data: { openUserKey: null },
    });
  }

  private async initialRoomState(
    tx: Prisma.TransactionClient,
    now: Date,
  ): Promise<{
    state: StudyIntervalState;
    source: StudyTransitionSource;
  }> {
    const slots = await tx.timetable.findMany({
      select: { startTime: true, endTime: true, isBreak: true },
    });
    const currentMinute = minuteInSeoul(now);
    const currentSlot = slots.find((slot) =>
      this.isMinuteInRange(currentMinute, slot.startTime, slot.endTime),
    );

    if (currentSlot?.isBreak) {
      return {
        state: StudyIntervalState.BREAK,
        source: StudyTransitionSource.SCHEDULE,
      };
    }
    return {
      state: StudyIntervalState.STUDY,
      source: StudyTransitionSource.ROOM,
    };
  }

  private isMinuteInRange(
    currentMinute: number,
    startTime: string,
    endTime: string,
  ): boolean {
    const start = this.timeToMinute(startTime);
    const end = this.timeToMinute(endTime);
    if (start <= end) return start <= currentMinute && currentMinute < end;
    return currentMinute >= start || currentMinute < end;
  }

  private timeToMinute(value: string): number {
    const [hour, minute] = value.split(':').map(Number);
    return hour * 60 + minute;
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
    return Number.isFinite(value.getTime()) ? value : this.now();
  }

  private assertLiveKitIds(
    roomSid: string,
    participantSid: string,
    trackSid: string,
  ): void {
    if (!roomSid.trim() || !participantSid.trim() || !trackSid.trim()) {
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
