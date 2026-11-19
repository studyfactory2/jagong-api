import type {
  MembershipGrant,
  MembershipGrantReflow,
  MembershipGrantReflowItem,
  MembershipReviewResolution,
} from '@prisma/client';
import { seoulDateOnly, startOfSeoulDay } from '../../../libs/seoul-time';
import { paymentConfirmationReflowFingerprint } from './payment-confirmation-reflow-evidence';
import {
  hasValidReviewResolutionReflowHeader,
  hasValidReviewResolutionReflowItems,
  type MembershipReviewPayment,
} from './membership-review-resolution-evidence';

type TriggerPayment = MembershipReviewPayment & {
  studyChallenges: ReadonlyArray<{ id: string }>;
  reviewResolution?: MembershipReviewResolution | null;
};

export type GrantReflowEvidenceItem = MembershipGrantReflowItem & {
  reflow: MembershipGrantReflow & {
    triggerPayment: TriggerPayment;
    items?: ReadonlyArray<MembershipGrantReflowItem>;
  };
};

type GrantSubject = Pick<
  MembershipGrant,
  | 'id'
  | 'type'
  | 'purpose'
  | 'days'
  | 'periodStart'
  | 'periodEnd'
  | 'originalPeriodStart'
  | 'originalPeriodEnd'
  | 'originalPeriodCapturedAt'
  | 'createdAt'
  | 'cancelledAt'
  | 'sourceChallengeId'
> & {
  userId?: string;
  eligibilityChallengeId: string | null;
  reflowItems?: ReadonlyArray<GrantReflowEvidenceItem>;
};

const DAY_MS = 86_400_000;
const uuidV4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const nonblank = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
const instant = (value: unknown): value is Date =>
  value instanceof Date && Number.isFinite(value.getTime());
const day = (value: unknown): value is Date =>
  instant(value) &&
  seoulDateOnly(value).getUTCFullYear() >= 100 &&
  seoulDateOnly(value).getUTCFullYear() <= 9999 &&
  startOfSeoulDay(value).getTime() === value.getTime();

function period(start: unknown, end: unknown, days?: number): boolean {
  return (
    day(start) &&
    day(end) &&
    end > start &&
    (days === undefined || end.getTime() - start.getTime() === days * DAY_MS)
  );
}

/** Keep manual provenance separate from verified, actorless online settlement. */
function hasValidSource(
  header: MembershipGrantReflow & {
    items?: ReadonlyArray<MembershipGrantReflowItem>;
  },
  payment: TriggerPayment,
  referenceAt: Date,
): boolean {
  if (header.source === 'MANUAL_PAYMENT') {
    return (
      header.actorRole === 'ADMIN' &&
      nonblank(header.actorUserId) &&
      typeof payment.manualRequestId === 'string' &&
      payment.manualRequestId.toLowerCase() ===
        header.requestId.toLowerCase() &&
      payment.confirmedById === header.actorUserId
    );
  }
  if (header.source === 'PAYMENT_CONFIRMATION') {
    return (
      header.actorRole === null &&
      header.actorUserId === null &&
      payment.manualRequestId === null &&
      payment.confirmedById === null &&
      payment.consultationId === null &&
      nonblank(payment.pgTxId) &&
      header.requestId.toLowerCase() === payment.id.toLowerCase() &&
      payment.originalPeriodCapturedAt.getTime() ===
        header.occurredAt.getTime() &&
      header.requestFingerprint ===
        paymentConfirmationReflowFingerprint(payment)
    );
  }
  if (header.source === 'ADMIN_REVIEW_RESOLUTION') {
    const resolution = payment.reviewResolution;
    return Boolean(
      resolution &&
      Array.isArray(header.items) &&
      hasValidReviewResolutionReflowHeader(
        header,
        payment,
        resolution,
        referenceAt,
      ) &&
      hasValidReviewResolutionReflowItems(header, header.items, resolution),
    );
  }
  return false;
}

