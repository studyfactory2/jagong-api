import type {
  MembershipGrantReflow,
  MembershipGrantReflowItem,
  MembershipReviewResolution,
  Payment,
} from '@prisma/client';
import { Prisma } from '@prisma/client';
import {
  addSeoulMonths,
  seoulDateOnly,
  startOfSeoulDay,
} from '../../../libs/seoul-time';
import { hashMembershipPeriodPreviewValue } from './membership-period-preview-receipt';

// Complete saved facts needed to validate resolution provenance. Readers may
// use this with additional relations, but must never rebuild prices from catalog.
export const membershipReviewPaymentSelect = {
  id: true,
  userId: true,
  kind: true,
  status: true,
  planMonths: true,
  amount: true,
  baseAmount: true,
  extraAmount: true,
  discountAmount: true,
  discountReason: true,
  discountedById: true,
  refundMonthlyBase: true,
  method: true,
  paidAt: true,
  pgTxId: true,
  createdAt: true,
  manualRequestId: true,
  consultationId: true,
  confirmedById: true,
  periodStart: true,
  periodEnd: true,
  originalPeriodStart: true,
  originalPeriodEnd: true,
  originalPeriodCapturedAt: true,
  reviewRequiredAt: true,
  refundedAt: true,
  refundedById: true,
  refundAmount: true,
  refundCharge: true,
  refundUsedDays: true,
  refundExternalReference: true,
  refundEvidence: true,
  refundMemo: true,
} satisfies Prisma.PaymentSelect;

export type MembershipReviewPayment = Pick<
  Payment,
  keyof typeof membershipReviewPaymentSelect
>;

/** Exclude receipts, notes, effective dates, review status and refund outcomes. */
export function membershipReviewPaymentFingerprint(
  payment: MembershipReviewPayment,
): string {
  return hashMembershipPeriodPreviewValue({
    purpose: 'membership-review-payment.v1',
    paymentId: payment.id,
    userId: payment.userId,
    kind: payment.kind,
    planMonths: payment.planMonths,
    amount: payment.amount,
    baseAmount: payment.baseAmount,
    extraAmount: payment.extraAmount,
    discountAmount: payment.discountAmount,
    discountReason: payment.discountReason,
    discountedById: payment.discountedById,
    refundMonthlyBase: payment.refundMonthlyBase,
    method: payment.method,
    paidAt: payment.paidAt,
    pgTxId: payment.pgTxId,
    createdAt: payment.createdAt,
    manualRequestId: payment.manualRequestId,
    consultationId: payment.consultationId,
    confirmedById: payment.confirmedById,
  });
}

