import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { MembershipReviewPreviewInput } from '../../../libs/dto/membership/membership-review-preview.input';
import type { MembershipReviewPreviewResponse } from '../../../libs/dto/membership/membership-review-preview.response';
import { parseSeoulDateOnly, seoulDateOnly } from '../../../libs/seoul-time';
import {
  membershipReviewTargetBlockers,
  membershipReviewTargetSelect,
  type MembershipReviewTarget,
} from '../domain/membership-review-target';
import { MembershipPaidFirstPreviewService } from './membership-paid-first-preview.service';
import { hashMembershipPeriodPreviewValue } from '../domain/membership-period-preview-receipt';
import {
  issueMembershipReviewPreviewReceipt,
  verifyMembershipReviewPreviewReceipt,
  MEMBERSHIP_REVIEW_PREVIEW_TOKEN,
} from '../domain/membership-review-preview-receipt';

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const iso = (value: Date | null) =>
  value instanceof Date && Number.isFinite(value.getTime())
    ? value.toISOString()
    : null;
type ReviewRequest = {
  actorId: string;
  targetPaymentId: string;
  requested: { startDate: string; reason: string };
};
type ReviewEvaluation = {
  response: MembershipReviewPreviewResponse;
  target: MembershipReviewTarget;
  assertFresh: (() => void) | null;
};

