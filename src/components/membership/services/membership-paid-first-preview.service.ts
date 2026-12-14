import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AttendanceStatus, Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { MembershipPaidFirstPreviewInput } from '../../../libs/dto/membership/membership-paid-first-preview.input';
import type {
  MembershipPaidFirstPreviewResponse,
  PaidFirstUsageSource,
} from '../../../libs/dto/membership/membership-paid-first-preview.response';
import { parseSeoulDateOnly, seoulDateOnly } from '../../../libs/seoul-time';
import { planPaidFirstMembership } from '../domain/membership-paid-first';
import {
  membershipReviewTargetBlockers,
  type MembershipReviewTarget,
} from '../domain/membership-review-target';
import { membershipReviewPaymentSelect } from '../domain/membership-review-resolution-evidence';

type UsageRange = { start: Date; end: Date };

@Injectable()
export class MembershipPaidFirstPreviewService {
  constructor(private readonly prisma: PrismaService) {}

  private normalizeInput(
    userId: string,
    input: MembershipPaidFirstPreviewInput,
  ): {
    memberId: string;
    requested: MembershipPaidFirstPreviewInput;
    preferredStart: Date;
  } {
    if (
      typeof userId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        userId,
      )
    ) {
      throw new BadRequestException('회원 ID 형식이 올바르지 않습니다.');
    }
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some(
        (key) => key !== 'planMonths' && key !== 'startDate',
      ) ||
      !Number.isInteger(input.planMonths) ||
      ![1, 2, 3].includes(input.planMonths)
    ) {
      throw new BadRequestException('이용권 개월 수와 시작일을 확인해주세요.');
    }
    const preferredStart =
      typeof input.startDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(input.startDate)
        ? parseSeoulDateOnly(input.startDate)
        : null;
    if (!preferredStart) {
      throw new BadRequestException(
        '시작일은 올바른 YYYY-MM-DD 날짜여야 합니다.',
      );
    }
    const memberId = userId.toLowerCase();
    // Snapshot request primitives before awaiting; no client-provided timeline,
    // reference clock, cached access dates, pricing or save token is accepted.
    const requested = {
      planMonths: input.planMonths,
      startDate: input.startDate,
    };
    return { memberId, requested, preferredStart };
  }

  public async preview(
    userId: string,
    input: MembershipPaidFirstPreviewInput,
  ): Promise<MembershipPaidFirstPreviewResponse> {
    const { memberId, requested } = this.normalizeInput(userId, input);
    return await this.prisma.$transaction(
      async (tx) => {
        // This must be the first statement. The activity fence is a WRITE and
        // deliberately cannot be used by this advisory read-only endpoint.
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return await this.evaluateInTransaction(
          tx,
          memberId,
          requested,
          new Date(),
        );
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * Reads only through the caller's transaction; no nested transaction or fence.
   * A writer must fence FIRST in its own SERIALIZABLE transaction, supply
   * fresh server time, and revalidate before atomic writes. This advisory result
   * remains applySupported=false, not an apply receipt or concurrency guarantee.
   */
  public async evaluateInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    input: MembershipPaidFirstPreviewInput,
    referenceTime: Date,
    transferId?: string,
  ): Promise<MembershipPaidFirstPreviewResponse> {
    return await this.evaluate(
      tx,
      userId,
      input,
      referenceTime,
      undefined,
      undefined,
      transferId,
    );
  }

  /** Only a validated, database-read target from the same caller transaction.
   * This is NOT a public skip-ID option and is not a save/retry authorization.
   * Ordinary preview/manual/online callers retain the unfiltered timeline.
   */
  public async evaluateReviewInTransaction(
    tx: Prisma.TransactionClient,
    target: MembershipReviewTarget,
    startDate: string,
    referenceTime: Date,
    captureSnapshot?: (snapshot: unknown) => void,
  ): Promise<MembershipPaidFirstPreviewResponse> {
    if (membershipReviewTargetBlockers(target, referenceTime).length) {
      throw new BadRequestException(
        '이용기간 배정 대상 결제를 다시 확인해주세요.',
      );
    }
    return await this.evaluate(
      tx,
      target.userId,
      { planMonths: target.planMonths, startDate },
      referenceTime,
      target.id,
      captureSnapshot,
    );
  }

  private async evaluate(
    tx: Prisma.TransactionClient,
    userId: string,
    input: MembershipPaidFirstPreviewInput,
    referenceTime: Date,
    reviewTargetPaymentId?: string,
    captureSnapshot?: (snapshot: unknown) => void,
    transferId?: string,
  ): Promise<MembershipPaidFirstPreviewResponse> {
    const { memberId, requested, preferredStart } = this.normalizeInput(
      userId,
      input,
    );
    if (
      !(referenceTime instanceof Date) ||
      !Number.isFinite(referenceTime.getTime()) ||
      referenceTime.getTime() < Date.parse('0100-01-01T00:00:00+09:00') ||
      referenceTime.getTime() >= Date.parse('+010000-01-01T00:00:00+09:00')
    ) {
      throw new BadRequestException('기준 시각을 확인해주세요.');
    }
    const referenceAt = new Date(referenceTime.getTime());
    const member = await tx.user.findUnique({
      where: { id: memberId },
      select: { role: true },
    });
    if (!member || member.role !== Role.MEMBER) {
      throw new NotFoundException('회원을 찾을 수 없습니다.');
    }

    const [payments, grants, consultationPayments] = await Promise.all([
      tx.payment.findMany({
        // Full exact-member history, not the paginated financial list.
        where: { userId: memberId },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          kind: true,
          status: true,
          periodStart: true,
          periodEnd: true,
          createdAt: true,
          updatedAt: true,
          reviewRequiredAt: true,
          refundedAt: true,
          refundedById: true,
          refundAmount: true,
          refundCharge: true,
          refundUsedDays: true,
          refundExternalReference: true,
          refundEvidence: true,
          refundMemo: true,
          // Any linked challenge protects the payment, even an inconsistent
          // legacy cross-member link. Never silently filter that link away.
          studyChallenges: { select: { id: true }, orderBy: { id: 'asc' } },
        },
      }),
      tx.membershipGrant.findMany({
        where: { userId: memberId },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          userId: true,
          type: true,
          purpose: true,
          days: true,
          periodStart: true,
          periodEnd: true,
          originalPeriodStart: true,
          originalPeriodEnd: true,
          originalPeriodCapturedAt: true,
          createdAt: true,
          updatedAt: true,
          cancelledAt: true,
          sourceChallengeId: true,
          eligibleStudyChallenge: { select: { id: true } },
          // Load every item and its source evidence. No latest-only shortcut,
          // ownership filter, pagination or timestamp tie-break can prove a chain.
          reflowItems: {
            orderBy: [{ reflow: { occurredAt: 'asc' } }, { id: 'asc' }],
            include: {
              reflow: {
                include: {
                  items: { orderBy: { id: 'asc' } },
                  triggerPayment: {
                    select: {
                      ...membershipReviewPaymentSelect,
                      reviewResolution: true,
                      id: true,
                      userId: true,
                      kind: true,
                      status: true,
                      planMonths: true,
                      manualRequestId: true,
                      confirmedById: true,
                      consultationId: true,
                      pgTxId: true,
                      createdAt: true,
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
                      studyChallenges: {
                        select: { id: true },
                        orderBy: { id: 'asc' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      tx.payment.findMany({
        // Consultation quotes preserve fixed dates and can settle even after
        // cancellation, replacement or expiry. Preregistration links the
        // consultation but may leave sibling payments without a userId.
        where: {
          kind: 'MEMBERSHIP',
          ...(transferId ? { id: { not: transferId } } : {}),
          consultationId: { not: null },
          status: { in: ['PENDING', 'SUPERSEDED', 'CANCELLED', 'PAID'] },
          OR: [
            { userId: memberId },
            { consultation: { is: { userId: memberId } } },
          ],
        },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          status: true,
          userId: true,
          consultation: { select: { userId: true } },
        },
      }),
    ]);
    // Internal review receipt evidence only. Ordinary callers and their public
    // response shape are unchanged. No clock-dependent checkedAt is hashed.
    captureSnapshot?.({ member, payments, grants, consultationPayments });
    if (reviewTargetPaymentId) {
      const matches = payments.filter(
        (payment) => payment.id === reviewTargetPaymentId,
      );
      if (
        matches.length !== 1 ||
        matches[0].status !== 'PAID' ||
        matches[0].kind !== 'MEMBERSHIP' ||
        matches[0].periodStart !== null ||
        matches[0].periodEnd !== null ||
        matches[0].reviewRequiredAt === null
      ) {
        throw new BadRequestException(
          '이용기간 배정 대상과 회원의 결제 내역이 일치하지 않습니다.',
        );
      }
    }
    const timelinePayments = reviewTargetPaymentId
      ? payments.filter((payment) => payment.id !== reviewTargetPaymentId)
      : payments;
    const plan = planPaidFirstMembership({
      referenceAt,
      preferredStart,
      planMonths: requested.planMonths,
      payments: timelinePayments.map((payment) => ({
        ...payment,
        challengeLinked: payment.studyChallenges.length > 0,
        reviewRequired: payment.reviewRequiredAt !== null,
        hasRefundRecord: [
          payment.refundedAt,
          payment.refundedById,
          payment.refundAmount,
          payment.refundCharge,
          payment.refundUsedDays,
          payment.refundExternalReference,
          payment.refundEvidence,
          payment.refundMemo,
        ].some((value) => value !== null),
      })),
      grants: grants.map((grant) => ({
        ...grant,
        eligibilityChallengeId: grant.eligibleStudyChallenge?.id ?? null,
      })),
    });
    const response: MembershipPaidFirstPreviewResponse = {
      ...plan,
      userId: memberId,
      generatedAt: referenceAt.toISOString(),
      timeZone: 'Asia/Seoul',
      requested,
      usageCheck: { status: 'NOT_CHECKED', checkedAt: null, sources: [] },
    };
    const quoteBlockers: MembershipPaidFirstPreviewResponse['blockers'] =
      consultationPayments
        .filter(
          (payment) =>
            payment.status !== 'PAID' ||
            payment.userId !== memberId ||
            (payment.consultation?.userId != null &&
              payment.consultation.userId !== memberId),
        )
        .map((payment) => ({
          code: 'CONSULTATION_PAYMENT_REVIEW_REQUIRED',
          message:
            payment.status === 'PAID'
              ? '상담 결제의 회원 연결이 일치하지 않아 이용기간을 확인해야 합니다.'
              : '기존 상담 결제 링크가 이후 승인될 수 있어 결제 및 이용기간을 먼저 확인해야 합니다.',
          paymentId: payment.id,
        }));
    if (quoteBlockers.length) {
      return this.block(response, [...response.blockers, ...quoteBlockers]);
    }
    if (plan.status === 'BLOCKED') return response;

    const ranges = this.mergeUsageRanges(
      plan.requiredUsageRanges.map((range) => ({
        start: new Date(range.startAt),
        end: new Date(range.endAtExclusive),
      })),
    );
    if (!ranges.length) {
      response.usageCheck.status = 'NOT_REQUIRED';
      return response;
    }
    const sources = await this.findUsageSources(
      tx,
      memberId,
      ranges,
      referenceAt,
    );
    response.usageCheck = {
      status: sources.length ? 'FOUND' : 'CLEAR',
      checkedAt: referenceAt.toISOString(),
      sources,
    };
    return sources.length
      ? this.block(response, [
          {
            code: 'SERVICE_ALREADY_USED',
            message:
              '이동 전후 무료 이용기간에 작업장 이용 또는 출석 기록이 있어 별도 확인이 필요합니다.',
          },
        ])
      : response;
  }

  private block(
    response: MembershipPaidFirstPreviewResponse,
    blockers: MembershipPaidFirstPreviewResponse['blockers'],
  ): MembershipPaidFirstPreviewResponse {
    return {
      ...response,
      status: 'BLOCKED',
      newPaidPeriod: null,
      grantMovements: [],
      accessWindow: null,
      requiredUsageRanges: [],
      blockers,
    };
  }

  private mergeUsageRanges(ranges: UsageRange[]): UsageRange[] {
    const merged: UsageRange[] = [];
    for (const current of [...ranges].sort(
      (left, right) => left.start.getTime() - right.start.getTime(),
    )) {
      const previous = merged.at(-1);
      if (!previous || current.start > previous.end) {
        merged.push({ ...current });
      } else if (current.end > previous.end) {
        previous.end = current.end;
      }
    }
    return merged;
  }

  private async findUsageSources(
    tx: Prisma.TransactionClient,
    userId: string,
    ranges: UsageRange[],
    referenceAt: Date,
  ): Promise<PaidFirstUsageSource[]> {
    const temporalRanges = ranges.map(({ start, end }) => ({
      OR: [
        // BREAK, zero-length/corrected rows and anomalous future evidence count.
        { startedAt: { gte: start, lt: end } },
        {
          startedAt: { lt: start },
          OR: [
            { endedAt: { gt: start } },
            // An open old session is not evidence of use in a future period.
            ...(start < referenceAt ? [{ endedAt: null }] : []),
          ],
        },
      ],
    }));
    const dailyRanges = ranges.map(({ start, end }) => ({
      date: { gte: seoulDateOnly(start), lt: seoulDateOnly(end) },
    }));
    const cameraRanges = ranges.map(({ start, end }, index) => ({
      OR: [
        dailyRanges[index],
        { joinedAt: { gte: start, lt: end } },
        {
          joinedAt: { lt: start },
          OR: [
            { leftAt: { gt: start } },
            ...(start < referenceAt ? [{ leftAt: null }] : []),
          ],
        },
      ],
    }));
    const evidence = await Promise.all([
      tx.studySession.findFirst({
        where: { userId, OR: temporalRanges },
        select: { id: true },
      }),
      tx.studyInterval.findFirst({
        where: { userId, OR: temporalRanges },
        select: { id: true },
      }),
      tx.camSession.findFirst({
        where: { userId, OR: cameraRanges },
        select: { id: true },
      }),
      tx.attendance.findFirst({
        where: {
          userId,
          OR: [
            {
              AND: [
                { OR: dailyRanges },
                {
                  OR: [
                    { firstStudyAt: { not: null } },
                    {
                      status: {
                        in: [AttendanceStatus.PRESENT, AttendanceStatus.LATE],
                      },
                    },
                  ],
                },
              ],
            },
            // Also fail closed on an inconsistent attendance date whose actual
            // first-study timestamp falls inside a moved range.
            ...ranges.map(({ start, end }) => ({
              firstStudyAt: { gte: start, lt: end },
            })),
          ],
        },
        select: { id: true },
      }),
    ]);
    const kinds: PaidFirstUsageSource[] = [
      'STUDY_SESSION',
      'STUDY_INTERVAL',
      'CAM_SESSION',
      'ATTENDANCE',
    ];
    return kinds.filter((_kind, index) => evidence[index] !== null);
  }
}
