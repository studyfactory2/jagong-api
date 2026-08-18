import { Injectable } from '@nestjs/common';
import {
  Prisma,
  StudySessionEndReason,
  type StudySession,
} from '@prisma/client';
import { type TimetableWindow } from '../../timetable/domain/timetable-window';
import { StudyScheduleStateService } from './study-schedule-state.service';

type ActiveStudySession = Prisma.StudySessionGetPayload<{
  include: {
    intervals: true;
  };
}>;

type CameraEndSession = Pick<StudySession, 'id' | 'startedAt'>;

@Injectable()
export class StudyTimeSessionClosureService {
  constructor(private readonly studyScheduleState: StudyScheduleStateService) {}

  public async closeIntervals(
    tx: Prisma.TransactionClient,
    intervalIds: string[],
    referenceAt: Date,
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
          endedAt:
            interval.startedAt > referenceAt ? interval.startedAt : referenceAt,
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

  public async closeOpenIntervalsForSession(
    tx: Prisma.TransactionClient,
    sessionId: string,
    referenceAt: Date,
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
      referenceAt,
    );
  }

  public async closeSessions(
    tx: Prisma.TransactionClient,
    sessionIds: string[],
    referenceAt: Date,
    reason: StudySessionEndReason,
    slots?: TimetableWindow[],
  ): Promise<void> {
    if (sessionIds.length === 0) return;

    await this.reconcileOpenSessionsThrough(tx, sessionIds, referenceAt, slots);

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
      referenceAt,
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
      const endedAt =
        latestIntervalStart > referenceAt ? latestIntervalStart : referenceAt;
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

  public async closeSessionAtCameraEnd(
    tx: Prisma.TransactionClient,
    session: CameraEndSession,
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

  public async reconcileOpenSessionsThrough(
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
      await this.studyScheduleState.reconcileCurrentIntervalForSchedule(
        tx,
        candidate.session,
        candidate.interval,
        timetable,
        occurredAt,
      );
    }
  }

  private currentInterval(session: ActiveStudySession) {
    return session.intervals.find(
      (interval) => !interval.endedAt && interval.openSessionKey === session.id,
    );
  }
}
