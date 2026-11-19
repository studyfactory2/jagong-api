import { ConflictException } from '@nestjs/common';
import type { Payment, Prisma } from '@prisma/client';
import {
  hasValidMembershipReviewResolution,
  membershipReviewPaymentSelect,
} from './membership-review-resolution-evidence';

type ReplayPayment = Pick<
  Payment,
  | 'id'
  | 'kind'
  | 'userId'
  | 'periodStart'
  | 'periodEnd'
  | 'originalPeriodStart'
  | 'originalPeriodEnd'
  | 'originalPeriodCapturedAt'
>;

export type PaymentReplayPeriod = {
  periodStart: Date;
  periodEnd: Date;
};

function validDate(value: Date | null): boolean {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function validPeriod(start: Date | null, end: Date | null): boolean {
  return validDate(start) && validDate(end) && start < end;
}

function unavailable(): never {
  throw new ConflictException(
    '기존 결제의 이용기간 조건을 안전하게 확인할 수 없습니다. 결제 내역을 확인해주세요.',
  );
}

/** Resolve replay evidence only; never reconstruct or persist original snapshots. */
export async function resolvePaymentReplayPeriod(
  tx: Prisma.TransactionClient,
  payment: ReplayPayment,
): Promise<PaymentReplayPeriod> {
  if (payment.kind !== 'MEMBERSHIP') {
    throw new ConflictException(
      '이용권 결제가 아닌 결제에는 이용기간이 없습니다.',
    );
  }
  const hasOriginal = [
    payment.originalPeriodStart,
    payment.originalPeriodEnd,
    payment.originalPeriodCapturedAt,
  ].some((value) => value !== null);
  if (hasOriginal) {
    if (
      !validPeriod(payment.originalPeriodStart, payment.originalPeriodEnd) ||
      !validDate(payment.originalPeriodCapturedAt)
    ) {
      unavailable();
    }
    return {
      periodStart: payment.originalPeriodStart,
      periodEnd: payment.originalPeriodEnd,
    };
  }

  const resolution = await tx.membershipReviewResolution.findUnique({
    where: { paymentId: payment.id },
  });
  if (resolution) {
    const savedPayment = await tx.payment.findUnique({
      where: { id: payment.id },
      select: membershipReviewPaymentSelect,
    });
    if (
      !savedPayment ||
      savedPayment.userId !== payment.userId ||
      !hasValidMembershipReviewResolution(savedPayment, resolution, new Date())
    )
      unavailable();
    return {
      periodStart: resolution.afterStartAt,
      periodEnd: resolution.afterEndAtExclusive,
    };
  }

  const first = await tx.membershipPeriodAdjustmentItem.findFirst({
    where: { paymentId: payment.id },
    orderBy: { adjustment: { occurredAt: 'asc' } },
    select: { adjustment: { select: { occurredAt: true } } },
  });
  if (!first) {
    // Legacy records without any audited edit retain their existing replay rule.
    if (!validPeriod(payment.periodStart, payment.periodEnd)) unavailable();
    return { periodStart: payment.periodStart, periodEnd: payment.periodEnd };
  }
  if (!validDate(first.adjustment.occurredAt)) unavailable();

  // Timestamps can tie. Never choose an arbitrary UUID as historical ordering.
  const earliest = await tx.membershipPeriodAdjustmentItem.findMany({
    where: {
      paymentId: payment.id,
      adjustment: { occurredAt: first.adjustment.occurredAt },
    },
    select: {
      paymentId: true,
      kind: true,
      beforeStartAt: true,
      beforeEndAtExclusive: true,
      afterStartAt: true,
      afterEndAtExclusive: true,
      adjustment: {
        select: {
          userId: true,
          targetPaymentId: true,
          occurredAt: true,
          targetPayment: { select: { id: true, userId: true } },
        },
      },
    },
  });
  if (!earliest.length) unavailable();
  const baseline = earliest[0];
  for (const item of earliest) {
    const { adjustment } = item;
    if (
      !payment.userId ||
      item.paymentId !== payment.id ||
      adjustment.userId !== payment.userId ||
      adjustment.targetPayment?.userId !== payment.userId ||
      adjustment.targetPayment?.id !== adjustment.targetPaymentId ||
      !validDate(adjustment.occurredAt) ||
      adjustment.occurredAt.getTime() !==
        first.adjustment.occurredAt.getTime() ||
      !validPeriod(item.beforeStartAt, item.beforeEndAtExclusive) ||
      !validPeriod(item.afterStartAt, item.afterEndAtExclusive) ||
      (item.kind === 'DIRECT'
        ? adjustment.targetPaymentId !== payment.id
        : item.kind !== 'REFLOW' ||
          adjustment.targetPaymentId === payment.id) ||
      item.beforeStartAt.getTime() !== baseline.beforeStartAt.getTime() ||
      item.beforeEndAtExclusive.getTime() !==
        baseline.beforeEndAtExclusive.getTime()
    ) {
      unavailable();
    }
  }
  return {
    periodStart: baseline.beforeStartAt,
    periodEnd: baseline.beforeEndAtExclusive,
  };
}
