import { BadRequestException } from '@nestjs/common';
import { DayOfWeek } from '@prisma/client';

export function leaveWeekRange(date: Date): {
  weekStart: Date;
  weekEnd: Date;
} {
  const dayStart = new Date(date);
  dayStart.setUTCHours(0, 0, 0, 0);
  const day = dayStart.getUTCDay();
  const diffToMonday = (day + 6) % 7;
  const weekStart = new Date(dayStart);
  weekStart.setUTCDate(dayStart.getUTCDate() - diffToMonday);
  const weekEnd = new Date(weekStart);
  weekEnd.setUTCDate(weekStart.getUTCDate() + 7);
  return { weekStart, weekEnd };
}

export function assertLeaveMonth(month: string): void {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!match) {
    throw new BadRequestException('월은 YYYY-MM 형식이어야 합니다.');
  }

  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  const date = new Date(Date.UTC(year, monthNumber - 1, 1));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== monthNumber - 1
  ) {
    throw new BadRequestException('월이 올바르지 않습니다.');
  }
}

export function leaveMonthRange(month: string): { start: Date; end: Date } {
  const [year, monthNumber] = month.split('-').map(Number);
  return {
    start: new Date(Date.UTC(year, monthNumber - 1, 1)),
    end: new Date(Date.UTC(year, monthNumber, 1)),
  };
}

export function parseLeaveDate(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    throw new BadRequestException('날짜는 YYYY-MM-DD 형식이어야 합니다.');
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new BadRequestException('날짜가 올바르지 않습니다.');
  }
  return date;
}

export function leaveDayOfWeek(date: Date): DayOfWeek {
  return [
    DayOfWeek.SUN,
    DayOfWeek.MON,
    DayOfWeek.TUE,
    DayOfWeek.WED,
    DayOfWeek.THU,
    DayOfWeek.FRI,
    DayOfWeek.SAT,
  ][date.getUTCDay()];
}

export function leaveDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function todayInSeoul(referenceAt: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(referenceAt);
  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  );
  return parseLeaveDate(`${values.year}-${values.month}-${values.day}`);
}
