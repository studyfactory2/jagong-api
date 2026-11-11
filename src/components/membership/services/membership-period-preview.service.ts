import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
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

const paymentSelect = {
  id: true,
  userId: true,
  status: true,
  createdAt: true,
  periodStart: true,
  periodEnd: true,
  reviewRequiredAt: true,
  refundedAt: true,
  refundedById: true,
  refundAmount: true,
  refundCharge: true,
  refundUsedDays: true,
  refundExternalReference: true,
  refundEvidence: true,
  refundMemo: true,
  // Any source link protects the payment, even inconsistent legacy ownership.
  _count: { select: { studyChallenges: true } },
} satisfies Prisma.PaymentSelect;

type UsageRange = { start: Date; end: Date };

@Injectable()
export class MembershipPeriodPreviewService {
  constructor(private readonly prisma: PrismaService) {}

  public async preview(
    paymentId: string,
    input: MembershipPeriodPreviewInput,
  ): Promise<MembershipPeriodPreviewResponse> {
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

    return await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        const referenceAt = new Date();
        const target = await tx.payment.findUnique({
          where: { id: paymentId },
          select: { ...paymentSelect, user: { select: { role: true } } },
        });
        if (!target)
          throw new NotFoundException('결제 내역을 찾을 수 없습니다.');

        const base: MembershipPeriodPreviewResponse = {
          readOnly: true,
          applySupported: false,
          requiresRevalidation: true,
          generatedAt: referenceAt.toISOString(),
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
        if (target.status !== PaymentStatus.PAID) {
          return this.block(base, {
            code: 'PAYMENT_NOT_PAID',
            message: '결제 완료된 이용기간만 변경을 미리 볼 수 있습니다.',
            paymentId,
          });
        }
        if (!target.userId || target.user?.role !== Role.MEMBER) {
          return this.block(base, {
            code: 'PAYMENT_NOT_LINKED',
            message: '회원 계정에 연결된 결제만 이용기간을 변경할 수 있습니다.',
            paymentId,
          });
        }

        const [payments, grants] = await Promise.all([
          tx.payment.findMany({
            where: { userId: target.userId, status: PaymentStatus.PAID },
            select: paymentSelect,
            orderBy: [
              { periodStart: 'asc' },
              { createdAt: 'asc' },
              { id: 'asc' },
            ],
          }),
          tx.membershipGrant.findMany({
            where: { userId: target.userId, cancelledAt: null },
            select: {
              id: true,
              type: true,
              periodStart: true,
              periodEnd: true,
            },
            orderBy: [{ periodStart: 'asc' }, { id: 'asc' }],
          }),
        ]);
        const plan = planMembershipPeriodPreview({
          targetPaymentId: paymentId,
          payments: payments.map((payment) => ({
            id: payment.id,
            periodStart: payment.periodStart,
            periodEnd: payment.periodEnd,
            createdAt: payment.createdAt,
            challengeLinked: payment._count.studyChallenges > 0,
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
          grants,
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
        if (plan.blockers.length) return { ...base, blockers: plan.blockers };

        // Query the union once, rather than four queries for every future payment.
        const ranges = this.mergeUsageRanges(
          plan.changes.flatMap((change) => this.usageRanges(change)),
        );
        if (
          ranges.length &&
          (await this.hasUsage(tx, target.userId, ranges, referenceAt))
        ) {
          return this.block(base, {
            code: 'SERVICE_ALREADY_USED',
            message:
              '변경하려는 기간에 작업장 이용 또는 출석 기록이 있어 이동하거나 제외할 수 없습니다.',
          });
        }

        return {
          ...base,
          status: plan.changes.length ? 'READY' : 'NO_CHANGE',
          changes: plan.changes,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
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
