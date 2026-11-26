import type { Prisma } from '@prisma/client';

// Serialize the decision with closure, including when no closure row exists yet.
export async function lockUserAccessRow(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
}
