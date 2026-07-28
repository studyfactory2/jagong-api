export const SEOUL_TIME_ZONE = 'Asia/Seoul';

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

export function minuteInSeoul(date: Date = new Date()): number {
  const { hour, minute } = seoulClockParts(date);
  return hour * 60 + minute;
}

export function toSeoulHHMM(date: Date = new Date()): string {
  const { hour, minute } = seoulClockParts(date);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}
