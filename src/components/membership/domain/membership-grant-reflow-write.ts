import { ConflictException } from '@nestjs/common';
import { Payment, Prisma } from '@prisma/client';
import type { MembershipPaidFirstPreviewResponse } from '../../../libs/dto/membership/membership-paid-first-preview.response';
import { startOfSeoulDay } from '../../../libs/seoul-time';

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
      actorUserId: payment.confirmedById,
      actorRole: 'ADMIN',
      source: 'MANUAL_PAYMENT',
      policyVersion: 1,
      reason:
        '관리자 수동 결제 등록에 따른 미사용 프로모션 무료 이용권 후순위 배치',
      occurredAt,
      requestId: payment.manualRequestId,
      requestFingerprint,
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
