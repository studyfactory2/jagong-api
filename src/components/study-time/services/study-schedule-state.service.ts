import { Injectable } from '@nestjs/common';
import {
  Prisma,
  StudyIntervalState,
  StudyTransitionSource,
  type StudyInterval,
  type StudySession,
} from '@prisma/client';
import {
  canMemberStartStudyAt,
  defaultStudyStateAt,
  isSameMemberStudyWindow,
  studyScheduleBoundariesBetween,
} from '../domain/study-schedule-policy';
import { type TimetableWindow } from '../../timetable/domain/timetable-window';

type ScheduleSession = Pick<StudySession, 'id' | 'userId'>;
type ScheduleInterval = StudyInterval;

@Injectable()
export class StudyScheduleStateService {
  public async initialScheduleState(
    tx: Prisma.TransactionClient,
    referenceAt: Date,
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
      state: defaultStudyStateAt(slots, referenceAt),
      source: StudyTransitionSource.SCHEDULE,
    };
  }

  public async reconcileCurrentIntervalForSchedule(
    tx: Prisma.TransactionClient,
    session: ScheduleSession,
    interval: ScheduleInterval,
    slots: TimetableWindow[],
    referenceAt: Date,
  ): Promise<ScheduleInterval> {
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
        defaultStudyStateAt(slots, referenceAt),
        StudyTransitionSource.SCHEDULE,
        referenceAt,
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
        defaultStudyStateAt(slots, referenceAt),
        StudyTransitionSource.SCHEDULE,
        referenceAt,
      );
    }

    const boundaries = studyScheduleBoundariesBetween(
      slots,
      currentInterval.startedAt,
      referenceAt,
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

  private async replaceCurrentInterval(
    tx: Prisma.TransactionClient,
    session: ScheduleSession,
    currentInterval: ScheduleInterval,
    nextState: StudyIntervalState,
    source: StudyTransitionSource,
    startedAt: Date,
  ): Promise<ScheduleInterval> {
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
}
