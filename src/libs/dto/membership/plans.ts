export const PLANS: Record<
  number,
  { months: number; days: number; total: number }
> = {
  1: { months: 1, days: 30, total: 370000 },
  2: { months: 2, days: 60, total: 700000 },
  3: { months: 3, days: 90, total: 990000 },
};

export const FULL_MONTHLY = 370000;
export const FULL_DAILY = FULL_MONTHLY / 30; // ≈ 12,333.33원/일
export const DAY_MS = 86_400_000;