export function hasValidGrantReflowEvidence(
  grant: GrantSubject,
  referenceAt: Date,
): boolean {
  if (
    !instant(referenceAt) ||
    grant.type !== 'TRIAL' ||
    grant.purpose !== 'PROMOTIONAL' ||
    grant.cancelledAt !== null ||
    grant.sourceChallengeId !== null ||
    grant.eligibilityChallengeId !== null ||
    !Number.isSafeInteger(grant.days) ||
    grant.days <= 0 ||
    !period(grant.periodStart, grant.periodEnd, grant.days) ||
    grant.periodStart <= referenceAt ||
    !period(grant.originalPeriodStart, grant.originalPeriodEnd, grant.days) ||
    !instant(grant.originalPeriodCapturedAt) ||
    grant.originalPeriodCapturedAt > referenceAt ||
    !instant(grant.createdAt) ||
    grant.createdAt > referenceAt
  ) {
    return false;
  }
  const items = grant.reflowItems === undefined ? [] : grant.reflowItems;
  if (!Array.isArray(items)) return false;
  if (!items.length) {
    return (
      grant.originalPeriodStart.getTime() === grant.periodStart.getTime() &&
      grant.originalPeriodEnd.getTime() === grant.periodEnd.getTime()
    );
  }
  if (!nonblank(grant.userId) || !nonblank(grant.id)) return false;
  // Validate timestamps before sorting. IDs never resolve ambiguous time ties.
  if (items.some((item) => !item?.reflow || !instant(item.reflow.occurredAt)))
    return false;
  const ordered = [...items].sort(
    (a, b) => a.reflow.occurredAt.getTime() - b.reflow.occurredAt.getTime(),
  );
  const itemIds = new Set<string>();
  const reflowIds = new Set<string>();
  const requestIds = new Set<string>();
  const triggerIds = new Set<string>();
  let expectedStart = grant.originalPeriodStart;
  let expectedEnd = grant.originalPeriodEnd;
  let previousAt: Date | null = null;
  for (const item of ordered) {
    const header = item.reflow;
    const payment = header.triggerPayment;
    // Resolution is the first assignment, not an original automated period.
    // Later effective edits must not alter this immutable chain anchor.
    const resolved = header.source === 'ADMIN_REVIEW_RESOLUTION';
    const anchorStart = resolved
      ? payment?.reviewResolution?.afterStartAt
      : payment?.originalPeriodStart;
    const anchorEnd = resolved
      ? payment?.reviewResolution?.afterEndAtExclusive
      : payment?.originalPeriodEnd;
    const anchorCapturedAt = resolved
      ? payment?.reviewResolution?.occurredAt
      : payment?.originalPeriodCapturedAt;
    if (
      !nonblank(item.id) ||
      !nonblank(header.id) ||
      itemIds.has(item.id) ||
      reflowIds.has(header.id) ||
      item.grantId !== grant.id ||
      item.reflowId !== header.id ||
      (resolved &&
        (!Array.isArray(header.items) ||
          !header.items.some(
            (entry) =>
              entry?.id === item.id &&
              entry.grantId === item.grantId &&
              entry.reflowId === item.reflowId &&
              instant(entry.beforeStartAt) &&
              instant(entry.beforeEndAtExclusive) &&
              instant(entry.afterStartAt) &&
              instant(entry.afterEndAtExclusive) &&
              instant(item.beforeStartAt) &&
              instant(item.beforeEndAtExclusive) &&
              instant(item.afterStartAt) &&
              instant(item.afterEndAtExclusive) &&
              entry.beforeStartAt.getTime() === item.beforeStartAt.getTime() &&
              entry.beforeEndAtExclusive.getTime() ===
                item.beforeEndAtExclusive.getTime() &&
              entry.afterStartAt.getTime() === item.afterStartAt.getTime() &&
              entry.afterEndAtExclusive.getTime() ===
                item.afterEndAtExclusive.getTime(),
          ))) ||
      header.userId !== grant.userId ||
      header.policyVersion !== 1 ||
      !nonblank(header.reason) ||
      header.reason.length > 500 ||
      typeof header.requestId !== 'string' ||
      !uuidV4.test(header.requestId) ||
      requestIds.has(header.requestId.toLowerCase()) ||
      typeof header.requestFingerprint !== 'string' ||
      !/^[0-9a-f]{64}$/.test(header.requestFingerprint) ||
      header.occurredAt > referenceAt ||
      header.occurredAt < grant.createdAt ||
      header.occurredAt < grant.originalPeriodCapturedAt ||
      (previousAt !== null && header.occurredAt <= previousAt) ||
      !period(item.beforeStartAt, item.beforeEndAtExclusive, grant.days) ||
      !period(item.afterStartAt, item.afterEndAtExclusive, grant.days) ||
      item.beforeStartAt.getTime() !== expectedStart.getTime() ||
      item.beforeEndAtExclusive.getTime() !== expectedEnd.getTime() ||
      // Every recorded move must have delayed a strictly unstarted credit.
      item.beforeStartAt <= header.occurredAt ||
      item.afterStartAt <= item.beforeStartAt ||
      !payment ||
      !nonblank(payment.id) ||
      triggerIds.has(payment.id) ||
      header.triggerPaymentId !== payment.id ||
      payment.userId !== grant.userId ||
      payment.kind !== 'MEMBERSHIP' ||
      payment.status !== 'PAID' ||
      ![1, 2, 3].includes(payment.planMonths) ||
      !instant(payment.createdAt) ||
      payment.createdAt > header.occurredAt ||
      !instant(anchorCapturedAt) ||
      anchorCapturedAt > header.occurredAt ||
      !period(anchorStart, anchorEnd) ||
      item.afterStartAt < anchorEnd ||
      !Array.isArray(payment.studyChallenges) ||
      payment.studyChallenges.length !== 0 ||
      [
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
      !hasValidSource(header, payment, referenceAt)
    ) {
      return false;
    }
    itemIds.add(item.id);
    reflowIds.add(header.id);
    requestIds.add(header.requestId.toLowerCase());
    triggerIds.add(payment.id);
    previousAt = header.occurredAt;
    expectedStart = item.afterStartAt;
    expectedEnd = item.afterEndAtExclusive;
  }
  return (
    expectedStart.getTime() === grant.periodStart.getTime() &&
    expectedEnd.getTime() === grant.periodEnd.getTime()
  );
}
