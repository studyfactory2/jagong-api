import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AttendanceStatus, PaymentStatus, Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { MembershipPeriodPreviewInput } from '../../../libs/dto/membership/membership-period-preview.input';
import type {
  MembershipPeriodPreviewBlocker,
  MembershipPeriodPreviewChange,
  MembershipPeriodPreviewResponse,
} from '../../../libs/dto/membership/membership-period-preview.response';
import {
  addSeoulDays,
  parseSeoulDateOnly,
  seoulDateOnly,
} from '../../../libs/seoul-time';
import { planMembershipPeriodPreview } from '../domain/membership-period-preview';
import {
  hashMembershipPeriodPreviewValue,
  issueMembershipPeriodPreviewReceipt,
  verifyMembershipPeriodPreviewReceipt,
} from '../domain/membership-period-preview-receipt';

const challengeSelect = {
  id: true,
  userId: true,
  eligibilityPaymentId: true,
  eligibilityGrantId: true,
  rulesVersion: true,
  confirmedAt: true,
  startsAt: true,
  endsAtExclusive: true,
  requiredWeeks: true,
  weeklyTargetSeconds: true,
  status: true,
  finalizedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.StudyChallengeSelect;

const memberSelect = {
  id: true,
  role: true,
  branchId: true,
  isActive: true,
  memberStatus: true,
  startDate: true,
  membershipEnd: true,
  updatedAt: true,
  studyChallenges: {
    select: challengeSelect,
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.UserSelect;

const paymentSelect = {
  id: true,
  kind: true,
  userId: true,
  consultationId: true,
  manualRequestId: true,
  planMonths: true,
  amount: true,
  baseAmount: true,
  extraAmount: true,
  discountAmount: true,
  discountReason: true,
  discountedById: true,
  refundMonthlyBase: true,
  method: true,
  receiptUrl: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  periodStart: true,
  periodEnd: true,
  originalPeriodStart: true,
  originalPeriodEnd: true,
  originalPeriodCapturedAt: true,
  pgTxId: true,
  depositorName: true,
  paidAt: true,
  checkoutIssuedAt: true,
  checkoutExpiresAt: true,
  supersededAt: true,
  supersededById: true,
  adminMemo: true,
  confirmedById: true,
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
    select: challengeSelect,
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.PaymentSelect;

type UsageRange = { start: Date; end: Date };
type PeriodEvaluation = {
  response: MembershipPeriodPreviewResponse;
  assertFresh: (() => void) | null;
};

@Injectable()
export class MembershipPeriodPreviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  public async preview(
    adminId: string,
    paymentId: string,
    input: MembershipPeriodPreviewInput,
  ): Promise<MembershipPeriodPreviewResponse> {
    return await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return (await this.evaluate(tx, adminId, paymentId, input)).response;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  // The caller owns the fenced SERIALIZABLE transaction. Never open a second
  // transaction here: the checks and resulting writes must share one snapshot.
  public async prepareApply(
    tx: Prisma.TransactionClient,
    adminId: string,
    paymentId: string,
    input: MembershipPeriodPreviewInput,
  ): Promise<{
    response: MembershipPeriodPreviewResponse;
    assertFresh: () => void;
  }> {
    if (typeof input?.previewToken !== 'string' || !input.previewToken) {
      throw new BadRequestException(
        '저장하려면 미리보기 확인 정보가 필요합니다.',
      );
    }
    const result = await this.evaluate(tx, adminId, paymentId, input);
    if (
      result.response.status !== 'READY' ||
      !result.response.changes.length ||
      !result.assertFresh
    ) {
      throw this.stalePreview();
    }
    return { response: result.response, assertFresh: result.assertFresh };
  }

  private async evaluate(
    tx: Prisma.TransactionClient,
    adminId: string,
    paymentId: string,
    input: MembershipPeriodPreviewInput,
  ): Promise<PeriodEvaluation> {
    const requestedStart = this.parseDate(input?.startDate, '시작일');
    const requestedLastDay =
      input.endDateInclusive === undefined
        ? null
        : this.parseDate(input.endDateInclusive, '종료일');
    if (requestedLastDay && requestedLastDay < requestedStart) {
      throw new BadRequestException('종료일은 시작일보다 빠를 수 없습니다.');
    }
    if (
      typeof input.reason !== 'string' ||
      !input.reason.trim() ||
      input.reason.length > 500
    ) {
      throw new BadRequestException(
        '변경 사유를 1자 이상 500자 이내로 입력해주세요.',
      );
    }
    if (
      input.previewToken !== undefined &&
      (typeof input.previewToken !== 'string' ||
        input.previewToken.length > 4096 ||
        !/^mpp1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(input.previewToken))
    ) {
      throw new BadRequestException('미리보기 확인 정보가 올바르지 않습니다.');
    }

    const referenceAt = new Date();
    const target = await tx.payment.findUnique({
      where: { id: paymentId },
      select: { ...paymentSelect, user: { select: memberSelect } },
    });
    if (!target) throw new NotFoundException('결제 내역을 찾을 수 없습니다.');

    const base: MembershipPeriodPreviewResponse = {
      readOnly: true,
      applySupported: true,
      requiresRevalidation: true,
      generatedAt: referenceAt.toISOString(),
      previewToken: null,
      previewExpiresAt: null,
      timeZone: 'Asia/Seoul',
      userId: target.userId,
      targetPaymentId: paymentId,
      status: 'BLOCKED',
      requested: {
        startDate: input.startDate,
        endDateInclusive: input.endDateInclusive ?? null,
        preserveDuration: input.endDateInclusive === undefined,
        reason: input.reason.trim(),
      },
      changes: [],
      blockers: [],
    };
    const finish = (
      response: MembershipPeriodPreviewResponse,
      snapshot: unknown = null,
    ) => this.finishPreview(response, snapshot, adminId, input, referenceAt);
    if (target.kind !== 'MEMBERSHIP') {
      return finish(
        this.block(base, {
          code: 'PAYMENT_NOT_MEMBERSHIP',
          message: '금액만 기록한 결제에는 변경할 이용기간이 없습니다.',
          paymentId,
        }),
      );
    }
    if (target.status !== PaymentStatus.PAID) {
      return finish(
        this.block(base, {
          code: 'PAYMENT_NOT_PAID',
          message: '결제 완료된 이용기간만 변경을 미리 볼 수 있습니다.',
          paymentId,
        }),
      );
    }
    if (!target.userId || target.user?.role !== Role.MEMBER) {
      return finish(
        this.block(base, {
          code: 'PAYMENT_NOT_LINKED',
          message: '회원 계정에 연결된 결제만 이용기간을 변경할 수 있습니다.',
          paymentId,
        }),
      );
    }

    const [payments, grants] = await Promise.all([
      tx.payment.findMany({
        // Fingerprint the full timeline, including pending/refunded records.
        where: { userId: target.userId },
        select: paymentSelect,
        orderBy: { id: 'asc' },
      }),
      tx.membershipGrant.findMany({
        where: { userId: target.userId },
        select: {
          id: true,
          userId: true,
          type: true,
          days: true,
          periodStart: true,
          periodEnd: true,
          adminMemo: true,
          grantedById: true,
          sourceChallengeId: true,
          cancelledAt: true,
          createdAt: true,
          updatedAt: true,
          sourceChallenge: { select: challengeSelect },
          eligibleStudyChallenge: { select: challengeSelect },
        },
        orderBy: { id: 'asc' },
      }),
    ]);
    const plan = planMembershipPeriodPreview({
      targetPaymentId: paymentId,
      payments: payments
        .filter(
          (payment) =>
            payment.kind === 'MEMBERSHIP' &&
            payment.status === PaymentStatus.PAID,
        )
        .map((payment) => ({
          id: payment.id,
          periodStart: payment.periodStart,
          periodEnd: payment.periodEnd,
          createdAt: payment.createdAt,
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
      grants: grants.filter((grant) => grant.cancelledAt === null),
      requestedStart,
      requestedEndExclusive: requestedLastDay
        ? addSeoulDays(requestedLastDay, 1)
        : null,
      referenceAt,
    });
    if (plan.resolvedEndExclusive) {
      base.requested.endDateInclusive = seoulDateOnly(
        addSeoulDays(plan.resolvedEndExclusive, -1),
      )
        .toISOString()
        .slice(0, 10);
    }
    if (plan.blockers.length)
      return finish({ ...base, blockers: plan.blockers });

    // Query the union once, rather than four queries for every future payment.
    const ranges = this.mergeUsageRanges(
      plan.changes.flatMap((change) => this.usageRanges(change)),
    );
    if (
      ranges.length &&
      (await this.hasUsage(tx, target.userId, ranges, referenceAt))
    ) {
      return finish(
        this.block(base, {
          code: 'SERVICE_ALREADY_USED',
          message:
            '변경하려는 기간에 작업장 이용 또는 출석 기록이 있어 이동하거나 제외할 수 없습니다.',
        }),
      );
    }

    return finish(
      {
        ...base,
        status: plan.changes.length ? 'READY' : 'NO_CHANGE',
        changes: plan.changes,
      },
      {
        member: target.user,
        payments,
        grants,
        // READY means these exact affected ranges passed the usage checks.
        usageRanges: ranges,
      },
    );
  }

  private stalePreview(): ConflictException {
    return new ConflictException(
      '미리보기 정보가 만료되었거나 이용기간·결제·이용 기록이 변경되었습니다. 다시 미리보기를 확인해주세요.',
    );
  }

  private finishPreview(
    response: MembershipPeriodPreviewResponse,
    snapshot: unknown,
    adminId: string,
    input: MembershipPeriodPreviewInput,
    referenceAt: Date,
  ): PeriodEvaluation {
    if (response.status !== 'READY') {
      if (input.previewToken !== undefined) throw this.stalePreview();
      return { response, assertFresh: null };
    }
    if (!response.userId) throw this.stalePreview();

    const checkedAt = new Date();
    const secret = this.config.get<string>('JWT_SECRET');
    if (typeof secret !== 'string' || !secret.trim()) {
      throw new ServiceUnavailableException(
        '이용기간 미리보기 확인 정보를 만들 수 없습니다. 잠시 후 다시 시도해주세요.',
      );
    }
    const context = {
      actorId: adminId,
      memberId: response.userId,
      targetPaymentId: response.targetPaymentId,
      requestHash: hashMembershipPeriodPreviewValue({
        startDate: input.startDate,
        endDateInclusive: input.endDateInclusive ?? null,
        preserveDuration: input.endDateInclusive === undefined,
        reason: input.reason.trim(),
      }),
      snapshotHash: hashMembershipPeriodPreviewValue(snapshot),
      proposalHash: hashMembershipPeriodPreviewValue(response.changes),
    };
    // Capture the original receipt, not the refreshed receipt returned to a
    // preview client. Apply rechecks this after its writes, just before commit.
    const originalToken = input.previewToken;
    const assertFreshAt = (now: Date) => {
      if (
        seoulDateOnly(referenceAt).getTime() !== seoulDateOnly(now).getTime() ||
        (originalToken !== undefined &&
          !verifyMembershipPeriodPreviewReceipt(
            originalToken,
            context,
            secret,
            now,
          ))
      )
        throw this.stalePreview();
    };
    assertFreshAt(checkedAt);

    return {
      response: {
        ...response,
        ...issueMembershipPeriodPreviewReceipt(context, secret, checkedAt),
      },
      assertFresh: () => assertFreshAt(new Date()),
    };
  }

  private parseDate(value: unknown, label: string): Date {
    const date =
      typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
        ? parseSeoulDateOnly(value)
        : null;
    if (!date) {
      throw new BadRequestException(
        `${label}은 올바른 YYYY-MM-DD 날짜여야 합니다.`,
      );
    }
    return date;
  }

  private block(
    base: MembershipPeriodPreviewResponse,
    blocker: MembershipPeriodPreviewBlocker,
  ): MembershipPeriodPreviewResponse {
    return { ...base, blockers: [blocker] };
  }

  private usageRanges(change: MembershipPeriodPreviewChange): UsageRange[] {
    const before = {
      start: new Date(change.before.startAt),
      end: new Date(change.before.endAtExclusive),
    };
    const after = {
      start: new Date(change.after.startAt),
      end: new Date(change.after.endAtExclusive),
    };
    if (before.start.getTime() !== after.start.getTime())
      return [before, after];
    // An end-only extension keeps past use. A shortening must not remove evidence.
    return after.end < before.end
      ? [{ start: after.end, end: before.end }]
      : [];
  }

  private mergeUsageRanges(ranges: UsageRange[]): UsageRange[] {
    const merged: UsageRange[] = [];
    for (const current of [...ranges].sort(
      (left, right) => left.start.getTime() - right.start.getTime(),
    )) {
      const previous = merged[merged.length - 1];
      if (!previous || current.start > previous.end) {
        merged.push({ ...current });
      } else if (current.end > previous.end) {
        previous.end = current.end;
      }
    }
    return merged;
  }

  private async hasUsage(
    tx: Prisma.TransactionClient,
    userId: string,
    ranges: UsageRange[],
    referenceAt: Date,
  ): Promise<boolean> {
    const temporalRanges = ranges.map(({ start, end }) => ({
      OR: [
        // Includes corrected zero-length rows and anomalous future evidence.
        { startedAt: { gte: start, lt: end } },
        {
          startedAt: { lt: start },
          OR: [
            { endedAt: { gt: start } },
            // Open sessions imply use only through now, not through future months.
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
        select: { id: true },
      }),
    ]);
    return evidence.some(Boolean);
  }
}
