import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MemberStatus,
  MembershipGrantType,
  PaymentStatus,
  Prisma,
  Role,
  StudyChallengeStatus,
  StudyChallengeWeekStatus,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { runSerializableTransaction } from '../../database/serializable-transaction';
import {
  addSeoulDays,
  firstSeoulMondayOnOrAfter,
  startOfSeoulDay,
} from '../../libs/seoul-time';
import { JoinStudyChallengeInput } from '../../libs/dto/study-challenge/study-challenge.input';
import {
  STUDY_CHALLENGE_RULES_VERSION,
  STUDY_CHALLENGE_WEEK_COUNT,
  STUDY_CHALLENGE_WEEKLY_TARGET_SECONDS,
} from '../../libs/study-challenge-rules';
import { extendMembershipEnd } from '../membership/domain/membership-window';
import { StudyDurationAggregationService } from '../study-time/services/study-duration-aggregation.service';
import { StudyChallengeReconciliationService } from './services/study-challenge-reconciliation.service';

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
  constructor(
    private readonly prisma: PrismaService,
    private readonly reconciliation: StudyChallengeReconciliationService,
    private readonly studyDuration: StudyDurationAggregationService,
  ) {}

  public async getMyChallengeStatus(userId: string) {
    const referenceAt = new Date();
    await this.reconciliation.reconcileForUser(userId, referenceAt);
    const { startsAt, endsAtExclusive } = this.nextChallengeWindow(referenceAt);

    return await this.prisma.$transaction(async (tx) => {
      const [member, existing, currentChallenge, latestResult, overlapping] =
        await Promise.all([
          tx.user.findUnique({
            where: { id: userId },
            select: {
              role: true,
              isActive: true,
              memberStatus: true,
              startDate: true,
            },
          }),
          tx.studyChallenge.findUnique({
            where: { userId_startsAt: { userId, startsAt } },
            include: { weeks: { orderBy: { weekNumber: 'asc' } } },
          }),
          tx.studyChallenge.findFirst({
            where: {
              userId,
              status: {
                in: [
                  StudyChallengeStatus.SCHEDULED,
                  StudyChallengeStatus.ACTIVE,
                ],
              },
            },
            orderBy: { startsAt: 'asc' },
            include: { weeks: { orderBy: { weekNumber: 'asc' } } },
          }),
          tx.studyChallenge.findFirst({
            where: {
              userId,
              status: {
                in: [StudyChallengeStatus.PASSED, StudyChallengeStatus.FAILED],
              },
            },
            orderBy: { startsAt: 'desc' },
            include: { weeks: { orderBy: { weekNumber: 'asc' } } },
          }),
          tx.studyChallenge.findFirst({
            where: {
              userId,
              status: { not: StudyChallengeStatus.CANCELLED },
              startsAt: { lt: endsAtExclusive },
              endsAtExclusive: { gt: startsAt },
            },
            select: { id: true },
          }),
        ]);

      if (!member) {
        throw new NotFoundException('회원을 찾을 수 없습니다.');
      }

      const currentWeek =
        currentChallenge?.confirmedAt &&
        currentChallenge.weeks.find(
          (week) =>
            week.status === StudyChallengeWeekStatus.PENDING &&
            week.startsAt <= referenceAt &&
            referenceAt < week.endsAtExclusive,
        );
      const currentWeekProgress = currentWeek
        ? await this.studyDuration.aggregateUserInTransaction(
            tx,
            userId,
            {
              startsAt: currentWeek.startsAt,
              endsAtExclusive: currentWeek.endsAtExclusive,
            },
            referenceAt,
          )
        : null;

      let unavailableReason: string | null = null;
      if (member.role !== Role.MEMBER) {
        unavailableReason = '회원만 공부 도전에 참여할 수 있습니다.';
      } else if (!member.isActive) {
        unavailableReason = '활성화된 회원만 도전에 참여할 수 있습니다.';
      } else if (member.memberStatus !== MemberStatus.ACTIVE) {
        unavailableReason = '차단된 회원은 도전에 참여할 수 없습니다.';
      } else if (
        !member.startDate ||
        startOfSeoulDay(member.startDate) > startsAt
      ) {
        unavailableReason = '이용 시작일부터 도전에 참여할 수 있습니다.';
      } else if (existing?.status === StudyChallengeStatus.CANCELLED) {
        unavailableReason = '취소된 도전 기간에는 다시 참여할 수 없습니다.';
      } else if (overlapping) {
        unavailableReason = '이미 진행 예정이거나 진행 중인 도전이 있습니다.';
      }

      if (!unavailableReason) {
        const eligibleAccess = await this.findEligibleAccess(
          tx,
          userId,
          startsAt,
          existing,
        );
        if (!eligibleAccess) {
          unavailableReason =
            '유료 이용권 또는 도전 보상 이용권이 있어야 참여할 수 있습니다.';
        }
      }

      return {
        joinRules: this.rulesResponse(),
        acceptedRules:
          currentChallenge?.confirmedAt && currentChallenge.rulesVersion
            ? this.rulesResponse(currentChallenge)
            : null,
        nextChallenge: {
          startsAt,
          endsAtExclusive,
        },
        isParticipating: Boolean(currentChallenge?.confirmedAt),
        canJoin: unavailableReason === null,
        unavailableReason,
        currentChallenge: currentChallenge
          ? this.challengeResponse(
              currentChallenge,
              currentWeek && currentWeekProgress
                ? {
                    weekId: currentWeek.id,
                    studySeconds: currentWeekProgress.studySeconds,
                  }
                : undefined,
            )
          : null,
        latestResult: latestResult
          ? this.challengeResponse(latestResult)
          : null,
      };
    });
  }

  public async joinChallenge(userId: string, input: JoinStudyChallengeInput) {
    if (input.acceptedRules !== true) {
      throw new BadRequestException(
        '현재 공부 도전 규칙을 확인하고 동의해 주세요.',
      );
    }

    const referenceAt = new Date();
    const { startsAt, endsAtExclusive } = this.nextChallengeWindow(referenceAt);
    const [existing, overlapping] = await Promise.all([
      this.prisma.studyChallenge.findUnique({
        where: { userId_startsAt: { userId, startsAt } },
        include: { weeks: { orderBy: { weekNumber: 'asc' } } },
      }),
      this.prisma.studyChallenge.findFirst({
        where: {
          userId,
          status: { not: StudyChallengeStatus.CANCELLED },
          startsAt: { lt: endsAtExclusive },
          endsAtExclusive: { gt: startsAt },
        },
        orderBy: { startsAt: 'asc' },
        include: { weeks: { orderBy: { weekNumber: 'asc' } } },
      }),
    ]);
    const participation = existing ?? overlapping;
    if (participation?.confirmedAt) {
      return {
        acceptedRules: this.rulesResponse(participation),
        challenge: this.challengeResponse(participation),
      };
    }
    if (participation) {
      throw new ConflictException(
        '확인 기록이 없는 기존 공부 도전입니다. 관리자에게 문의해 주세요.',
      );
    }

    if (input.rulesVersion !== STUDY_CHALLENGE_RULES_VERSION) {
      throw new BadRequestException(
        '공부 도전 규칙이 변경되었습니다. 다시 확인해 주세요.',
      );
    }

    const challenge = await this.ensureFourWeekChallenge(
      userId,
      referenceAt,
      STUDY_CHALLENGE_RULES_VERSION,
    );

    return {
      acceptedRules: this.rulesResponse(challenge),
      challenge: this.challengeResponse(challenge),
    };
  }

  private async ensureFourWeekChallenge(
    userId: string,
    referenceAt: Date,
    rulesVersion: string,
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
    if (rulesVersion !== STUDY_CHALLENGE_RULES_VERSION) {
      throw new BadRequestException(
        '현재 공부 도전 규칙을 확인하고 다시 참여해 주세요.',
      );
    }

    const { startsAt, endsAtExclusive } = this.nextChallengeWindow(referenceAt);
    const weeks = Array.from(
      { length: STUDY_CHALLENGE_WEEK_COUNT },
      (_, index) => {
        const weekStartsAt = this.addDays(startsAt, index * DAYS_PER_WEEK);
        return {
          weekNumber: index + 1,
          startsAt: weekStartsAt,
          endsAtExclusive: this.addDays(weekStartsAt, DAYS_PER_WEEK),
        };
      },
    );

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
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
        if (member.memberStatus !== MemberStatus.ACTIVE) {
          throw new BadRequestException(
            '차단된 회원은 도전에 참여할 수 없습니다.',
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
          await this.ensureChallengeCoverage(
            tx,
            userId,
            existing.id,
            member.membershipEnd ? startOfSeoulDay(member.membershipEnd) : null,
            eligibleAccess.periodEnd,
            endsAtExclusive,
          );

          return existing;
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
            rulesVersion,
            confirmedAt: referenceAt,
            startsAt,
            endsAtExclusive,
            requiredWeeks: STUDY_CHALLENGE_WEEK_COUNT,
            weeklyTargetSeconds: STUDY_CHALLENGE_WEEKLY_TARGET_SECONDS,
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
        return this.toEligibleAccess(
          'PAYMENT',
          payment.id,
          payment.periodStart,
          payment.periodEnd,
          startsAt,
        );
      }
      return null;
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
        return this.toEligibleAccess(
          'REWARD',
          grant.id,
          grant.periodStart,
          grant.periodEnd,
          startsAt,
        );
      }
      return null;
    }

    if (existing) {
      throw new ConflictException('공부 도전의 이용권 출처 정보가 없습니다.');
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
      challenge.requiredWeeks === STUDY_CHALLENGE_WEEK_COUNT &&
      challenge.weeklyTargetSeconds === STUDY_CHALLENGE_WEEKLY_TARGET_SECONDS &&
      challenge.endsAtExclusive.getTime() === expectedEnd.getTime() &&
      challenge.weeks.length === STUDY_CHALLENGE_WEEK_COUNT &&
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

  private nextChallengeWindow(referenceAt: Date): {
    startsAt: Date;
    endsAtExclusive: Date;
  } {
    const startsAt = firstSeoulMondayOnOrAfter(addSeoulDays(referenceAt, 1));
    return {
      startsAt,
      endsAtExclusive: this.addDays(
        startsAt,
        STUDY_CHALLENGE_WEEK_COUNT * DAYS_PER_WEEK,
      ),
    };
  }

  private rulesResponse(challenge?: StudyChallengeWithWeeks) {
    return {
      version:
        challenge?.confirmedAt && challenge.rulesVersion
          ? challenge.rulesVersion
          : STUDY_CHALLENGE_RULES_VERSION,
      requiredWeeks: challenge?.requiredWeeks ?? STUDY_CHALLENGE_WEEK_COUNT,
      weeklyTargetSeconds:
        challenge?.weeklyTargetSeconds ?? STUDY_CHALLENGE_WEEKLY_TARGET_SECONDS,
      startsOn: 'NEXT_MONDAY',
    };
  }

  private challengeResponse(
    challenge: StudyChallengeWithWeeks,
    liveProgress?: { weekId: string; studySeconds: number },
  ) {
    return {
      id: challenge.id,
      rulesVersion: challenge.confirmedAt ? challenge.rulesVersion : null,
      status: challenge.status,
      confirmedAt: challenge.confirmedAt,
      startsAt: challenge.startsAt,
      endsAtExclusive: challenge.endsAtExclusive,
      requiredWeeks: challenge.requiredWeeks,
      weeklyTargetSeconds: challenge.weeklyTargetSeconds,
      finalizedAt: challenge.finalizedAt,
      weeks: challenge.weeks.map((week) => ({
        weekNumber: week.weekNumber,
        startsAt: week.startsAt,
        endsAtExclusive: week.endsAtExclusive,
        status: week.status,
        studySeconds:
          week.status === StudyChallengeWeekStatus.PENDING
            ? liveProgress?.weekId === week.id
              ? liveProgress.studySeconds
              : null
            : week.studySeconds,
        finalizedAt: week.finalizedAt,
      })),
    };
  }
}
