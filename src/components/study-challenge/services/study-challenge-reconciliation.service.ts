import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  MembershipGrantType,
  Prisma,
  StudyChallengeStatus,
  StudyChallengeWeekStatus,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { addSeoulMonths, startOfSeoulDay } from '../../../libs/seoul-time';
import {
  STUDY_CHALLENGE_RULES_VERSION_V1,
  STUDY_CHALLENGE_RULES_VERSION_V2,
  STUDY_CHALLENGE_WEEK_SETTLEMENT_DELAY_MS,
} from '../../../libs/study-challenge-rules';
import { CamSessionService } from '../../cam-session/cam-session.service';
import {
  extendMembershipEnd,
  rebuildMembershipWindow,
} from '../../membership/domain/membership-window';
import { EventsGateway } from '../../realtime/events.gateway';
import { StudyDurationAggregationService } from '../../study-time/services/study-duration-aggregation.service';
import { STUDY_CHALLENGE_RETIRED } from '../domain/study-challenge-retirement';

const DAYS_PER_WEEK = 7;
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const MILLISECONDS_PER_WEEK = DAYS_PER_WEEK * MILLISECONDS_PER_DAY;
const CHALLENGE_REWARD_MEMO = '4주 공부 도전 성공 보상';

type ChallengeWithWeeks = Prisma.StudyChallengeGetPayload<{
  include: { weeks: true };
}>;

type ChallengeRulesPolicy = 'V1_ALL_WEEKS' | 'V2_FIRST_FAILURE_ENDS';

type ReconciliationEffect = {
  userId: string;
  membershipChanged: boolean;
};

@Injectable()
export class StudyChallengeReconciliationService {
  private readonly logger = new Logger(
    StudyChallengeReconciliationService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly studyDuration: StudyDurationAggregationService,
    private readonly eventsGateway: EventsGateway,
    private readonly camSessions: CamSessionService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, {
    name: 'study-challenge-reconciliation',
    waitForCompletion: true,
    disabled: STUDY_CHALLENGE_RETIRED,
  })
  public async reconcileDueChallenges(): Promise<void> {
    // Also protect direct calls: no activation, settlement, reward, or revocation.
    if (STUDY_CHALLENGE_RETIRED) return;
    const referenceAt = new Date();
    const challenges = await this.prisma.studyChallenge.findMany({
      where: this.dueChallengeWhere(referenceAt),
      select: { id: true },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    });

    for (const challenge of challenges) {
      try {
        await this.reconcileChallenge(challenge.id, referenceAt);
      } catch (error) {
        const trace = error instanceof Error ? error.stack : undefined;
        this.logger.error(
          `공부 도전 ${challenge.id} 자동 정산에 실패했습니다.`,
          trace,
        );
      }
    }
  }

  public async reconcileForUser(
    userId: string,
    referenceAt: Date = new Date(),
  ): Promise<void> {
    if (STUDY_CHALLENGE_RETIRED) return;
    const challenges = await this.prisma.studyChallenge.findMany({
      where: {
        ...this.dueChallengeWhere(referenceAt),
        userId,
      },
      select: { id: true },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    });

    for (const challenge of challenges) {
      await this.reconcileChallenge(challenge.id, referenceAt);
    }
  }

  private dueChallengeWhere(
    referenceAt: Date,
  ): Prisma.StudyChallengeWhereInput {
    return {
      confirmedAt: { not: null },
      OR: [
        {
          status: StudyChallengeStatus.SCHEDULED,
          startsAt: { lte: referenceAt },
        },
        {
          status: StudyChallengeStatus.ACTIVE,
          weeks: {
            some: {
              status: StudyChallengeWeekStatus.PENDING,
              endsAtExclusive: { lte: referenceAt },
            },
          },
        },
        {
          status: StudyChallengeStatus.ACTIVE,
          endsAtExclusive: { lte: referenceAt },
        },
      ],
    };
  }