export function membershipReviewRequestFingerprint(input: {
  actorUserId: string;
  userId: string;
  paymentId: string;
  startDate: string;
  reason: string;
  previewReceiptHash: string;
}): string {
  return hashMembershipPeriodPreviewValue({
    purpose: 'membership-review-apply.v1',
    actorRole: 'ADMIN',
    actorUserId: input.actorUserId,
    userId: input.userId,
    paymentId: input.paymentId,
    startDate: input.startDate,
    reason: input.reason.trim(),
    previewReceiptHash: input.previewReceiptHash,
  });
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const instant = (value: unknown): value is Date =>
  value instanceof Date && Number.isFinite(value.getTime());
const day = (value: unknown): value is Date =>
  instant(value) &&
  seoulDateOnly(value).getUTCFullYear() >= 100 &&
  seoulDateOnly(value).getUTCFullYear() <= 9999 &&
  startOfSeoulDay(value).getTime() === value.getTime();

/** Immutable first-assignment evidence; later audited effective dates may differ. */
export function hasValidMembershipReviewResolution(
  payment: MembershipReviewPayment,
  resolution: MembershipReviewResolution | null | undefined,
  referenceAt: Date,
): resolution is MembershipReviewResolution {
  try {
    if (
      !resolution ||
      !instant(referenceAt) ||
      !UUID.test(resolution.id) ||
      !UUID.test(resolution.requestId) ||
      !UUID.test(resolution.actorUserId) ||
      resolution.actorRole !== 'ADMIN' ||
      resolution.paymentId !== payment.id ||
      resolution.userId !== payment.userId ||
      !payment.userId ||
      payment.kind !== 'MEMBERSHIP' ||
      payment.status !== 'PAID' ||
      payment.manualRequestId !== null ||
      payment.consultationId !== null ||
      payment.confirmedById !== null ||
      typeof payment.pgTxId !== 'string' ||
      !payment.pgTxId.trim() ||
      !['CARD', 'EASY_PAY'].includes(payment.method ?? '') ||
      !Number.isSafeInteger(payment.amount) ||
      payment.amount <= 0 ||
      ![1, 2, 3].includes(payment.planMonths) ||
      resolution.planMonths !== payment.planMonths ||
      !Number.isSafeInteger(resolution.grantMovementCount) ||
      resolution.grantMovementCount < 0 ||
      typeof resolution.reason !== 'string' ||
      !resolution.reason.trim() ||
      resolution.reason !== resolution.reason.trim() ||
      resolution.reason.length > 500 ||
      !HASH.test(resolution.requestFingerprint) ||
      !HASH.test(resolution.previewReceiptHash) ||
      !HASH.test(resolution.paymentFingerprint) ||
      !instant(payment.createdAt) ||
      !instant(resolution.occurredAt) ||
      resolution.occurredAt > referenceAt ||
      resolution.occurredAt < payment.createdAt ||
      !instant(resolution.beforeReviewRequiredAt) ||
      resolution.beforeReviewRequiredAt < payment.createdAt ||
      resolution.beforeReviewRequiredAt > resolution.occurredAt ||
      (payment.paidAt !== null &&
        (!instant(payment.paidAt) ||
          payment.paidAt < payment.createdAt ||
          payment.paidAt > resolution.beforeReviewRequiredAt)) ||
      resolution.beforeStartAt !== null ||
      resolution.beforeEndAtExclusive !== null ||
      !day(resolution.requestedStartAt) ||
      !day(resolution.afterStartAt) ||
      !day(resolution.afterEndAtExclusive) ||
      resolution.requestedStartAt < startOfSeoulDay(resolution.occurredAt) ||
      resolution.afterStartAt < resolution.requestedStartAt ||
      resolution.afterEndAtExclusive <= resolution.afterStartAt ||
      addSeoulMonths(
        resolution.afterStartAt,
        resolution.planMonths,
      ).getTime() !== resolution.afterEndAtExclusive.getTime() ||
      [
        payment.originalPeriodStart,
        payment.originalPeriodEnd,
        payment.originalPeriodCapturedAt,
        payment.reviewRequiredAt,
        payment.refundedAt,
        payment.refundedById,
        payment.refundAmount,
        payment.refundCharge,
        payment.refundUsedDays,
        payment.refundExternalReference,
        payment.refundEvidence,
        payment.refundMemo,
      ].some((value) => value !== null) ||
      resolution.paymentFingerprint !==
        membershipReviewPaymentFingerprint(payment) ||
      resolution.requestFingerprint !==
        membershipReviewRequestFingerprint({
          actorUserId: resolution.actorUserId,
          userId: resolution.userId,
          paymentId: resolution.paymentId,
          startDate: seoulDateOnly(resolution.requestedStartAt)
            .toISOString()
            .slice(0, 10),
          reason: resolution.reason,
          previewReceiptHash: resolution.previewReceiptHash,
        })
    )
      return false;
    return true;
  } catch {
    return false;
  }
}

export function hasValidReviewResolutionReflowHeader(
  header: MembershipGrantReflow,
  payment: MembershipReviewPayment,
  resolution: MembershipReviewResolution | null | undefined,
  referenceAt: Date,
): boolean {
  return (
    hasValidMembershipReviewResolution(payment, resolution, referenceAt) &&
    header.source === 'ADMIN_REVIEW_RESOLUTION' &&
    header.policyVersion === 1 &&
    resolution.grantMovementCount > 0 &&
    header.triggerPaymentId === resolution.paymentId &&
    header.userId === resolution.userId &&
    header.actorRole === 'ADMIN' &&
    header.actorUserId === resolution.actorUserId &&
    header.requestId === resolution.requestId &&
    header.requestFingerprint === resolution.requestFingerprint &&
    header.reason === resolution.reason &&
    instant(header.occurredAt) &&
    header.occurredAt.getTime() === resolution.occurredAt.getTime()
  );
}

/** Validate the durable movement receipt without comparing today's grant dates. */
export function hasValidReviewResolutionReflowItems(
  header: MembershipGrantReflow,
  items: ReadonlyArray<MembershipGrantReflowItem>,
  resolution: MembershipReviewResolution,
): boolean {
  if (
    !Array.isArray(items) ||
    items.length !== resolution.grantMovementCount ||
    resolution.grantMovementCount <= 0
  )
    return false;
  const ids = new Set<string>();
  const grants = new Set<string>();
  for (const item of items) {
    if (
      !item ||
      !UUID.test(item.id) ||
      !UUID.test(item.grantId) ||
      ids.has(item.id) ||
      grants.has(item.grantId) ||
      item.reflowId !== header.id ||
      !day(item.beforeStartAt) ||
      !day(item.beforeEndAtExclusive) ||
      !day(item.afterStartAt) ||
      !day(item.afterEndAtExclusive) ||
      item.beforeEndAtExclusive <= item.beforeStartAt ||
      item.beforeStartAt <= resolution.occurredAt ||
      item.afterStartAt <= item.beforeStartAt ||
      item.afterStartAt < resolution.afterEndAtExclusive ||
      item.afterEndAtExclusive.getTime() - item.afterStartAt.getTime() !==
        item.beforeEndAtExclusive.getTime() - item.beforeStartAt.getTime()
    )
      return false;
    ids.add(item.id);
    grants.add(item.grantId);
  }
  return true;
}
