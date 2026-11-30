import type { Prisma } from '@prisma/client';

export const memberRosterOrder = [
  { displayOrder: { sort: 'asc', nulls: 'last' } },
  { createdAt: 'asc' },
  { id: 'asc' },
] satisfies Prisma.UserOrderByWithRelationInput[];
