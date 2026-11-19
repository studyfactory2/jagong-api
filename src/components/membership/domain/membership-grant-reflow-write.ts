import { ConflictException } from '@nestjs/common';
import { MembershipReviewResolution, Payment, Prisma } from '@prisma/client';
import type { MembershipPaidFirstPreviewResponse } from '../../../libs/dto/membership/membership-paid-first-preview.response';
import { startOfSeoulDay } from '../../../libs/seoul-time';
import { paymentConfirmationReflowFingerprint } from './payment-confirmation-reflow-evidence';
import { hasValidMembershipReviewResolution } from './membership-review-resolution-evidence';

export function paidFirstWriteConflict(): ConflictException {
  return new ConflictException({
    code: 'MEMBERSHIP_SCHEDULE_CHANGED',
    message:
      '이용기간 또는 무료 이용권 상태가 변경되었습니다. 확인 후 다시 등록해주세요.',
  });
}

/** Caller owns the fenced SERIALIZABLE transaction; never usable as a save token. */
export function assertPaidFirstWriteFresh(
  proposal: MembershipPaidFirstPreviewResponse,
  now: Date,
): void {
  const evaluatedAt = new Date(proposal.generatedAt);
  if (
    proposal.status !== 'PROPOSED' ||
    !proposal.newPaidPeriod ||
    !proposal.accessWindow ||
    !['CLEAR', 'NOT_REQUIRED'].includes(proposal.usageCheck.status) ||
    now < evaluatedAt ||
    startOfSeoulDay(now).getTime() !== startOfSeoulDay(evaluatedAt).getTime() ||
    proposal.grantMovements.some((move) => new Date(move.before.startAt) <= now)
  ) {
    throw paidFirstWriteConflict();
  }
}

/** Persist only the movements just evaluated in this same transaction. */
export async function writeManualPaymentGrantReflow(
  tx: Prisma.TransactionClient,
  payment: Payment,
  proposal: MembershipPaidFirstPreviewResponse,
  requestFingerprint: string,
  occurredAt: Date,
): Promise<void> {
  assertPaidFirstWriteFresh(proposal, occurredAt);
  if (!proposal.grantMovements.length) return;
  if (
    payment.userId !== proposal.userId ||
    !payment.confirmedById ||
    !payment.manualRequestId ||
    payment.kind !== 'MEMBERSHIP' ||
    payment.status !== 'PAID' ||
    payment.originalPeriodStart?.toISOString() !==
      proposal.newPaidPeriod?.startAt ||
    payment.originalPeriodEnd?.toISOString() !==
      proposal.newPaidPeriod?.endAtExclusive ||
    payment.originalPeriodCapturedAt?.getTime() !== occurredAt.getTime() ||
    payment.createdAt.getTime() !== occurredAt.getTime()
  ) {
    throw paidFirstWriteConflict();
  }
  await writeGrantReflow(tx, payment, proposal, occurredAt, {
    actorUserId: payment.confirmedById,
    actorRole: 'ADMIN',
    source: 'MANUAL_PAYMENT',
    reason:
      '관리자 수동 결제 등록에 따른 미사용 프로모션 무료 이용권 후순위 배치',
    requestId: payment.manualRequestId,
    requestFingerprint,
  });
}

/** The caller must verify the provider and own the fenced settlement transaction. */
export async function writePaymentConfirmationGrantReflow(
  tx: Prisma.TransactionClient,
  payment: Payment,
  proposal: MembershipPaidFirstPreviewResponse,
  occurredAt: Date,
): Promise<void> {
  assertPaidFirstWriteFresh(proposal, occurredAt);
  if (!proposal.grantMovements.length) return;
  if (
    payment.userId !== proposal.userId ||
    payment.manualRequestId !== null ||
    payment.confirmedById !== null ||
    payment.consultationId !== null ||
    typeof payment.pgTxId !== 'string' ||
    !payment.pgTxId.trim() ||
    payment.kind !== 'MEMBERSHIP' ||
    payment.status !== 'PAID' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      payment.id,
    ) ||
    payment.planMonths !== proposal.requested.planMonths ||
    payment.originalPeriodStart?.toISOString() !==
      proposal.newPaidPeriod?.startAt ||
    payment.originalPeriodEnd?.toISOString() !==
      proposal.newPaidPeriod?.endAtExclusive ||
    payment.originalPeriodCapturedAt?.getTime() !== occurredAt.getTime() ||
    !Number.isFinite(payment.createdAt.getTime()) ||
    payment.createdAt > occurredAt ||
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
    ].some((value) => value !== null)
  ) {
    throw paidFirstWriteConflict();
  }
  const challenge = await tx.studyChallenge.findFirst({
    where: { eligibilityPaymentId: payment.id },
    select: { id: true },
  });
  if (challenge) throw paidFirstWriteConflict();
  await writeGrantReflow(tx, payment, proposal, occurredAt, {
    actorUserId: null,
    actorRole: null,
    source: 'PAYMENT_CONFIRMATION',
    reason: '온라인 결제 승인에 따른 미사용 프로모션 무료 이용권 후순위 배치',
    requestId: payment.id,
    requestFingerprint: paymentConfirmationReflowFingerprint(payment),
  });
}

