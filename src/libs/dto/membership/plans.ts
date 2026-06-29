export const PLANS: Record<
  number,
  { months: number; days: number; total: number }
> = {
  1: { months: 1, days: 30, total: 370000 },
  2: { months: 2, days: 60, total: 700000 },
  3: { months: 3, days: 90, total: 990000 },
};

// Refund policy: discounted multi-month plans deduct used time at the
// normal 1-month price, not the discounted average monthly price.
export const NORMAL_MONTHLY_PRICE = PLANS[1].total;
export const DAY_MS = 86_400_000;
