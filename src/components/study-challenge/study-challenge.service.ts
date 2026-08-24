import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  MemberStatus,
  MembershipGrantType,
  PaymentStatus,
  Prisma,
  Role,
  StudyChallengeConsentMethod,
  StudyChallengeLifecycleEventType,
  StudyChallengeLifecycleSource,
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
              confirmedAt: { not: null },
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
              confirmedAt: { not: null },
              status: {
                in: [
                  StudyChallengeStatus.PASSED,
                  StudyChallengeStatus.FAILED,
                  StudyChallengeStatus.CANCELLED,
                  StudyChallengeStatus.WITHDRAWN,
                ],
              },
            },
            orderBy: { startsAt: 'desc' },
            include: { weeks: { orderBy: { weekNumber: 'asc' } } },
          }),
          tx.studyChallenge.findFirst({
            where: {
              userId,
              confirmedAt: { not: null },
              startsAt: { lt: endsAtExclusive },
              endsAtExclusive: { gt: startsAt },
            },
            select: { id: true, status: true },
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
      } else if (existing && !existing.confirmedAt) {
        unavailableReason =
          '기존 공부 도전 확인 정보가 올바르지 않습니다. 관리자에게 문의해 주세요.';
      } else if (existing?.status === StudyChallengeStatus.CANCELLED) {
        unavailableReason =
          '취소된 도전의 기존 4주 기간이 끝난 후 다음 도전에 참여할 수 있습니다.';
      } else if (overlapping) {
        unavailableReason =
          overlapping.status === StudyChallengeStatus.SCHEDULED ||
          overlapping.status === StudyChallengeStatus.ACTIVE
            ? '이미 진행 예정이거나 진행 중인 도전이 있습니다.'
            : '이전 도전의 기존 4주 기간이 끝난 후 다음 도전에 참여할 수 있습니다.';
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
            '이번 도전에 사용할 수 있는 유료 이용권 참여 기회 또는 미사용 도전 보상 이용권이 없습니다.';
        }
      }

      return {
        joinContractVersion: 2,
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

    const requestedWindow = this.parseRequestedWindow(input);

    const challenge = await this.ensureFourWeekChallenge(
      userId,
      requestedWindow,
      input.rulesVersion,
    );

    return {
      acceptedRules: this.rulesResponse(challenge),
      challenge: this.challengeResponse(challenge),
    };
  }

  private async ensureFourWeekChallenge(
    userId: string,
    requestedWindow: { startsAt: Date; endsAtExclusive: Date } | null,
    rulesVersion: string,
  ): Promise<StudyChallengeWithWeeks> {
    if (!userId.trim()) {
      throw new BadRequestException('회원 정보가 필요합니다.');
    }
    const enrollmentRequestId = randomUUID();

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        let referenceAt: Date;
        let currentWindow: { startsAt: Date; endsAtExclusive: Date };

        if (requestedWindow) {
          const existing = await tx.studyChallenge.findUnique({
            where: {
              userId_startsAt: {
                userId,
                startsAt: requestedWindow.startsAt,
              },
            },
            include: { weeks: { orderBy: { weekNumber: 'asc' } } },
          });
          if (existing) {
            this.assertIdempotentChallenge(
              existing,
              requestedWindow,
              rulesVersion,
            );
            return existing;
          }

          referenceAt = new Date();
          currentWindow = this.nextChallengeWindow(referenceAt);
          this.assertCurrentRequestedWindow(requestedWindow, currentWindow);
        } else {
          referenceAt = new Date();
          currentWindow = this.nextChallengeWindow(referenceAt);
          const existing = await tx.studyChallenge.findUnique({
            where: {
              userId_startsAt: {
                userId,
                startsAt: currentWindow.startsAt,
              },
            },
            include: { weeks: { orderBy: { weekNumber: 'asc' } } },
          });
          if (existing) {
            this.assertIdempotentChallenge(
              existing,
              currentWindow,
              rulesVersion,
            );
            return existing;
          }
        }

        if (rulesVersion !== STUDY_CHALLENGE_RULES_VERSION) {
          throw new BadRequestException(
            '공부 도전 규칙이 변경되었습니다. 다시 확인해 주세요.',
          );
        }

        const { startsAt, endsAtExclusive } = currentWindow;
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

        const eligibleAccess = await this.findEligibleAccess(
          tx,
          userId,
          startsAt,
          null,
        );
        if (!eligibleAccess) {
          throw new BadRequestException(
            '이번 도전에 사용할 수 있는 유료 이용권 참여 기회 또는 미사용 도전 보상 이용권이 없습니다.',
          );
        }

        const overlapping = await tx.studyChallenge.findFirst({
          where: {
            userId,
            confirmedAt: { not: null },
            startsAt: { lt: endsAtExclusive },
            endsAtExclusive: { gt: startsAt },
          },
          select: { id: true, status: true },
        });
        if (overlapping) {
          throw new ConflictException(
            overlapping.status === StudyChallengeStatus.SCHEDULED ||
              overlapping.status === StudyChallengeStatus.ACTIVE
              ? '이미 진행 예정이거나 진행 중인 4주 도전이 있습니다.'
              : '이전 도전의 기존 4주 기간이 끝난 후 다음 도전에 참여할 수 있습니다.',
          );
        }

        const confirmedAt = new Date();
        const confirmedWindow = this.nextChallengeWindow(confirmedAt);
        this.assertCurrentRequestedWindow(currentWindow, confirmedWindow);

        const challenge = await tx.studyChallenge.create({
          data: {
            userId,
            ...this.eligibilityData(eligibleAccess),
            rulesVersion,
            confirmedAt,
            startsAt,
            endsAtExclusive,
            requiredWeeks: STUDY_CHALLENGE_WEEK_COUNT,
            weeklyTargetSeconds: STUDY_CHALLENGE_WEEKLY_TARGET_SECONDS,
            weeks: { create: weeks },
            lifecycleEvents: {
              create: {
                eventType:
                  StudyChallengeLifecycleEventType.ENROLLMENT_CONFIRMED,
                source: StudyChallengeLifecycleSource.MEMBER_SELF,
                actorUserId: userId,
                actorRole: Role.MEMBER,
                occurredAt: confirmedAt,
                requestId: enrollmentRequestId,
                consentedAt: confirmedAt,
                consentMethod: StudyChallengeConsentMethod.IN_APP,
                consentRulesVersion: rulesVersion,
                consentStartsAt: startsAt,
                consentEndsAtExclusive: endsAtExclusive,
              },
            },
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
                where: { confirmedAt: { not: null } },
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

  private parseRequestedWindow(
    input: Pick<JoinStudyChallengeInput, 'startsAt' | 'endsAtExclusive'>,
  ): { startsAt: Date; endsAtExclusive: Date } | null {
    const startsAtValue = input.startsAt;
    const endsAtExclusiveValue = input.endsAtExclusive;
    const hasStartsAt = startsAtValue !== undefined;
    const hasEndsAtExclusive = endsAtExclusiveValue !== undefined;
    if (hasStartsAt !== hasEndsAtExclusive) {
      throw new BadRequestException(
        '공부 도전 시작과 종료 기간을 함께 전송해 주세요.',
      );
    }
    if (startsAtValue === undefined || endsAtExclusiveValue === undefined) {
      return null;
    }

    const startsAt = new Date(startsAtValue);
    const endsAtExclusive = new Date(endsAtExclusiveValue);
    if (
      !Number.isFinite(startsAt.getTime()) ||
      !Number.isFinite(endsAtExclusive.getTime()) ||
      startsAt >= endsAtExclusive
    ) {
      throw new BadRequestException('공부 도전 기간이 올바르지 않습니다.');
    }
    return { startsAt, endsAtExclusive };
  }

  private assertCurrentRequestedWindow(
    requestedWindow: { startsAt: Date; endsAtExclusive: Date },
    currentWindow: { startsAt: Date; endsAtExclusive: Date },
  ): void {
    const matchesCurrentWindow =
      requestedWindow.startsAt.getTime() === currentWindow.startsAt.getTime() &&
      requestedWindow.endsAtExclusive.getTime() ===
        currentWindow.endsAtExclusive.getTime();

    if (!matchesCurrentWindow) {
      throw new ConflictException(
        '공부 도전 시작 기간이 변경되었습니다. 최신 화면에서 다시 확인해 주세요.',
      );
    }
  }

  private assertIdempotentChallenge(
    challenge: StudyChallengeWithWeeks,
    requestedWindow: { startsAt: Date; endsAtExclusive: Date },
    requestedRulesVersion: string,
  ): void {
    const isOpen =
      challenge.status === StudyChallengeStatus.SCHEDULED ||
      challenge.status === StudyChallengeStatus.ACTIVE;
    const hasOneEligibilitySource =
      Boolean(challenge.eligibilityPaymentId) !==
      Boolean(challenge.eligibilityGrantId);
    let nextWeekStartsAt = challenge.startsAt;
    const hasCompleteWeeks =
      challenge.requiredWeeks > 0 &&
      challenge.weeklyTargetSeconds > 0 &&
      challenge.weeks.length === challenge.requiredWeeks &&
      challenge.weeks.every((week, index) => {
        const expectedWeekEnd = this.addDays(nextWeekStartsAt, DAYS_PER_WEEK);
        const complete =
          week.weekNumber === index + 1 &&
          week.startsAt.getTime() === nextWeekStartsAt.getTime() &&
          week.endsAtExclusive.getTime() === expectedWeekEnd.getTime();
        nextWeekStartsAt = expectedWeekEnd;
        return complete;
      }) &&
      nextWeekStartsAt.getTime() === challenge.endsAtExclusive.getTime();
    const isValid =
      isOpen &&
      challenge.confirmedAt !== null &&
      challenge.finalizedAt === null &&
      challenge.rulesVersion === requestedRulesVersion &&
      Boolean(challenge.rulesVersion?.trim()) &&
      challenge.startsAt.getTime() === requestedWindow.startsAt.getTime() &&
      challenge.endsAtExclusive.getTime() ===
        requestedWindow.endsAtExclusive.getTime() &&
      hasOneEligibilitySource &&
      hasCompleteWeeks;

    if (!isValid) {
      throw new ConflictException(
        '기존 공부 도전의 확인 또는 주차 정보가 올바르지 않습니다.',
      );
    }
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
          week.status === StudyChallengeWeekStatus.SKIPPED
            ? null
            : week.status === StudyChallengeWeekStatus.PENDING
              ? liveProgress?.weekId === week.id
                ? liveProgress.studySeconds
                : null
              : week.studySeconds,
        finalizedAt: week.finalizedAt,
      })),
    };
  }
}
