import { DayOfWeek } from '@prisma/client';
import { leaveDateKey, leaveDayOfWeek } from './leave-date';

type FixedLeavePeriod = {
  dayOfWeek: DayOfWeek;
  startDate: Date | null;
  endDate: Date | null;
};

type FixedLeaveCalendarSource = FixedLeavePeriod & {
  id: string;
  slots: number[];
  reason: string;
  exceptions: Array<{ date: Date }>;
};

type FixedLeaveCalendarItem = {
  source: 'FIXED';
  id: string;
  date: Date;
  type: 'FIXED';
  status: 'ACTIVE';
  reason: string;
  slots: number[];
};

export function fixedLeaveAppliesOn(
  fixedLeave: FixedLeavePeriod,
  date: Date,
): boolean {
  return (
    fixedLeave.dayOfWeek === leaveDayOfWeek(date) &&
    (!fixedLeave.startDate || fixedLeave.startDate <= date) &&
    (!fixedLeave.endDate || fixedLeave.endDate >= date)
  );
}

export function expandFixedLeaves(
  fixedLeaves: FixedLeaveCalendarSource[],
  start: Date,
  end: Date,
): FixedLeaveCalendarItem[] {
  const items: FixedLeaveCalendarItem[] = [];

  for (const fixedLeave of fixedLeaves) {
    const exceptionDates = new Set(
      fixedLeave.exceptions.map((exception) => leaveDateKey(exception.date)),
    );
    for (
      const date = new Date(start);
      date < end;
      date.setUTCDate(date.getUTCDate() + 1)
    ) {
      const occurrence = new Date(date);
      if (
        fixedLeaveAppliesOn(fixedLeave, occurrence) &&
        !exceptionDates.has(leaveDateKey(occurrence))
      ) {
        items.push({
          source: 'FIXED',
          id: fixedLeave.id,
          date: occurrence,
          type: 'FIXED',
          status: 'ACTIVE',
          reason: fixedLeave.reason,
          slots: fixedLeave.slots,
        });
      }
    }
  }

  return items;
}
