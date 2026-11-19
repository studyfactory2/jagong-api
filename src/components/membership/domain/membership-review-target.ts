import { Prisma } from '@prisma/client';
import { membershipReviewPaymentSelect } from './membership-review-resolution-evidence';

// Exact saved facts, never values supplied by the preview caller.
export const membershipReviewTargetSelect = {
  ...membershipReviewPaymentSelect,
  updatedAt: true,
  reviewResolution: true,
  id: true,
  userId: true,
  kind: true,
  status: true,
  planMonths: true,
  amount: true,
  consultationId: true,
  manualRequestId: true,
  confirmedById: true,
  supersededAt: true,
  supersededById: true,
  pgTxId: true,
  method: true,
  createdAt: true,
  paidAt: true,
  reviewRequiredAt: true,
  periodStart: true,
  periodEnd: true,
  originalPeriodStart: true,
  originalPeriodEnd: true,
  originalPeriodCapturedAt: true,
  refundedAt: true,
  refundedById: true,
  refundAmount: true,
  refundCharge: true,
  refundUsedDays: true,
  refundExternalReference: true,
  refundEvidence: true,
  refundMemo: true,
  user: {
    select: {
      id: true,
      role: true,
      isActive: true,
      memberStatus: true,
      startDate: true,
      membershipEnd: true,
    },
  },
  _count: {
    select: {
      studyChallenges: true,
      challengeLifecycleEvents: true,
      targetedPeriodAdjustments: true,
      periodAdjustmentItems: true,
      triggeredGrantReflows: true,
    },
  },
} satisfies Prisma.PaymentSelect;

export type MembershipReviewTarget = Prisma.PaymentGetPayload<{
  select: typeof membershipReviewTargetSelect;
}>;

export type MembershipReviewTargetBlocker = {
  code:
    | 'PAYMENT_NOT_ELIGIBLE'
    | 'PAYMENT_NOT_LINKED'
    | 'UNSUPPORTED_SAVED_PLAN'
    | 'PAYMENT_PERIOD_ALREADY_RECORDED'
    | 'PAYMENT_EVIDENCE_REVIEW_REQUIRED'
    | 'PAYMENT_HISTORY_REVIEW_REQUIRED';
  message: string;
  paymentId: string;
};

const validInstant = (value: Date | null): value is Date =>
  value instanceof Date &&
  Number.isFinite(value.getTime()) &&
  value.getUTCFullYear() >= 100 &&
  value.getUTCFullYear() <= 9999;

export function membershipReviewTargetBlockers(
  target: MembershipReviewTarget,
  referenceAt: Date,
): MembershipReviewTargetBlocker[] {
  const blockers: MembershipReviewTargetBlocker[] = [];
  const block = (
    code: MembershipReviewTargetBlocker['code'],
    message: string,
  ) => blockers.push({ code, message, paymentId: target.id });

  if (
    target.kind !== 'MEMBERSHIP' ||
    target.status !== 'PAID' ||
    target.reviewRequiredAt === null ||
    target.consultationId !== null ||
    target.manualRequestId !== null ||
    target.confirmedById !== null ||
    target.supersededAt !== null ||
    target.supersededById !== null
  ) {
    block(
      'PAYMENT_NOT_ELIGIBLE',
      '이용기간 확인 대기 중인 회원의 직접 온라인 결제만 미리 볼 수 있습니다.',
    );
  }
  if (
    !target.userId ||
    target.user?.id !== target.userId ||
    target.user.role !== 'MEMBER'
  ) {
    block(
      'PAYMENT_NOT_LINKED',
      '정확한 회원 계정에 연결된 결제인지 확인해주세요.',
    );
  }
  if (target.planMonths === null || ![1, 2, 3].includes(target.planMonths)) {
    block(
      'UNSUPPORTED_SAVED_PLAN',
      '결제 당시 저장된 이용권 개월 수를 확인해야 합니다.',
    );
  }
  if (
    [
      target.periodStart,
      target.periodEnd,
      target.originalPeriodStart,
      target.originalPeriodEnd,
      target.originalPeriodCapturedAt,
    ].some((value) => value !== null)
  ) {
    block(
      'PAYMENT_PERIOD_ALREADY_RECORDED',
      '기존 이용기간 또는 최초 기간이 있는 결제는 이 미리보기로 변경할 수 없습니다.',
    );
  }
  if (
    !validInstant(referenceAt) ||
    !validInstant(target.createdAt) ||
    !validInstant(target.reviewRequiredAt) ||
    target.createdAt > referenceAt ||
    target.reviewRequiredAt > referenceAt ||
    target.reviewRequiredAt < target.createdAt ||
    (target.paidAt !== null &&
      (!validInstant(target.paidAt) ||
        target.paidAt > target.reviewRequiredAt ||
        target.paidAt < target.createdAt)) ||
    !Number.isSafeInteger(target.amount) ||
    target.amount <= 0 ||
    typeof target.pgTxId !== 'string' ||
    !target.pgTxId.trim() ||
    !['CARD', 'EASY_PAY'].includes(target.method ?? '')
  ) {
    block(
      'PAYMENT_EVIDENCE_REVIEW_REQUIRED',
      '저장된 결제 승인 정보와 시각을 먼저 확인해야 합니다.',
    );
  }
  if (
    [
      target.refundedAt,
      target.refundedById,
      target.refundAmount,
      target.refundCharge,
      target.refundUsedDays,
      target.refundExternalReference,
      target.refundEvidence,
      target.refundMemo,
    ].some((value) => value !== null) ||
    Object.values(target._count).some((count) => count !== 0) ||
    target.reviewResolution !== null
  ) {
    block(
      'PAYMENT_HISTORY_REVIEW_REQUIRED',
      '환불·도전·기간 변경 또는 무료기간 이동 이력이 연결되어 별도 확인이 필요합니다.',
    );
  }
  return blockers;
}
