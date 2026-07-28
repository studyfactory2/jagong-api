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
import { minuteInSeoul } from '../../libs/seoul-time';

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
    const session = await this.prisma.studySession.findFirst({
      where: { userId, endedAt: null },
      orderBy: { startedAt: 'desc' },
      include: {
        intervals: {
          where: { endedAt: null },
          orderBy: { startedAt: 'desc' },
          take: 1,
        },
      },
    });

    return session ? this.toStatus(session) : this.inactiveStatus();
  }

  public async startForRoom(userId: string): Promise<StudyTimeStatusDto> {
    const now = this.now();

    return await this.runSerializable(async (tx) => {
      const member = await this.getMember(tx, userId, now);
      const sessions = await this.getActiveSessions(tx, userId);
      const session = await this.keepLatestSession(tx, sessions, now);

      if (session) {
        const interval = await this.keepLatestInterval(tx, session, now);
        if (interval) return this.toStatus(session);

        const initial = await this.initialRoomState(tx, now);
        const createdInterval = await tx.studyInterval.create({
          data: {
            sessionId: session.id,
            userId,
            state: initial.state,
            source: initial.source,
            startedAt: now,
          },
        });

        return this.toStatus(session, createdInterval);
      }

      const initial = await this.initialRoomState(tx, now);
      const createdSession = await tx.studySession.create({
        data: {
          userId,
          branchId: member.branchId,
          startedAt: now,
        },
      });
      const createdInterval = await tx.studyInterval.create({
        data: {
          sessionId: createdSession.id,
          userId,
          state: initial.state,
          source: initial.source,
          startedAt: now,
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

  public async endForRoom(
    userId: string,
    reason: StudySessionEndReason,
  ): Promise<StudyTimeStatusDto> {
    const now = this.now();

    return await this.runSerializable(async (tx) => {
      const sessions = await this.getActiveSessions(tx, userId);
      if (sessions.length === 0) return this.inactiveStatus();

      const sessionIds = sessions.map((session) => session.id);
      await tx.studyInterval.updateMany({
        where: { sessionId: { in: sessionIds }, endedAt: null },
        data: { endedAt: now },
      });
      await tx.studySession.updateMany({
        where: { id: { in: sessionIds }, endedAt: null },
        data: { endedAt: now, endReason: reason },
      });

      return this.inactiveStatus();
    });
  }

  public async applyScheduleState(state: StudyIntervalState): Promise<void> {
    const sessions = await this.prisma.studySession.findMany({
      where: { endedAt: null },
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
      const sessions = await this.getActiveSessions(tx, userId);
      const session = await this.keepLatestSession(tx, sessions, now);
      if (!session) {
        throw new BadRequestException(
          '작업장에 입장한 뒤 공부 상태를 변경할 수 있습니다.',
        );
      }

      const currentInterval = await this.keepLatestInterval(tx, session, now);
      if (currentInterval?.state === nextState) {
        return this.toStatus(session);
      }

      if (currentInterval) {
        await tx.studyInterval.updateMany({
          where: { sessionId: session.id, endedAt: null },
          data: { endedAt: now },
        });
      }

      const nextInterval = await tx.studyInterval.create({
        data: {
          sessionId: session.id,
          userId,
          state: nextState,
          source,
          startedAt: now,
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
    if (!member.startDate || member.startDate > now) {
      throw new BadRequestException(
        '이용 시작일부터 공부시간을 기록할 수 있습니다.',
      );
    }
    if (!member.membershipEnd || member.membershipEnd <= now) {
      throw new BadRequestException(
        '이용권 기간에만 공부시간을 기록할 수 있습니다.',
      );
    }
    return member;
  }

  private async getActiveSessions(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<ActiveStudySession[]> {
    return await tx.studySession.findMany({
      where: { userId, endedAt: null },
      orderBy: { startedAt: 'desc' },
      include: {
        intervals: {
          where: { endedAt: null },
          orderBy: { startedAt: 'desc' },
        },
      },
    });
  }

  private async keepLatestSession(
    tx: Prisma.TransactionClient,
    sessions: ActiveStudySession[],
    now: Date,
  ): Promise<ActiveStudySession | null> {
    const current = sessions[0] ?? null;
    const staleIds = sessions.slice(1).map((session) => session.id);
    if (staleIds.length === 0) return current;

    await tx.studyInterval.updateMany({
      where: { sessionId: { in: staleIds }, endedAt: null },
      data: { endedAt: now },
    });
    await tx.studySession.updateMany({
      where: { id: { in: staleIds }, endedAt: null },
      data: {
        endedAt: now,
        endReason: StudySessionEndReason.DISCONNECTED,
      },
    });
    return current;
  }

  private async keepLatestInterval(
    tx: Prisma.TransactionClient,
    session: ActiveStudySession,
    now: Date,
  ) {
    const current = session.intervals[0];
    const staleIds = session.intervals.slice(1).map((interval) => interval.id);
    if (staleIds.length > 0) {
      await tx.studyInterval.updateMany({
        where: { id: { in: staleIds }, endedAt: null },
        data: { endedAt: now },
      });
    }
    return current;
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
      interval ?? ('intervals' in session ? session.intervals[0] : undefined);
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
          error.code === 'P2034';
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
