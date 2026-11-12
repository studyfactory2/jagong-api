import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

/**
 * First data statement in an outer SERIALIZABLE transaction, before member,
 * membership, camera, study, or attendance reads. Nested operations reuse it.
 *
 * A real row-version write is required: a lock alone can release a waiter with
 * an older snapshot. This no-value-change update forces that waiter to retry
 * the whole transaction without changing any User field (including updatedAt).
 * Keep external calls outside the transaction and always acquire User first.
 */
export async function fenceMemberActivity(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  const affected = await tx.$executeRaw`
    UPDATE "User" SET "updatedAt" = "updatedAt" WHERE "id" = ${userId}
  `;
  if (affected !== 1) {
    throw new NotFoundException('회원을 찾을 수 없습니다.');
  }
}