@Injectable()
export class MembershipReviewPreviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paidFirst: MembershipPaidFirstPreviewService,
    private readonly config: ConfigService,
  ) {}

  private normalize(
    adminId: string,
    paymentId: string,
    input: MembershipReviewPreviewInput,
  ): ReviewRequest {
    if (
      typeof adminId !== 'string' ||
      !uuid.test(adminId) ||
      typeof paymentId !== 'string' ||
      !uuid.test(paymentId)
    ) {
      throw new BadRequestException('관리자와 결제 ID 형식을 확인해주세요.');
    }
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some(
        (key) => key !== 'startDate' && key !== 'reason',
      ) ||
      typeof input.startDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.startDate) ||
      !parseSeoulDateOnly(input.startDate) ||
      typeof input.reason !== 'string' ||
      !input.reason.trim() ||
      input.reason.length > 500
    ) {
      throw new BadRequestException(
        '올바른 시작일과 1자 이상 500자 이내의 배정 사유를 입력해주세요.',
      );
    }
    // Freeze primitives before the first await. No plan, price, end-date, clock,
    // skip list, preview token or caller-supplied history is accepted.
    const actorId = adminId.toLowerCase();
    const targetPaymentId = paymentId.toLowerCase();
    const requested = {
      startDate: input.startDate,
      reason: input.reason.trim(),
    };
    return { actorId, targetPaymentId, requested };
  }

  public async preview(
    adminId: string,
    paymentId: string,
    input: MembershipReviewPreviewInput,
  ): Promise<MembershipReviewPreviewResponse> {
    const request = this.normalize(adminId, paymentId, input);
    return await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return (await this.evaluate(tx, request)).response;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /** Re-read after the caller's activity fence; no nested transaction or writes. */
  public async prepareApply(
    tx: Prisma.TransactionClient,
    adminId: string,
    paymentId: string,
    input: MembershipReviewPreviewInput,
    previewToken: string,
  ): Promise<ReviewEvaluation> {
    const request = this.normalize(adminId, paymentId, input);
    if (
      typeof previewToken !== 'string' ||
      previewToken.length > 4096 ||
      !MEMBERSHIP_REVIEW_PREVIEW_TOKEN.test(previewToken)
    ) {
      throw this.stalePreview();
    }
    return await this.evaluate(tx, request, previewToken);
  }

  private async evaluate(
    tx: Prisma.TransactionClient,
    { actorId, targetPaymentId, requested }: ReviewRequest,
    originalToken?: string,
  ): Promise<ReviewEvaluation> {
    const actor = await tx.user.findUnique({
      where: { id: actorId },
      select: { role: true, isActive: true },
    });
    if (actor?.role !== Role.ADMIN || !actor.isActive) {
      throw new ForbiddenException(
        '활성 관리자만 이용기간 배정을 미리 볼 수 있습니다.',
      );
    }
    const referenceAt = new Date();
    const target = await tx.payment.findUnique({
      where: { id: targetPaymentId },
      select: membershipReviewTargetSelect,
    });
    if (!target) throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
    const response: MembershipReviewPreviewResponse = {
      status: 'BLOCKED',
      readOnly: true,
      applySupported: true,
      requiresRevalidation: true,
      previewToken: null,
      previewExpiresAt: null,
      timeZone: 'Asia/Seoul',
      generatedAt: referenceAt.toISOString(),
      targetPaymentId,
      userId: target.userId,
      requested,
      payment: {
        kind: target.kind,
        status: target.status,
        planMonths: target.planMonths,
        amount: target.amount,
        paidAt: iso(target.paidAt),
        reviewRequiredAt: iso(target.reviewRequiredAt),
      },
      currentAccess: target.user
        ? {
            startDate: iso(target.user.startDate),
            membershipEnd: iso(target.user.membershipEnd),
            isActive: target.user.isActive,
            memberStatus: target.user.memberStatus,
          }
        : null,
      proposal: null,
      blockers: membershipReviewTargetBlockers(target, referenceAt),
      warnings:
        target.paidAt === null
          ? [
              {
                code: 'PAYMENT_DATE_UNKNOWN',
                message:
                  '결제 승인일은 미기록 상태로 유지됩니다. 선택한 시작일은 이용기간 제안에만 사용됩니다.',
              },
            ]
          : [],
    };
    const finish = (
      result: MembershipReviewPreviewResponse,
      snapshot: unknown = null,
    ) =>
      this.finishPreview(
        result,
        target,
        actorId,
        snapshot,
        referenceAt,
        originalToken,
      );
    if (response.blockers.length) return finish(response);
    // Online confirmation uses the payment UUID as audit request identity.
    // A foreign/colliding audit must not disappear just because the target
    // itself has no directly linked audit items.
    const existingAudit = await tx.membershipGrantReflow.findFirst({
      where: {
        OR: [
          { requestId: targetPaymentId },
          { triggerPaymentId: targetPaymentId },
        ],
      },
      select: { id: true },
    });
    if (existingAudit) {
      response.blockers.push({
        code: 'PAYMENT_HISTORY_REVIEW_REQUIRED',
        paymentId: targetPaymentId,
        message: '연결된 무료기간 이동 기록을 먼저 확인해야 합니다.',
      });
      return finish(response);
    }
    let timelineSnapshot: unknown = null;
    const proposal = await this.paidFirst.evaluateReviewInTransaction(
      tx,
      target,
      requested.startDate,
      referenceAt,
      (snapshot) => {
        timelineSnapshot = snapshot;
      },
    );
    if (proposal.status === 'PROPOSED' && timelineSnapshot === null) {
      throw this.stalePreview();
    }
    return finish(
      {
        ...response,
        status: proposal.status,
        proposal,
        blockers: proposal.blockers,
      },
      { target, timeline: timelineSnapshot },
    );
  }

  private finishPreview(
    response: MembershipReviewPreviewResponse,
    target: MembershipReviewTarget,
    actorId: string,
    snapshot: unknown,
    referenceAt: Date,
    originalToken?: string,
  ): ReviewEvaluation {
    if (response.status !== 'PROPOSED') {
      if (originalToken !== undefined)
        throw this.stalePreview(response.blockers);
      return { response, target, assertFresh: null };
    }
    if (!response.userId || !response.proposal || snapshot === null)
      throw this.stalePreview();
    const secret = this.config.get<string>('JWT_SECRET');
    if (typeof secret !== 'string' || !secret.trim()) {
      throw new ServiceUnavailableException(
        '이용기간 배정 미리보기 확인 정보를 만들 수 없습니다. 잠시 후 다시 시도해주세요.',
      );
    }
    const proposal = response.proposal;
    const context = {
      actorId,
      memberId: response.userId,
      targetPaymentId: response.targetPaymentId,
      requestHash: hashMembershipPeriodPreviewValue({
        purpose: 'membership-review-resolution-preview.v1',
        ...response.requested,
      }),
      snapshotHash: hashMembershipPeriodPreviewValue(snapshot),
      proposalHash: hashMembershipPeriodPreviewValue({
        policyVersion: proposal.policyVersion,
        newPaidPeriod: proposal.newPaidPeriod,
        grantMovements: proposal.grantMovements,
        accessWindow: proposal.accessWindow,
        requiredUsageRanges: proposal.requiredUsageRanges,
        usageCheck: {
          status: proposal.usageCheck.status,
          sources: proposal.usageCheck.sources,
        },
      }),
    };
    const assertFreshAt = (now: Date) => {
      if (
        now < referenceAt ||
        seoulDateOnly(referenceAt).getTime() !== seoulDateOnly(now).getTime() ||
        (originalToken !== undefined &&
          !verifyMembershipReviewPreviewReceipt(
            originalToken,
            context,
            secret,
            now,
          ))
      ) {
        throw this.stalePreview();
      }
    };
    const checkedAt = new Date();
    assertFreshAt(checkedAt);
    return {
      response: {
        ...response,
        ...issueMembershipReviewPreviewReceipt(context, secret, checkedAt),
      },
      target,
      // Capture the original token, never the newly issued receipt above.
      assertFresh: () => assertFreshAt(new Date()),
    };
  }

  private stalePreview(
    blockers: MembershipReviewPreviewResponse['blockers'] = [],
  ): ConflictException {
    return new ConflictException({
      code: 'MEMBERSHIP_REVIEW_PREVIEW_CHANGED',
      message:
        '미리보기 정보가 만료되었거나 결제·이용기간·이용 기록이 변경되었습니다. 다시 미리보기를 확인해주세요.',
      blockers,
    });
  }
}
