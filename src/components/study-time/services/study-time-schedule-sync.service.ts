import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  StudySessionEndReason,
  StudyTransitionSource,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { fenceMemberActivity } from '../../../database/member-activity-fence';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { StudyTimeStatusDto } from '../../../libs/dto/study-time/study-time';
import { type TimetableWindow } from '../../timetable/domain/timetable-window';
import { defaultStudyStateAt } from '../domain/study-schedule-policy';
import { StudyScheduleStateService } from './study-schedule-state.service';
import { StudyTimeAccessService } from './study-time-access.service';
import { StudyTimeSessionClosureService } from './study-time-session-closure.service';
import { StudyTimeStatusService } from './study-time-status.service';

const SCHEDULE_RECONCILIATION_CONCURRENCY = 5;
const SCHEDULE_RECONCILIATION_CONFLICT_MESSAGE =
  '공부 상태가 동시에 변경되었습니다. 다시 시도해 주세요.';

type ActiveStudySession = Prisma.StudySessionGetPayload<{
  include: {
    intervals: true;
  };
}>;

@Injectable()
export class StudyTimeScheduleSyncService {
  private readonly logger = new Logger(StudyTimeScheduleSyncService.name);
  private scheduleReconciliationRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly studyScheduleState: StudyScheduleStateService,
    private readonly studyTimeAccess: StudyTimeAccessService,
    private readonly studyTimeSessionClosure: StudyTimeSessionClosureService,
    private readonly studyTimeStatus: StudyTimeStatusService,
  ) {}

  public async syncScheduleState(
    slots: TimetableWindow[],
    occurredAt: Date,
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

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        const session = await this.findCurrentSession(tx, userId);
        if (!session) return this.studyTimeStatus.inactiveStatus();

        let currentInterval = this.currentInterval(session);
        if (
          session.startedAt > now ||
          (currentInterval && currentInterval.startedAt > now)
        ) {
          return this.studyTimeStatus.toStatus(session, currentInterval);
        }

        try {
          await this.studyTimeAccess.getMember(tx, userId, now);
        } catch (error) {
          const membershipUnavailable =
            error instanceof BadRequestException ||
            error instanceof NotFoundException;
          if (!membershipUnavailable) throw error;

          const closure = await this.studyTimeAccess.accessClosureTime(
            tx,
            session,
            now,
          );
          await this.studyTimeSessionClosure.closeSessions(
            tx,
            [session.id],
            closure.endedAt,
            StudySessionEndReason.ADMIN_CLOSED,
            slots,
          );
          return await this.studyTimeStatus.getStatusInTransaction(tx, userId);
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

        currentInterval =
          await this.studyScheduleState.reconcileCurrentIntervalForSchedule(
            tx,
            session,
            currentInterval,
            slots,
            now,
          );

        return this.studyTimeStatus.toStatus(session, currentInterval);
      },
      SCHEDULE_RECONCILIATION_CONFLICT_MESSAGE,
      ['P2002', 'P2034'],
    );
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

  private currentInterval(session: ActiveStudySession) {
    return session.intervals.find(
      (interval) => !interval.endedAt && interval.openSessionKey === session.id,
    );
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
}
