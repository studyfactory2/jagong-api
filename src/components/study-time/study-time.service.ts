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
import {
  addSeoulDays,
  minuteInSeoul,
  startOfSeoulDay,
} from '../../libs/seoul-time';

const SERIALIZABLE_ATTEMPTS = 3;

type ActiveStudySession = Prisma.StudySessionGetPayload<{
  include: {
    intervals: true;
  };
}>;

type ActiveStudyInterval = ActiveStudySession['intervals'][number];

type TimetableWindow = {
  slot: number;
  startTime: string;
  endTime: string;
  isBreak: boolean;
};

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

      await this.closeSessionAtCameraEnd(tx, session, now, reason);
      return await this.statusForCurrent(tx, userId);
    });
  }

  public async syncScheduleState(
    slots: TimetableWindow[],
    occurredAt: Date = this.now(),
  ): Promise<void> {
    const now = this.validTime(occurredAt);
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
        this.reconcileScheduleForUser(session.userId, slots, now),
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

        const endedAt = await this.accessClosureTime(tx, session, now);
        await this.closeSessions(
          tx,
          [session.id],
          endedAt,
          StudySessionEndReason.ADMIN_CLOSED,
        );
        return await this.statusForCurrent(tx, userId);
      }

      if (!currentInterval) {
        currentInterval = await tx.studyInterval.create({
          data: {
            sessionId: session.id,
            userId,
            state: this.scheduleStateAt(slots, session.startedAt),
            source: StudyTransitionSource.SCHEDULE,
            startedAt: session.startedAt,
            openSessionKey: session.id,
          },
        });
      }

      const memberBreak =
        currentInterval.state === StudyIntervalState.BREAK &&
        currentInterval.source === StudyTransitionSource.MEMBER;
      const scheduledAtIntervalStart = this.scheduleStateAt(
        slots,
        currentInterval.startedAt,
      );

      // Old code could open STUDY in slot 0 or off-hours. Correct that row at
      // its own start so invalid time contributes zero qualified minutes.
      if (!memberBreak && currentInterval.state !== scheduledAtIntervalStart) {
        currentInterval = await this.replaceCurrentInterval(
          tx,
          session,
          currentInterval,
          scheduledAtIntervalStart,
          StudyTransitionSource.SCHEDULE,
          currentInterval.startedAt,
        );
      }

      const firstNonCountingAt = this.firstNonCountingBoundary(
        slots,
        currentInterval.startedAt,
        now,
      );
      if (
        firstNonCountingAt &&
        (currentInterval.state === StudyIntervalState.STUDY ||
          (currentInterval.state === StudyIntervalState.BREAK &&
            currentInterval.source === StudyTransitionSource.MEMBER))
      ) {
        currentInterval = await this.replaceCurrentInterval(
          tx,
          session,
          currentInterval,
          StudyIntervalState.BREAK,
          StudyTransitionSource.SCHEDULE,
          firstNonCountingAt,
        );
      }

      const currentStudyWindowStartedAt = this.currentStudyWindowStartedAt(
        slots,
        now,
      );
      if (!currentStudyWindowStartedAt) {
        if (currentInterval.state === StudyIntervalState.STUDY) {
          currentInterval = await this.replaceCurrentInterval(
            tx,
            session,
            currentInterval,
            StudyIntervalState.BREAK,
            StudyTransitionSource.SCHEDULE,
            now,
          );
        }
        return this.toStatus(session, currentInterval);
      }

      if (currentInterval.state === StudyIntervalState.BREAK) {
        const isCurrentWindowMemberBreak =
          currentInterval.source === StudyTransitionSource.MEMBER &&
          currentInterval.startedAt >= currentStudyWindowStartedAt;
        if (isCurrentWindowMemberBreak) {
          return this.toStatus(session, currentInterval);
        }

        const resumeAt =
          currentInterval.startedAt > currentStudyWindowStartedAt
            ? currentInterval.startedAt
            : currentStudyWindowStartedAt;
        currentInterval = await this.replaceCurrentInterval(
          tx,
          session,
          currentInterval,
          StudyIntervalState.STUDY,
          StudyTransitionSource.SCHEDULE,
          resumeAt,
        );
      }

      return this.toStatus(session, currentInterval);
    });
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

      const currentInterval = this.currentInterval(session);
      if (currentInterval && currentInterval.startedAt > now) {
        return this.toStatus(session, currentInterval);
      }

      await this.getMember(tx, userId, now);

      if (
        nextState === StudyIntervalState.STUDY &&
        source === StudyTransitionSource.MEMBER
      ) {
        const slots = await tx.timetable.findMany({
          select: {
            slot: true,
            startTime: true,
            endTime: true,
            isBreak: true,
          },
        });
        if (this.scheduleStateAt(slots, now) !== StudyIntervalState.STUDY) {
          throw new BadRequestException(
            '공부 교시 시간에만 공부 상태로 돌아갈 수 있습니다.',
          );
        }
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

  private async accessClosureTime(
    tx: Prisma.TransactionClient,
    session: ActiveStudySession,
    now: Date,
  ): Promise<Date> {
    const user = await tx.user.findUnique({
      where: { id: session.userId },
      select: { membershipEnd: true },
    });
    const membershipEnd = user?.membershipEnd
      ? startOfSeoulDay(user.membershipEnd)
      : null;

    if (!membershipEnd || membershipEnd > now) return now;

    const latestStart = session.intervals.reduce(
      (latest, interval) =>
        interval.startedAt > latest ? interval.startedAt : latest,
      session.startedAt,
    );
    return new Date(
      Math.min(
        now.getTime(),
        Math.max(membershipEnd.getTime(), latestStart.getTime()),
      ),
    );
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

  private async closeSessionAtCameraEnd(
    tx: Prisma.TransactionClient,
    session: { id: string; startedAt: Date },
    occurredAt: Date,
    reason: StudySessionEndReason,
  ): Promise<void> {
    const endedAt =
      occurredAt < session.startedAt ? session.startedAt : occurredAt;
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

  private async initialRoomState(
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
    const state = this.scheduleStateAt(slots, now);
    if (state === StudyIntervalState.BREAK) {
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

  private scheduleStateAt(
    slots: TimetableWindow[],
    now: Date,
  ): StudyIntervalState {
    const currentSlot = this.currentScheduleWindow(slots, now);
    return currentSlot && currentSlot.slot > 0 && !currentSlot.isBreak
      ? StudyIntervalState.STUDY
      : StudyIntervalState.BREAK;
  }

  private currentStudyWindowStartedAt(
    slots: TimetableWindow[],
    now: Date,
  ): Date | null {
    const currentSlot = this.currentScheduleWindow(slots, now);
    if (!currentSlot || currentSlot.slot <= 0 || currentSlot.isBreak) {
      return null;
    }

    const startMinute = this.timeToMinute(currentSlot.startTime);
    if (!Number.isFinite(startMinute)) return null;

    const today = startOfSeoulDay(now);
    let startedAt = new Date(today.getTime() + startMinute * 60_000);
    if (startedAt > now) {
      const previousDay = addSeoulDays(today, -1);
      startedAt = new Date(previousDay.getTime() + startMinute * 60_000);
    }
    return startedAt;
  }

  private firstNonCountingBoundary(
    slots: TimetableWindow[],
    from: Date,
    to: Date,
  ): Date | null {
    return (
      this.scheduleBoundariesBetween(slots, from, to).find(
        (boundary) =>
          this.scheduleStateAt(slots, boundary) === StudyIntervalState.BREAK,
      ) ?? null
    );
  }

  private scheduleBoundariesBetween(
    slots: TimetableWindow[],
    from: Date,
    to: Date,
  ): Date[] {
    if (from >= to) return [];

    const boundaries = new Set<number>();
    const firstDay = addSeoulDays(from, -1);
    const lastDay = addSeoulDays(to, 1);

    for (let day = firstDay; day <= lastDay; day = addSeoulDays(day, 1)) {
      for (const slot of slots) {
        const startMinute = this.timeToMinute(slot.startTime);
        const endMinute = this.timeToMinute(slot.endTime);
        if (!Number.isFinite(startMinute) || !Number.isFinite(endMinute)) {
          continue;
        }

        const startAt = new Date(day.getTime() + startMinute * 60_000);
        const endDay = endMinute < startMinute ? addSeoulDays(day, 1) : day;
        const endAt = new Date(endDay.getTime() + endMinute * 60_000);

        for (const boundary of [startAt, endAt]) {
          if (boundary > from && boundary <= to) {
            boundaries.add(boundary.getTime());
          }
        }
      }
    }

    return [...boundaries]
      .sort((left, right) => left - right)
      .map((timestamp) => new Date(timestamp));
  }

  private currentScheduleWindow(
    slots: TimetableWindow[],
    now: Date,
  ): TimetableWindow | null {
    const currentMinute = minuteInSeoul(now);
    const currentSlots = slots.filter((slot) =>
      this.isMinuteInRange(currentMinute, slot.startTime, slot.endTime),
    );

    // A malformed overlapping timetable must fail closed instead of granting
    // study time based on whichever row the database happened to return first.
    return currentSlots.length === 1 ? currentSlots[0] : null;
  }

  private isMinuteInRange(
    currentMinute: number,
    startTime: string,
    endTime: string,
  ): boolean {
    const start = this.timeToMinute(startTime);
    const end = this.timeToMinute(endTime);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
    if (start <= end) return start <= currentMinute && currentMinute < end;
    return currentMinute >= start || currentMinute < end;
  }

  private timeToMinute(value: string): number {
    const match = /^(\d{1,2}):(\d{2})$/.exec(value);
    if (!match) return Number.NaN;

    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return Number.NaN;
    }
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