  private async reconcileChallenge(
    challengeId: string,
    referenceAt: Date,
  ): Promise<void> {
    if (STUDY_CHALLENGE_RETIRED) return;
    const effect = await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const challenge = await tx.studyChallenge.findUnique({
          where: { id: challengeId },
          include: { weeks: { orderBy: { weekNumber: 'asc' } } },
        });
        if (!challenge || this.isTerminal(challenge.status)) return null;
        if (!challenge.confirmedAt) return null;
        if (referenceAt < challenge.startsAt) return null;

        const rulesPolicy = this.rulesPolicy(challenge.rulesVersion);
        this.assertChallengeSnapshot(challenge, rulesPolicy);

        for (const week of challenge.weeks) {
          if (
            week.status !== StudyChallengeWeekStatus.PENDING ||
            !this.isWeekSettled(week.endsAtExclusive, referenceAt, rulesPolicy)
          ) {
            continue;
          }

          const duration = await this.studyDuration.aggregateUserInTransaction(
            tx,
            challenge.userId,
            {
              startsAt: week.startsAt,
              endsAtExclusive: week.endsAtExclusive,
            },
            referenceAt,
          );
          const status =
            duration.studySeconds >= challenge.weeklyTargetSeconds
              ? StudyChallengeWeekStatus.PASSED
              : StudyChallengeWeekStatus.FAILED;
          const updated = await tx.studyChallengeWeek.updateMany({
            where: {
              id: week.id,
              challengeId: challenge.id,
              status: StudyChallengeWeekStatus.PENDING,
            },
            data: {
              studySeconds: duration.studySeconds,
              status,
              finalizedAt: referenceAt,
            },
          });
          if (updated.count !== 1) {
            throw new ConflictException(
              '공부 도전 주차가 동시에 정산되었습니다. 다시 시도해 주세요.',
            );
          }

          week.studySeconds = duration.studySeconds;
          week.status = status;
          week.finalizedAt = referenceAt;

          if (
            rulesPolicy === 'V2_FIRST_FAILURE_ENDS' &&
            status === StudyChallengeWeekStatus.FAILED
          ) {
            return await this.finalizeFirstWeekFailure(
              tx,
              challenge,
              week.weekNumber,
              referenceAt,
            );
          }
        }

        const allWeeksFinalized = challenge.weeks.every(
          (week) => week.status !== StudyChallengeWeekStatus.PENDING,
        );
        if (!allWeeksFinalized) {
          if (challenge.status === StudyChallengeStatus.SCHEDULED) {
            const activated = await tx.studyChallenge.updateMany({
              where: {
                id: challenge.id,
                status: StudyChallengeStatus.SCHEDULED,
              },
              data: {
                status: StudyChallengeStatus.ACTIVE,
                finalizedAt: null,
              },
            });
            if (activated.count !== 1) {
              throw new ConflictException(
                '공부 도전 상태가 동시에 변경되었습니다. 다시 시도해 주세요.',
              );
            }
          }
          return null;
        }

        const passed = challenge.weeks.every(
          (week) => week.status === StudyChallengeWeekStatus.PASSED,
        );
        const finalStatus = passed
          ? StudyChallengeStatus.PASSED
          : StudyChallengeStatus.FAILED;

        if (passed) {
          await this.ensureChallengeReward(tx, challenge, referenceAt);
        }

        const finalized = await tx.studyChallenge.updateMany({
          where: {
            id: challenge.id,
            status: {
              in: [StudyChallengeStatus.SCHEDULED, StudyChallengeStatus.ACTIVE],
            },
          },
          data: {
            status: finalStatus,
            finalizedAt: referenceAt,
          },
        });
        if (finalized.count !== 1) {
          throw new ConflictException(
            '공부 도전 결과가 동시에 변경되었습니다. 다시 시도해 주세요.',
          );
        }

        return null;
      },
      '공부 도전 정산 중 상태가 변경되었습니다. 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );

