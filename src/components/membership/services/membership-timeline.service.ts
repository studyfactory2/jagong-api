import { Injectable, NotFoundException } from '@nestjs/common';
import {
  MembershipGrantType,
  PaymentStatus,
  Prisma,
  Role,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import type {
  MembershipTimelineChallenge,
  MembershipTimelineEntry,
  MembershipTimelineGrant,
  MembershipTimelinePayment,
  MembershipTimelineResponse,
} from '../../../libs/dto/membership/membership-timeline.response';
import {
  addSeoulDays,
  seoulDateOnly,
  startOfSeoulDay,
} from '../../../libs/seoul-time';

const challengeSelect = {
  id: true,
  userId: true,
  status: true,
  startsAt: true,
  endsAtExclusive: true,
  confirmedAt: true,
} satisfies Prisma.StudyChallengeSelect;

type TimelineChallengeRow = Prisma.StudyChallengeGetPayload<{
  select: typeof challengeSelect;
}>;

@Injectable()
export class MembershipTimelineService {
  constructor(private readonly prisma: PrismaService) {}

  public async getMemberTimeline(
    userId: string,
  ): Promise<MembershipTimelineResponse> {
    return await this.prisma.$transaction(
      async (tx) => {
        // Enforce the endpoint's read-only boundary, not just its conventions.
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        const referenceAt = new Date();
        const member = await tx.user.findUnique({
          where: { id: userId },
          select: {
            role: true,
            isActive: true,
            memberStatus: true,
            startDate: true,
            membershipEnd: true,
          },
        });
        if (!member || member.role !== Role.MEMBER) {
          throw new NotFoundException('회원을 찾을 수 없습니다.');
        }

        const [payments, grants] = await Promise.all([
          tx.payment.findMany({
            where: { userId, kind: 'MEMBERSHIP' },
            select: {
              id: true,
              createdAt: true,
              periodStart: true,
              periodEnd: true,
              originalPeriodStart: true,
              originalPeriodEnd: true,
              originalPeriodCapturedAt: true,
              status: true,
              paidAt: true,
              amount: true,
              planMonths: true,
              method: true,
              discountAmount: true,
              refundMonthlyBase: true,
              refundedAt: true,
              refundAmount: true,
              refundCharge: true,
              refundUsedDays: true,
              confirmedById: true,
              consultationId: true,
              reviewRequiredAt: true,
              studyChallenges: {
                where: { userId },
                select: challengeSelect,
                orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
              },
            },
          }),
          tx.membershipGrant.findMany({
            where: { userId },
            select: {
              id: true,
              createdAt: true,
              periodStart: true,
              periodEnd: true,
              originalPeriodStart: true,
              originalPeriodEnd: true,
              originalPeriodCapturedAt: true,
              type: true,
              purpose: true,
              days: true,
              cancelledAt: true,
              grantedById: true,
              adminMemo: true,
              sourceChallengeId: true,
              sourceChallenge: { select: challengeSelect },
              eligibleStudyChallenge: { select: challengeSelect },
            },
          }),
        ]);

        const entries: MembershipTimelineEntry[] = [
          ...payments.map((payment): MembershipTimelinePayment => {
            const { id, createdAt, periodStart, periodEnd, studyChallenges } =
              payment;
            return {
              ...this.periodDetails(
                periodStart,
                periodEnd,
                referenceAt,
                payment.status === PaymentStatus.PAID,
              ),
              ...this.originalPeriodDetails(payment),
              sourceType: 'PAYMENT',
              sourceId: id,
              createdAt: createdAt.toISOString(),
              protection: studyChallenges.length
                ? 'CHALLENGE_LINKED_PAYMENT'
                : null,
              payment: {
                status: payment.status,
                paidAt: this.iso(payment.paidAt),
                amount: payment.amount,
                planMonths: payment.planMonths,
                method: payment.method,
                discountAmount: payment.discountAmount,
                refundMonthlyBase: payment.refundMonthlyBase,
                refundedAt: this.iso(payment.refundedAt),
                refundAmount: payment.refundAmount,
                refundCharge: payment.refundCharge,
                refundUsedDays: payment.refundUsedDays,
                confirmedById: payment.confirmedById,
                consultationId: payment.consultationId,
                reviewRequiredAt: this.iso(payment.reviewRequiredAt),
              },
              eligibilityChallenges: studyChallenges.map((challenge) =>
                this.challengeDetails(challenge, userId),
              ),
            };
          }),
          ...grants.map(
            (grant): MembershipTimelineGrant => ({
              ...this.periodDetails(
                grant.periodStart,
                grant.periodEnd,
                referenceAt,
                grant.cancelledAt === null,
              ),
              ...this.originalPeriodDetails(grant),
              sourceType: 'GRANT',
              sourceId: grant.id,
              createdAt: grant.createdAt.toISOString(),
              protection:
                grant.type === MembershipGrantType.TRIAL
                  ? null
                  : 'CHALLENGE_BENEFIT',
              grant: {
                type: grant.type,
                purpose: grant.purpose,
                days: grant.days,
                cancelledAt: this.iso(grant.cancelledAt),
                grantedById: grant.grantedById,
                adminMemo: grant.adminMemo,
                sourceChallengeId: grant.sourceChallengeId,
              },
              sourceChallenge: this.challengeDetails(
                grant.sourceChallenge,
                userId,
              ),
              eligibilityChallenge: this.challengeDetails(
                grant.eligibleStudyChallenge,
                userId,
              ),
            }),
          ),
        ];

        entries.sort((left, right) => {
          const leftStart =
            left.effectivePeriod?.startAt ?? left.recordedPeriod.startAt;
          const rightStart =
            right.effectivePeriod?.startAt ?? right.recordedPeriod.startAt;
          if (leftStart !== rightStart) {
            if (leftStart === null) return 1;
            if (rightStart === null) return -1;
            return leftStart < rightStart ? -1 : 1;
          }
          for (const key of ['createdAt', 'sourceType', 'sourceId'] as const) {
            if (left[key] !== right[key])
              return left[key] < right[key] ? -1 : 1;
          }
          return 0;
        });

        return {
          userId,
          generatedAt: referenceAt.toISOString(),
          timeZone: 'Asia/Seoul',
          readOnly: true,
          member: {
            isActive: member.isActive,
            memberStatus: member.memberStatus,
          },
          accessCache: {
            startAt: this.iso(member.startDate),
            endAtExclusive: this.iso(member.membershipEnd),
          },
          entries,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  private periodDetails(
    start: Date | null,
    end: Date | null,
    referenceAt: Date,
    sourceIsEntitlement: boolean,
  ): Pick<
    MembershipTimelineEntry,
    | 'recordedPeriod'
    | 'effectivePeriod'
    | 'originalPeriod'
    | 'originalPeriodStatus'
    | 'originalPeriodCapturedAt'
    | 'periodStatus'
    | 'temporalStatus'
    | 'isEntitlement'
    | 'coversReferenceTime'
  > {
    const normalizedStart = this.iso(start) ? startOfSeoulDay(start) : null;
    const normalizedEnd = this.iso(end) ? startOfSeoulDay(end) : null;
    const valid = Boolean(
      normalizedStart && normalizedEnd && normalizedStart < normalizedEnd,
    );
    const periodStatus =
      !start || !end ? 'MISSING' : valid ? 'VALID' : 'INVALID';
    const temporalStatus = !valid
      ? 'UNKNOWN'
      : referenceAt < normalizedStart
        ? 'SCHEDULED'
        : referenceAt >= normalizedEnd
          ? 'ENDED'
          : 'CURRENT';
    const isEntitlement = sourceIsEntitlement && valid;

    return {
      recordedPeriod: {
        startAt: this.iso(start),
        endAtExclusive: this.iso(end),
      },
      effectivePeriod: valid
        ? {
            startAt: normalizedStart.toISOString(),
            endAtExclusive: normalizedEnd.toISOString(),
            startDate: seoulDateOnly(normalizedStart)
              .toISOString()
              .slice(0, 10),
            endDateInclusive: seoulDateOnly(addSeoulDays(normalizedEnd, -1))
              .toISOString()
              .slice(0, 10),
          }
        : null,
      originalPeriod: null,
      originalPeriodStatus: 'NOT_CAPTURED',
      originalPeriodCapturedAt: null,
      periodStatus,
      temporalStatus,
      isEntitlement,
      coversReferenceTime: isEntitlement && temporalStatus === 'CURRENT',
    };
  }

  private originalPeriodDetails(payment: {
    originalPeriodStart: Date | null;
    originalPeriodEnd: Date | null;
    originalPeriodCapturedAt: Date | null;
  }): Pick<
    MembershipTimelinePayment,
    'originalPeriod' | 'originalPeriodStatus' | 'originalPeriodCapturedAt'
  > {
    const capturedAt = this.iso(payment.originalPeriodCapturedAt);
    const period = capturedAt
      ? this.periodDetails(
          payment.originalPeriodStart,
          payment.originalPeriodEnd,
          payment.originalPeriodCapturedAt,
          false,
        ).effectivePeriod
      : null;

    if (!period) {
      return {
        originalPeriod: null,
        originalPeriodStatus: 'NOT_CAPTURED',
        originalPeriodCapturedAt: null,
      };
    }

    return {
      originalPeriod: {
        ...period,
        // Preserve the exact snapshot timestamps; only display dates use Seoul.
        startAt: this.iso(payment.originalPeriodStart),
        endAtExclusive: this.iso(payment.originalPeriodEnd),
      },
      originalPeriodStatus: 'CAPTURED',
      originalPeriodCapturedAt: capturedAt,
    };
  }

  private challengeDetails(
    challenge: TimelineChallengeRow | null,
    userId: string,
  ): MembershipTimelineChallenge | null {
    if (!challenge || challenge.userId !== userId) return null;
    return {
      id: challenge.id,
      status: challenge.status,
      startsAt: challenge.startsAt.toISOString(),
      endsAtExclusive: challenge.endsAtExclusive.toISOString(),
      confirmedAt: this.iso(challenge.confirmedAt),
    };
  }

  private iso(value: Date | null): string | null {
    return value && Number.isFinite(value.getTime())
      ? value.toISOString()
      : null;
  }
}
