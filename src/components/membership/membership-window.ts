import { Prisma } from '@prisma/client';

export async function setMembershipWindow(
  tx: Prisma.TransactionClient,
  userId: string,
  startDate: Date,
  membershipEnd: Date,
): Promise<void> {
  await tx.user.update({
    where: { id: userId },
    data: { startDate, membershipEnd },
  });
}

export async function extendMembershipEnd(
  tx: Prisma.TransactionClient,
  userId: string,
  membershipEnd: Date,
): Promise<void> {
  await tx.user.updateMany({
    where: {
      id: userId,
      OR: [{ membershipEnd: null }, { membershipEnd: { lt: membershipEnd } }],
    },
    data: { membershipEnd },
  });
}
