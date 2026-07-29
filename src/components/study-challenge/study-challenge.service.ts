import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MembershipGrantType,
  PaymentStatus,
  Prisma,
  Role,
  StudyChallengeStatus,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { runSerializableTransaction } from '../../database/serializable-transaction';
import {
  firstSeoulMondayOnOrAfter,
  startOfSeoulDay,
} from '../../libs/seoul-time';
import { extendMembershipEnd } from '../membership/membership-window';

const CHALLENGE_WEEK_COUNT = 4;
const WEEKLY_TARGET_HOURS = 60;
const SECONDS_PER_HOUR = 60 * 60;
const WEEKLY_TARGET_SECONDS = WEEKLY_TARGET_HOURS * SECONDS_PER_HOUR;
const DAYS_PER_WEEK = 7;
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_CHALLENGE_EXTENSION_DAYS = 6;
const CHALLENGE_EXTENSION_MEMO = '4주 공부 도전 이용기간 연장';

type StudyChallengeWithWeeks = Prisma.StudyChallengeGetPayload<{
  include: { weeks: true };
}>;

type EligibleAccess = {
  kind: 'PAYMENT' | 'REWARD';
  id: string;
  periodEnd: Date;
};

@Injectable()
export class StudyChallengeService {
  constructor(private readonly prisma: PrismaService) {}