/** The caller saves the resolution and period atomically before this writer. */
export async function writeReviewResolutionGrantReflow(
  tx: Prisma.TransactionClient,
  payment: Payment,
  resolution: MembershipReviewResolution,
  proposal: MembershipPaidFirstPreviewResponse,
  occurredAt: Date,
): Promise<void> {
  assertPaidFirstWriteFresh(proposal, occurredAt);
  if (
    !hasValidMembershipReviewResolution(payment, resolution, occurredAt) ||
    resolution.occurredAt.getTime() !== occurredAt.getTime() ||
    resolution.grantMovementCount !== proposal.grantMovements.length ||
    payment.userId !== proposal.userId ||
    resolution.afterStartAt.toISOString() !== proposal.newPaidPeriod?.startAt ||
    resolution.afterEndAtExclusive.toISOString() !==
      proposal.newPaidPeriod?.endAtExclusive ||
    payment.periodStart?.getTime() !== resolution.afterStartAt.getTime() ||
    payment.periodEnd?.getTime() !== resolution.afterEndAtExclusive.getTime()
  )
    throw paidFirstWriteConflict();
  if (!proposal.grantMovements.length) return;
  await writeGrantReflow(tx, payment, proposal, occurredAt, {
    actorUserId: resolution.actorUserId,
    actorRole: 'ADMIN',
    source: 'ADMIN_REVIEW_RESOLUTION',
    reason: resolution.reason,
    requestId: resolution.requestId,
    requestFingerprint: resolution.requestFingerprint,
  });
}

type ReflowAuditSource = Pick<
  Prisma.MembershipGrantReflowUncheckedCreateInput,
  | 'actorUserId'
  | 'actorRole'
  | 'source'
  | 'reason'
  | 'requestId'
  | 'requestFingerprint'
>;

async function writeGrantReflow(
  tx: Prisma.TransactionClient,
  payment: Payment,
  proposal: MembershipPaidFirstPreviewResponse,
  occurredAt: Date,
  audit: ReflowAuditSource,
): Promise<void> {
  for (const move of proposal.grantMovements) {
    const grant = await tx.membershipGrant.findUnique({
      where: { id: move.grantId },
      include: {
        reflowItems: { select: { reflow: { select: { occurredAt: true } } } },
      },
    });
    if (
      !grant ||
      grant.userId !== payment.userId ||
      grant.periodStart.toISOString() !== move.before.startAt ||
      grant.periodEnd.toISOString() !== move.before.endAtExclusive ||
      !grant.originalPeriodStart ||
      !grant.originalPeriodEnd ||
      !grant.originalPeriodCapturedAt ||
      grant.originalPeriodCapturedAt > occurredAt ||
      grant.createdAt > occurredAt ||
      grant.reflowItems.some((item) => item.reflow.occurredAt >= occurredAt)
    ) {
      throw paidFirstWriteConflict();
    }
    const changed = await tx.membershipGrant.updateMany({
      where: {
        id: grant.id,
        userId: payment.userId,
        type: 'TRIAL',
        purpose: 'PROMOTIONAL',
        days: move.before.days,
        cancelledAt: null,
        sourceChallengeId: null,
        eligibleStudyChallenge: { is: null },
        periodStart: grant.periodStart,
        periodEnd: grant.periodEnd,
        originalPeriodStart: grant.originalPeriodStart,
        originalPeriodEnd: grant.originalPeriodEnd,
        originalPeriodCapturedAt: grant.originalPeriodCapturedAt,
        updatedAt: grant.updatedAt,
      },
      data: {
        periodStart: new Date(move.after.startAt),
        periodEnd: new Date(move.after.endAtExclusive),
      },
    });
    if (changed.count !== 1) throw paidFirstWriteConflict();
  }
  await tx.membershipGrantReflow.create({
    data: {
      userId: payment.userId,
      triggerPaymentId: payment.id,
      ...audit,
      policyVersion: 1,
      occurredAt,
      items: {
        create: proposal.grantMovements.map((move) => ({
          grantId: move.grantId,
          beforeStartAt: new Date(move.before.startAt),
          beforeEndAtExclusive: new Date(move.before.endAtExclusive),
          afterStartAt: new Date(move.after.startAt),
          afterEndAtExclusive: new Date(move.after.endAtExclusive),
        })),
      },
    },
  });
}