    if (effect?.membershipChanged) {
      await this.refreshMembershipAccess(effect.userId);
    }
  }

  private async finalizeFirstWeekFailure(
    tx: Prisma.TransactionClient,
    challenge: ChallengeWithWeeks,
    failedWeekNumber: number,
    referenceAt: Date,
  ): Promise<ReconciliationEffect> {
    const laterPendingWeeks = challenge.weeks.filter(
      (week) =>
        week.weekNumber > failedWeekNumber &&
        week.status === StudyChallengeWeekStatus.PENDING,
    );
    const skipped = await tx.studyChallengeWeek.updateMany({
      where: {
        challengeId: challenge.id,
        weekNumber: { gt: failedWeekNumber },
        status: StudyChallengeWeekStatus.PENDING,
      },
      data: {
        studySeconds: 0,
        status: StudyChallengeWeekStatus.SKIPPED,
        finalizedAt: referenceAt,
      },
    });
    if (skipped.count !== laterPendingWeeks.length) {
      throw new ConflictException(
        '공부 도전 남은 주차가 동시에 변경되었습니다. 다시 시도해 주세요.',
      );
    }

    for (const week of laterPendingWeeks) {
      week.studySeconds = 0;
      week.status = StudyChallengeWeekStatus.SKIPPED;
      week.finalizedAt = referenceAt;
    }

    const finalized = await tx.studyChallenge.updateMany({
      where: {
        id: challenge.id,
        status: {
          in: [StudyChallengeStatus.SCHEDULED, StudyChallengeStatus.ACTIVE],
        },
        finalizedAt: null,
      },
      data: {
        status: StudyChallengeStatus.FAILED,
        finalizedAt: referenceAt,
      },
    });
    if (finalized.count !== 1) {
      throw new ConflictException(
        '공부 도전 결과가 동시에 변경되었습니다. 다시 시도해 주세요.',
      );
    }

    const cancelledExtension = await tx.membershipGrant.updateMany({
      where: {
        userId: challenge.userId,
        sourceChallengeId: challenge.id,
        type: MembershipGrantType.CHALLENGE_EXTENSION,
        cancelledAt: null,
      },
      data: { cancelledAt: referenceAt },
    });
    if (cancelledExtension.count > 1) {
      throw new ConflictException(
        '공부 도전 이용기간 연장 정보가 올바르지 않습니다.',
      );
    }

    if (cancelledExtension.count === 1) {
      const membershipWindow = await rebuildMembershipWindow(
        tx,
        challenge.userId,
        referenceAt,
      );
      await tx.user.update({
        where: { id: challenge.userId },
        data: membershipWindow,
      });
    }

    return {
      userId: challenge.userId,
      membershipChanged: cancelledExtension.count === 1,
    };
  }

  private async refreshMembershipAccess(userId: string): Promise<void> {
    const results = await Promise.allSettled([
      this.eventsGateway.refreshUserSockets(userId),
      this.camSessions.revokeMemberAccess(userId),
    ]);
    for (const result of results) {
      if (result.status === 'fulfilled') continue;
      const trace =
        result.reason instanceof Error ? result.reason.stack : undefined;
      this.logger.error(
        `공부 도전 조기 종료 후 회원 접근 상태 갱신에 실패했습니다. userId=${userId}`,
        trace,
      );
    }
  }

  private async ensureChallengeReward(
    tx: Prisma.TransactionClient,
    challenge: ChallengeWithWeeks,
    referenceAt: Date,
  ): Promise<void> {
    const member = await tx.user.findUnique({
      where: { id: challenge.userId },
      select: { membershipEnd: true },
    });
    if (!member) {
      throw new NotFoundException('회원을 찾을 수 없습니다.');
    }

    const today = startOfSeoulDay(referenceAt);
    const membershipEnd = member.membershipEnd
      ? startOfSeoulDay(member.membershipEnd)
      : null;
    const periodStart =
      membershipEnd && membershipEnd > today ? membershipEnd : today;
    const periodEnd = addSeoulMonths(periodStart, 1);
    const days = Math.round(
      (periodEnd.getTime() - periodStart.getTime()) / MILLISECONDS_PER_DAY,
    );

    const reward = await tx.membershipGrant.upsert({
      where: {
        sourceChallengeId_type: {
          sourceChallengeId: challenge.id,
          type: MembershipGrantType.CHALLENGE_REWARD,
        },
      },
      create: {
        userId: challenge.userId,
        type: MembershipGrantType.CHALLENGE_REWARD,
        days,
        periodStart,
        periodEnd,
        adminMemo: CHALLENGE_REWARD_MEMO,
        sourceChallengeId: challenge.id,
      },
      update: {
        cancelledAt: null,
      },
    });

    if (
      reward.userId !== challenge.userId ||
      reward.type !== MembershipGrantType.CHALLENGE_REWARD ||
      reward.sourceChallengeId !== challenge.id ||
      reward.periodStart >= reward.periodEnd
    ) {
      throw new ConflictException(
        '공부 도전 보상 이용권 정보가 올바르지 않습니다.',
      );
    }

    await extendMembershipEnd(tx, challenge.userId, reward.periodEnd);
  }

  private assertChallengeSnapshot(
    challenge: ChallengeWithWeeks,
    rulesPolicy: ChallengeRulesPolicy,
  ): void {
    let nextWeekStartsAt = challenge.startsAt;
    let reachedPendingWeek = false;
    const complete =
      Boolean(challenge.rulesVersion?.trim()) &&
      challenge.requiredWeeks > 0 &&
      challenge.weeklyTargetSeconds > 0 &&
      challenge.startsAt < challenge.endsAtExclusive &&
      challenge.weeks.length === challenge.requiredWeeks &&
      challenge.weeks.every((week, index) => {
        const duration =
          week.endsAtExclusive.getTime() - week.startsAt.getTime();
        const hasValidResult = this.hasValidWeekResult(
          week,
          challenge.weeklyTargetSeconds,
          rulesPolicy,
          reachedPendingWeek,
        );
        if (week.status === StudyChallengeWeekStatus.PENDING) {
          reachedPendingWeek = true;
        }
        const valid =
          week.weekNumber === index + 1 &&
          week.startsAt.getTime() === nextWeekStartsAt.getTime() &&
          duration === MILLISECONDS_PER_WEEK &&
          hasValidResult;
        nextWeekStartsAt = week.endsAtExclusive;
        return valid;
      }) &&
      nextWeekStartsAt.getTime() === challenge.endsAtExclusive.getTime();

    if (!complete) {
      throw new ConflictException('공부 도전 주차 정보가 올바르지 않습니다.');
    }
  }

  private hasValidWeekResult(
    week: ChallengeWithWeeks['weeks'][number],
    weeklyTargetSeconds: number,
    rulesPolicy: ChallengeRulesPolicy,
    reachedPendingWeek: boolean,
  ): boolean {
    if (week.studySeconds < 0) return false;

    if (week.status === StudyChallengeWeekStatus.PENDING) {
      return week.finalizedAt === null;
    }
    if (week.status === StudyChallengeWeekStatus.PASSED) {
      return (
        week.finalizedAt !== null &&
        week.studySeconds >= weeklyTargetSeconds &&
        (rulesPolicy === 'V1_ALL_WEEKS' || !reachedPendingWeek)
      );
    }
    if (week.status === StudyChallengeWeekStatus.FAILED) {
      return (
        rulesPolicy === 'V1_ALL_WEEKS' &&
        week.finalizedAt !== null &&
        week.studySeconds < weeklyTargetSeconds
      );
    }
    return false;
  }

  private rulesPolicy(rulesVersion: string | null): ChallengeRulesPolicy {
    if (rulesVersion === STUDY_CHALLENGE_RULES_VERSION_V1) {
      return 'V1_ALL_WEEKS';
    }
    if (rulesVersion === STUDY_CHALLENGE_RULES_VERSION_V2) {
      return 'V2_FIRST_FAILURE_ENDS';
    }
    throw new ConflictException('공부 도전 규칙 버전이 올바르지 않습니다.');
  }

  private isWeekSettled(
    endsAtExclusive: Date,
    referenceAt: Date,
    rulesPolicy: ChallengeRulesPolicy,
  ): boolean {
    const delay =
      rulesPolicy === 'V2_FIRST_FAILURE_ENDS'
        ? STUDY_CHALLENGE_WEEK_SETTLEMENT_DELAY_MS
        : 0;
    return endsAtExclusive.getTime() + delay <= referenceAt.getTime();
  }

  private isTerminal(status: StudyChallengeStatus): boolean {
    return (
      status === StudyChallengeStatus.PASSED ||
      status === StudyChallengeStatus.FAILED ||
      status === StudyChallengeStatus.CANCELLED ||
      status === StudyChallengeStatus.WITHDRAWN
    );
  }
}
