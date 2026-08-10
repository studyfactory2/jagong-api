import { StudyIntervalState } from '@prisma/client';
import {
  addSeoulDays,
  minuteInSeoul,
  startOfSeoulDay,
} from '../../../libs/seoul-time';
import {
  isBreakTimetableWindow,
  isStudyTimetableWindow,
  resolveCurrentTimetableWindow,
  timetableTimeToMinute,
  type TimetableWindow,
} from '../../timetable/domain/timetable-window';

const OVERNIGHT_START_MINUTE = 22 * 60;
const OVERNIGHT_END_MINUTE = 9 * 60;

export type StudyScheduleBoundary = Readonly<{
  at: Date;
  state: StudyIntervalState;
  startsStudyWindow: boolean;
}>;

export function isOvernightAccountingWindow(referenceAt: Date): boolean {
  const minute = minuteInSeoul(referenceAt);
  return minute >= OVERNIGHT_START_MINUTE || minute < OVERNIGHT_END_MINUTE;
}

export function defaultStudyStateAt(
  windows: readonly TimetableWindow[],
  referenceAt: Date,
): StudyIntervalState {
  if (isOvernightAccountingWindow(referenceAt)) {
    return StudyIntervalState.BREAK;
  }

  return isStudyTimetableWindow(
    resolveCurrentTimetableWindow(windows, referenceAt),
  )
    ? StudyIntervalState.STUDY
    : StudyIntervalState.BREAK;
}

export function canMemberStartStudyAt(
  windows: readonly TimetableWindow[],
  referenceAt: Date,
): boolean {
  if (isOvernightAccountingWindow(referenceAt)) return true;

  const currentWindow = resolveCurrentTimetableWindow(windows, referenceAt);
  return (
    isStudyTimetableWindow(currentWindow) ||
    isBreakTimetableWindow(currentWindow)
  );
}

export function currentMemberStudyWindowStartedAt(
  windows: readonly TimetableWindow[],
  referenceAt: Date,
): Date | null {
  if (isOvernightAccountingWindow(referenceAt)) {
    const today = startOfSeoulDay(referenceAt);
    return minuteInSeoul(referenceAt) >= OVERNIGHT_START_MINUTE
      ? new Date(today.getTime() + OVERNIGHT_START_MINUTE * 60_000)
      : new Date(
          addSeoulDays(today, -1).getTime() + OVERNIGHT_START_MINUTE * 60_000,
        );
  }

  const currentWindow = resolveCurrentTimetableWindow(windows, referenceAt);
  if (
    !isStudyTimetableWindow(currentWindow) &&
    !isBreakTimetableWindow(currentWindow)
  ) {
    return null;
  }

  return timetableWindowStartedAt(currentWindow, referenceAt);
}

export function isSameMemberStudyWindow(
  windows: readonly TimetableWindow[],
  leftAt: Date,
  rightAt: Date,
): boolean {
  if (
    isOvernightAccountingWindow(leftAt) !== isOvernightAccountingWindow(rightAt)
  ) {
    return false;
  }

  const leftStartedAt = currentMemberStudyWindowStartedAt(windows, leftAt);
  const rightStartedAt = currentMemberStudyWindowStartedAt(windows, rightAt);
  return Boolean(
    leftStartedAt &&
    rightStartedAt &&
    leftStartedAt.getTime() === rightStartedAt.getTime(),
  );
}

export function studyScheduleBoundariesBetween(
  windows: readonly TimetableWindow[],
  fromExclusive: Date,
  toInclusive: Date,
): StudyScheduleBoundary[] {
  if (fromExclusive >= toInclusive) return [];

  const boundaryTimestamps = new Set<number>();
  const studyStartTimestamps = new Set<number>();
  const firstDay = addSeoulDays(startOfSeoulDay(fromExclusive), -1);
  const lastDay = addSeoulDays(startOfSeoulDay(toInclusive), 1);

  for (let day = firstDay; day <= lastDay; day = addSeoulDays(day, 1)) {
    for (const minute of [OVERNIGHT_END_MINUTE, OVERNIGHT_START_MINUTE]) {
      boundaryTimestamps.add(day.getTime() + minute * 60_000);
    }

    for (const window of windows) {
      const startMinute = timetableTimeToMinute(window.startTime);
      const endMinute = timetableTimeToMinute(window.endTime);
      if (!Number.isFinite(startMinute) || !Number.isFinite(endMinute)) {
        continue;
      }

      const startAt = new Date(day.getTime() + startMinute * 60_000);
      const endDay = endMinute < startMinute ? addSeoulDays(day, 1) : day;
      const endAt = new Date(endDay.getTime() + endMinute * 60_000);
      boundaryTimestamps.add(startAt.getTime());
      boundaryTimestamps.add(endAt.getTime());

      if (window.slot > 0 && !window.isBreak) {
        studyStartTimestamps.add(startAt.getTime());
      }
    }
  }

  return [...boundaryTimestamps]
    .filter(
      (timestamp) =>
        timestamp > fromExclusive.getTime() &&
        timestamp <= toInclusive.getTime(),
    )
    .sort((left, right) => left - right)
    .map((timestamp) => {
      const at = new Date(timestamp);
      const state = defaultStudyStateAt(windows, at);
      const previousState = defaultStudyStateAt(
        windows,
        new Date(timestamp - 1),
      );
      return {
        at,
        state,
        startsStudyWindow:
          state === StudyIntervalState.STUDY &&
          (studyStartTimestamps.has(timestamp) ||
            previousState === StudyIntervalState.BREAK),
      };
    });
}

function timetableWindowStartedAt(
  window: TimetableWindow,
  referenceAt: Date,
): Date | null {
  const startMinute = timetableTimeToMinute(window.startTime);
  if (!Number.isFinite(startMinute)) return null;

  const today = startOfSeoulDay(referenceAt);
  let startedAt = new Date(today.getTime() + startMinute * 60_000);
  if (startedAt > referenceAt) {
    startedAt = new Date(
      addSeoulDays(today, -1).getTime() + startMinute * 60_000,
    );
  }
  return startedAt;
}
