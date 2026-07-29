export const SEOUL_TIME_ZONE = 'Asia/Seoul';

const SEOUL_UTC_OFFSET_MS = 9 * 60 * 60 * 1000;

type SeoulClockParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
};

const seoulClockFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: SEOUL_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function clockPart(parts: Intl.DateTimeFormatPart[], type: string): number {
  return Number(parts.find((part) => part.type === type)?.value ?? 0);
}

export function seoulClockParts(date: Date = new Date()): SeoulClockParts {
  const parts = seoulClockFormatter.formatToParts(date);
  return {
    year: clockPart(parts, 'year'),
    month: clockPart(parts, 'month'),
    day: clockPart(parts, 'day'),
    hour: clockPart(parts, 'hour'),
    minute: clockPart(parts, 'minute'),
  };
}

export function seoulDateOnly(date: Date = new Date()): Date {
  const { year, month, day } = seoulClockParts(date);
  return new Date(Date.UTC(year, month - 1, day));
}

export function startOfSeoulDay(date: Date = new Date()): Date {
  const { year, month, day } = seoulClockParts(date);
  return new Date(Date.UTC(year, month - 1, day) - SEOUL_UTC_OFFSET_MS);
}

export function firstSeoulMondayOnOrAfter(date: Date): Date {
  const { year, month, day } = seoulClockParts(date);
  const calendarDay = new Date(Date.UTC(year, month - 1, day));
  const daysUntilMonday = (8 - calendarDay.getUTCDay()) % 7;

  return new Date(
    Date.UTC(year, month - 1, day + daysUntilMonday) - SEOUL_UTC_OFFSET_MS,
  );
}

export function minuteInSeoul(date: Date = new Date()): number {
  const { hour, minute } = seoulClockParts(date);
  return hour * 60 + minute;
}

export function toSeoulHHMM(date: Date = new Date()): string {
  const { hour, minute } = seoulClockParts(date);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}
