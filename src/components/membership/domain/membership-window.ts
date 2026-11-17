import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { addSeoulMonths, startOfSeoulDay } from '../../../libs/seoul-time';

type MembershipWindowSegment = {
  periodStart: Date | null;
  periodEnd: Date | null;
  createdAt: Date;
};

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

export async function computePaidMembershipPeriod(
  tx: Prisma.TransactionClient,
  userId: string,
  months: number,
  selectedStart?: Date,
): Promise<{
  periodStart: Date;
  periodEnd: Date;
  userStartDate: Date;
}> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { startDate: true, membershipEnd: true },
  });
  if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');

  const preferredStart = startOfSeoulDay(selectedStart ?? new Date());
  const membershipEnd = user.membershipEnd
    ? startOfSeoulDay(user.membershipEnd)
    : null;
  const startDate = user.startDate ? startOfSeoulDay(user.startDate) : null;
  const hasLaterMembershipEnd = Boolean(
    membershipEnd && membershipEnd.getTime() > preferredStart.getTime(),
  );
  const periodStart =
    hasLaterMembershipEnd && membershipEnd ? membershipEnd : preferredStart;
  const userStartDate =
    hasLaterMembershipEnd && startDate ? startDate : periodStart;

  return {
    periodStart,
    periodEnd: addSeoulMonths(periodStart, months),
    userStartDate,
  };
}

export async function rebuildMembershipWindow(
  tx: Prisma.TransactionClient,
  userId: string,
  referenceAt: Date = new Date(),
): Promise<{ startDate: Date | null; membershipEnd: Date | null }> {
  const [paid, grants] = await Promise.all([
    tx.payment.findMany({
      where: {
        userId,
        kind: 'MEMBERSHIP',
        status: 'PAID',
        periodStart: { not: null },
        periodEnd: { not: null },
      },
      select: { periodStart: true, periodEnd: true, createdAt: true },
    }),
    tx.membershipGrant.findMany({
      where: {
        userId,
        cancelledAt: null,
      },
      select: { periodStart: true, periodEnd: true, createdAt: true },
    }),
  ]);

  const segments = [...paid, ...grants]
    .map((segment) => ({
      ...segment,
      periodStart: segment.periodStart
        ? startOfSeoulDay(segment.periodStart)
        : null,
      periodEnd: segment.periodEnd ? startOfSeoulDay(segment.periodEnd) : null,
    }))
    .sort((left, right) => {
      const startDiff =
        (left.periodStart?.getTime() ?? 0) -
        (right.periodStart?.getTime() ?? 0);
      if (startDiff !== 0) return startDiff;
      return left.createdAt.getTime() - right.createdAt.getTime();
    });

  const current = segments.find(
    (segment) =>
      segment.periodStart &&
      segment.periodEnd &&
      segment.periodStart <= referenceAt &&
      referenceAt < segment.periodEnd,
  );
  const next = segments.find(
    (segment) =>
      segment.periodStart &&
      segment.periodEnd &&
      segment.periodEnd > referenceAt,
  );
  const seed = current ?? next;

  if (!seed?.periodStart || !seed.periodEnd) {
    return { startDate: null, membershipEnd: null };
  }

  return {
    startDate: seed.periodStart,
    membershipEnd: contiguousMembershipEnd(seed.periodEnd, segments),
  };
}

function contiguousMembershipEnd(
  seedEnd: Date,
  segments: MembershipWindowSegment[],
): Date {
  let end = seedEnd;

  for (const segment of segments) {
    if (!segment.periodStart || !segment.periodEnd) continue;
    if (segment.periodStart.getTime() > end.getTime()) break;
    if (segment.periodEnd.getTime() > end.getTime()) {
      end = segment.periodEnd;
    }
  }

  return end;
}
