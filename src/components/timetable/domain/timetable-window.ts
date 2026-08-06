import { minuteInSeoul } from '../../../libs/seoul-time';

export type TimetableWindow = Readonly<{
  slot: number;
  startTime: string;
  endTime: string;
  isBreak: boolean;
}>;

export function timetableTimeToMinute(value: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return Number.NaN;

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return Number.NaN;
  }
  return hour * 60 + minute;
}

export function resolveCurrentTimetableWindow(
  windows: readonly TimetableWindow[],
  referenceAt: Date = new Date(),
): TimetableWindow | null {
  const currentMinute = minuteInSeoul(referenceAt);
  const currentWindows = windows.filter((window) =>
    isMinuteInRange(currentMinute, window.startTime, window.endTime),
  );

  // A malformed overlapping timetable must fail closed instead of trusting
  // whichever database row happens to be returned first.
  return currentWindows.length === 1 ? currentWindows[0] : null;
}

export function isStudyTimetableWindow(
  window: TimetableWindow | null | undefined,
): window is TimetableWindow {
  return Boolean(window && window.slot > 0 && !window.isBreak);
}

export function isBreakTimetableWindow(
  window: TimetableWindow | null | undefined,
): window is TimetableWindow {
  return Boolean(window && window.slot > 0 && window.isBreak);
}

export function isCountingTimetableWindow(
  window: TimetableWindow | null | undefined,
): window is TimetableWindow {
  return isStudyTimetableWindow(window) || isBreakTimetableWindow(window);
}

function isMinuteInRange(
  currentMinute: number,
  startTime: string,
  endTime: string,
): boolean {
  const start = timetableTimeToMinute(startTime);
  const end = timetableTimeToMinute(endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  if (start <= end) return start <= currentMinute && currentMinute < end;
  return currentMinute >= start || currentMinute < end;
}
