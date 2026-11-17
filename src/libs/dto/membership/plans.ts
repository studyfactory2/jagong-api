export const PLANS: Record<
  number,
  { months: number; days: number; total: number }
> = {
  1: { months: 1, days: 30, total: 150000 },
  2: { months: 2, days: 60, total: 260000 },
  3: { months: 3, days: 90, total: 330000 },
};

// Snapshotted on each new payment so later catalog changes never rewrite an
// existing customer's refund calculation.
export const CURRENT_REFUND_MONTHLY_BASE = PLANS[1].total;
export const DAY_MS = 86_400_000;