  public async ensureFourWeekChallenge(
    userId: string,
    referenceAt: Date,
  ): Promise<StudyChallengeWithWeeks> {
    if (!userId.trim()) {
      throw new BadRequestException('회원 정보가 필요합니다.');
    }
    if (
      !(referenceAt instanceof Date) ||
      !Number.isFinite(referenceAt.getTime())
    ) {
      throw new BadRequestException('도전 시작 기준일이 올바르지 않습니다.');
    }

    const startsAt = firstSeoulMondayOnOrAfter(referenceAt);
    const endsAtExclusive = this.addDays(
      startsAt,
      CHALLENGE_WEEK_COUNT * DAYS_PER_WEEK,
    );
    const weeks = Array.from({ length: CHALLENGE_WEEK_COUNT }, (_, index) => {
      const weekStartsAt = this.addDays(startsAt, index * DAYS_PER_WEEK);
      return {
        weekNumber: index + 1,
        startsAt: weekStartsAt,
        endsAtExclusive: this.addDays(weekStartsAt, DAYS_PER_WEEK),
      };
    });

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const member = await tx.user.findUnique({
          where: { id: userId },
          select: {
            role: true,
            isActive: true,
            startDate: true,
            membershipEnd: true,
          },
        });
        if (!member) {
          throw new NotFoundException('회원을 찾을 수 없습니다.');
        }
        if (member.role !== Role.MEMBER) {
          throw new BadRequestException(
            '회원만 공부 도전에 참여할 수 있습니다.',
          );
        }
        if (!member.isActive) {
          throw new BadRequestException(
            '활성화된 회원만 도전에 참여할 수 있습니다.',
          );
        }
        if (!member.startDate || startOfSeoulDay(member.startDate) > startsAt) {
          throw new BadRequestException(
            '이용 시작일부터 도전에 참여할 수 있습니다.',
          );
        }

        const existing = await tx.studyChallenge.findUnique({
          where: { userId_startsAt: { userId, startsAt } },
          include: { weeks: { orderBy: { weekNumber: 'asc' } } },
        });
        if (existing) {
          this.assertCompleteChallenge(existing, weeks);
          if (existing.status === StudyChallengeStatus.CANCELLED) {
            throw new ConflictException('취소된 4주 도전입니다.');
          }
        }

        const eligibleAccess = await this.findEligibleAccess(
          tx,
          userId,
          startsAt,
          existing,
        );
        if (!eligibleAccess) {
          throw new BadRequestException(
            '유료 이용권 또는 도전 보상 이용권이 있어야 참여할 수 있습니다.',
          );
        }

        if (existing) {
          const eligibility = this.eligibilityData(eligibleAccess);
          const hasCurrentEligibility =
            existing.eligibilityPaymentId ===
              eligibility.eligibilityPaymentId &&
            existing.eligibilityGrantId === eligibility.eligibilityGrantId;
          const challenge = hasCurrentEligibility
            ? existing
            : await tx.studyChallenge.update({
                where: { id: existing.id },
                data: eligibility,
                include: { weeks: { orderBy: { weekNumber: 'asc' } } },
              });

          await this.ensureChallengeCoverage(
            tx,
            userId,
            challenge.id,
            member.membershipEnd ? startOfSeoulDay(member.membershipEnd) : null,
            eligibleAccess.periodEnd,
            endsAtExclusive,
          );

          return challenge;
        }

        const overlapping = await tx.studyChallenge.findFirst({
          where: {
            userId,
            status: { not: StudyChallengeStatus.CANCELLED },
            startsAt: { lt: endsAtExclusive },
            endsAtExclusive: { gt: startsAt },
          },
          select: { id: true },
        });
        if (overlapping) {
          throw new ConflictException(
            '이미 진행 예정이거나 진행 중인 4주 도전이 있습니다.',
          );
        }

        const challenge = await tx.studyChallenge.create({
          data: {
            userId,
            ...this.eligibilityData(eligibleAccess),
            startsAt,
            endsAtExclusive,
            requiredWeeks: CHALLENGE_WEEK_COUNT,
            weeklyTargetSeconds: WEEKLY_TARGET_SECONDS,
            weeks: { create: weeks },
          },
          include: { weeks: { orderBy: { weekNumber: 'asc' } } },
        });

        await this.ensureChallengeCoverage(
          tx,
          userId,
          challenge.id,
          member.membershipEnd ? startOfSeoulDay(member.membershipEnd) : null,
          eligibleAccess.periodEnd,
          endsAtExclusive,
        );

        return challenge;
      },
      '공부 도전이 동시에 변경되었습니다. 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );
  }

  private async findEligibleAccess(
    tx: Prisma.TransactionClient,
    userId: string,
    startsAt: Date,
    existing: StudyChallengeWithWeeks | null,
  ): Promise<EligibleAccess | null> {
    if (existing?.eligibilityPaymentId && existing.eligibilityGrantId) {
      throw new ConflictException(
        '공부 도전의 이용권 출처 정보가 올바르지 않습니다.',
      );
    }

    if (existing?.eligibilityPaymentId) {
      const payment = await tx.payment.findFirst({
        where: {
          id: existing.eligibilityPaymentId,
          userId,
          status: PaymentStatus.PAID,
          periodStart: { not: null },
          periodEnd: { not: null },
        },
        select: { id: true, periodStart: true, periodEnd: true },
      });
      if (payment?.periodStart && payment.periodEnd) {
        const storedPayment = this.toEligibleAccess(
          'PAYMENT',
          payment.id,
          payment.periodStart,
          payment.periodEnd,
          startsAt,
        );
        if (storedPayment) return storedPayment;
      }
    }

    if (existing?.eligibilityGrantId) {
      const grant = await tx.membershipGrant.findFirst({
        where: {
          id: existing.eligibilityGrantId,
          userId,
          type: MembershipGrantType.CHALLENGE_REWARD,
          cancelledAt: null,
        },
        select: { id: true, periodStart: true, periodEnd: true },
      });
      if (grant) {
        const storedReward = this.toEligibleAccess(
          'REWARD',
          grant.id,
          grant.periodStart,
          grant.periodEnd,
          startsAt,
        );
        if (storedReward) return storedReward;
      }
    }

    const [payments, rewards] = await Promise.all([
      tx.payment.findMany({
        where: {
          userId,
          status: PaymentStatus.PAID,
          periodStart: { not: null },
          periodEnd: { not: null },
        },
        select: {
          id: true,
          planMonths: true,
          periodStart: true,
          periodEnd: true,
          _count: {
            select: {
              studyChallenges: {
                where: { status: { not: StudyChallengeStatus.CANCELLED } },
              },
            },
          },
        },
      }),
      tx.membershipGrant.findMany({
        where: {
          userId,
          type: MembershipGrantType.CHALLENGE_REWARD,
          cancelledAt: null,
          eligibleStudyChallenge: null,
        },
        select: { id: true, periodStart: true, periodEnd: true },
      }),
    ]);

    const paid = payments
      .flatMap((payment) => {
        if (!payment.periodStart || !payment.periodEnd) return [];
        if (payment._count.studyChallenges >= payment.planMonths) return [];
        const access = this.toEligibleAccess(
          'PAYMENT',
          payment.id,
          payment.periodStart,
          payment.periodEnd,
          startsAt,
        );
        return access ? [access] : [];
      })
      .sort((a, b) => b.periodEnd.getTime() - a.periodEnd.getTime())[0];
    if (paid) {
      return { kind: 'PAYMENT', id: paid.id, periodEnd: paid.periodEnd };
    }

    const reward = rewards
      .flatMap((grant) => {
        const access = this.toEligibleAccess(
          'REWARD',
          grant.id,
          grant.periodStart,
          grant.periodEnd,
          startsAt,
        );
        return access ? [access] : [];
      })
      .sort((a, b) => b.periodEnd.getTime() - a.periodEnd.getTime())[0];
    if (!reward) return null;

    return { kind: 'REWARD', id: reward.id, periodEnd: reward.periodEnd };
  }

  private toEligibleAccess(
    kind: EligibleAccess['kind'],
    id: string,
    periodStartValue: Date,
    periodEndValue: Date,
    startsAt: Date,
  ): EligibleAccess | null {
    const periodStart = startOfSeoulDay(periodStartValue);
    const periodEnd = startOfSeoulDay(periodEndValue);
    if (periodStart > startsAt || startsAt >= periodEnd) return null;
    return { kind, id, periodEnd };
  }

  private eligibilityData(eligibleAccess: EligibleAccess): {
    eligibilityPaymentId: string | null;
    eligibilityGrantId: string | null;
  } {
    return eligibleAccess.kind === 'PAYMENT'
      ? {
          eligibilityPaymentId: eligibleAccess.id,
          eligibilityGrantId: null,
        }
      : {
          eligibilityPaymentId: null,
          eligibilityGrantId: eligibleAccess.id,
        };
  }

  private async ensureChallengeCoverage(
    tx: Prisma.TransactionClient,
    userId: string,
    challengeId: string,
    membershipEnd: Date | null,
    eligibleAccessEnd: Date,
    challengeEndsAt: Date,
  ): Promise<void> {
    const coverageEnd =
      membershipEnd && membershipEnd > eligibleAccessEnd
        ? membershipEnd
        : eligibleAccessEnd;
    const needsExtension = coverageEnd < challengeEndsAt;

    if (needsExtension) {
      const extensionMilliseconds =
        challengeEndsAt.getTime() - coverageEnd.getTime();
      const extensionDays = Math.ceil(
        extensionMilliseconds / MILLISECONDS_PER_DAY,
      );
      if (extensionDays > MAX_CHALLENGE_EXTENSION_DAYS) {
        throw new ConflictException(
          '도전 종료일까지 연장 가능한 이용기간을 초과했습니다.',
        );
      }

      await tx.membershipGrant.upsert({
        where: {
          sourceChallengeId_type: {
            sourceChallengeId: challengeId,
            type: MembershipGrantType.CHALLENGE_EXTENSION,
          },
        },
        create: {
          userId,
          type: MembershipGrantType.CHALLENGE_EXTENSION,
          days: extensionDays,
          periodStart: coverageEnd,
          periodEnd: challengeEndsAt,
          adminMemo: CHALLENGE_EXTENSION_MEMO,
          sourceChallengeId: challengeId,
        },
        update: {
          days: extensionDays,
          periodStart: coverageEnd,
          periodEnd: challengeEndsAt,
          adminMemo: CHALLENGE_EXTENSION_MEMO,
          cancelledAt: null,
        },
      });
    }

    const effectiveMembershipEnd = needsExtension
      ? challengeEndsAt
      : coverageEnd;

    await extendMembershipEnd(tx, userId, effectiveMembershipEnd);
  }

  private assertCompleteChallenge(
    challenge: StudyChallengeWithWeeks,
    expectedWeeks: Array<{
      weekNumber: number;
      startsAt: Date;
      endsAtExclusive: Date;
    }>,
  ): void {
    const expectedEnd =
      expectedWeeks[expectedWeeks.length - 1]?.endsAtExclusive;
    const complete =
      expectedEnd !== undefined &&
      challenge.requiredWeeks === CHALLENGE_WEEK_COUNT &&
      challenge.weeklyTargetSeconds === WEEKLY_TARGET_SECONDS &&
      challenge.endsAtExclusive.getTime() === expectedEnd.getTime() &&
      challenge.weeks.length === CHALLENGE_WEEK_COUNT &&
      challenge.weeks.every((week, index) => {
        const expected = expectedWeeks[index];
        return (
          week.weekNumber === expected.weekNumber &&
          week.startsAt.getTime() === expected.startsAt.getTime() &&
          week.endsAtExclusive.getTime() === expected.endsAtExclusive.getTime()
        );
      });

    if (!complete) {
      throw new ConflictException(
        '기존 공부 도전의 주차 정보가 완전하지 않습니다.',
      );
    }
  }

  private addDays(date: Date, days: number): Date {
    return new Date(date.getTime() + days * MILLISECONDS_PER_DAY);
  }
}
