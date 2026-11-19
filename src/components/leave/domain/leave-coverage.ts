import { LeaveType } from '@prisma/client';
import {
  isStudyTimetableWindow,
  timetableTimeToMinute,
  type TimetableWindow,
} from '../../timetable/domain/timetable-window';
import { leaveDateKey } from './leave-date';

export type LeaveSlotCancellation = Readonly<{ date: Date; slot: number }>;

// Half days follow displayed STUDY order, not raw timetable IDs (break rows can
// sit between study periods and IDs need not be consecutive).
export function ordinaryLeaveSlots(
  leaveType: LeaveType,
  timetable: readonly TimetableWindow[],
): number[] {
  const slots = timetable
    .filter(isStudyTimetableWindow)
    .filter(
      (window) =>
        Number.isFinite(timetableTimeToMinute(window.startTime)) &&
        Number.isFinite(timetableTimeToMinute(window.endTime)),
    )
    .sort(
      (left, right) =>
        timetableTimeToMinute(left.startTime) -
          timetableTimeToMinute(right.startTime) || left.slot - right.slot,
    )
    .map((window) => window.slot);

  if (leaveType === LeaveType.MORNING) return slots.slice(0, 2);
  if (leaveType === LeaveType.AFTERNOON) return slots.slice(2);
  return slots;
}

export function remainingLeaveSlots(
  slots: readonly number[],
  cancellations: readonly LeaveSlotCancellation[],
  date: Date,
): number[] {
  const dateKey = leaveDateKey(date);
  const cancelled = new Set(
    cancellations
      .filter((item) => leaveDateKey(item.date) === dateKey)
      .map((item) => item.slot),
  );
  return [...new Set(slots)].filter((slot) => !cancelled.has(slot));
}

export function leaveSlotCoverage(
  slots: readonly number[],
  cancellations: readonly LeaveSlotCancellation[],
  date: Date,
) {
  const effectiveSlots = remainingLeaveSlots(slots, cancellations, date);
  const remaining = new Set(effectiveSlots);
  return {
    originalSlots: [...slots],
    effectiveSlots,
    cancelledSlots: [...new Set(slots)].filter((slot) => !remaining.has(slot)),
  };
}
