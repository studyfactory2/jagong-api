import { Injectable, NotFoundException } from '@nestjs/common';
import {
  Prisma,
  StudyChallengeStatus,
  StudyChallengeWeekStatus,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { paginated, pagination } from '../../../libs/dto/common/pagination';
import { GetAdminStudyChallengesInput } from '../../../libs/dto/study-challenge/study-challenge.input';
import { StudyDurationAggregationService } from '../../study-time/services/study-duration-aggregation.service';

const adminChallengeSelect = {
  id: true,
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
  user: {
    select: {
      id: true,
      name: true,
      phone: true,
      examType: true,
      branch: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  },
  weeks: {
    orderBy: { weekNumber: 'asc' as const },
    select: {
      id: true,
      weekNumber: true,
      startsAt: true,
      endsAtExclusive: true,
      studySeconds: true,
      status: true,
      finalizedAt: true,
    },
  },
} satisfies Prisma.StudyChallengeSelect;

type AdminChallenge = Prisma.StudyChallengeGetPayload<{
  select: typeof adminChallengeSelect;
}>;

const adminChallengeDetailSelect = {
  ...adminChallengeSelect,
  lifecycleEvents: {
    orderBy: [{ occurredAt: 'asc' as const }, { id: 'asc' as const }],
    select: {
      id: true,
      eventType: true,
      source: true,
      actorRole: true,
      occurredAt: true,
      requestId: true,
      consentedAt: true,
      consentMethod: true,
      consentRulesVersion: true,
      consentStartsAt: true,
      consentEndsAtExclusive: true,
      consentEvidence: true,
      terminationKind: true,
      reasonCode: true,
      reasonNote: true,
      relatedPaymentId: true,
      actor: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  },
} satisfies Prisma.StudyChallengeSelect;

@Injectable()
export class StudyChallengeAdminQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly studyDuration: StudyDurationAggregationService,
  ) {}

  public async getChallenges(input: GetAdminStudyChallengesInput) {
    const generatedAt = new Date();
    const { page, limit, skip } = pagination(input);
    const direction = input.direction ?? 'desc';
    const where = this.challengeWhere(input);
    const [challenges, total] = await Promise.all([
      this.prisma.studyChallenge.findMany({
        where,
        select: adminChallengeSelect,
        orderBy: [
          { startsAt: direction },
          { confirmedAt: direction },
          { id: direction },
        ],
        skip,
        take: limit,
      }),
      this.prisma.studyChallenge.count({ where }),
    ]);

    return {
      ...paginated(
        challenges.map((challenge) =>
          this.challengeSummary(challenge, generatedAt),
        ),
        total,
        page,
        limit,
      ),
      generatedAt,
    };
  }

  public async getChallenge(challengeId: string) {
    const normalizedChallengeId = challengeId.trim();
    if (!normalizedChallengeId) {
      throw new NotFoundException('공부 도전을 찾을 수 없습니다.');
    }

    const generatedAt = new Date();
    const challenge = await this.prisma.studyChallenge.findFirst({
      where: {
        id: normalizedChallengeId,
        confirmedAt: { not: null },
      },
      select: adminChallengeDetailSelect,
    });
    if (!challenge) {
      throw new NotFoundException('공부 도전을 찾을 수 없습니다.');
    }

    const currentWeek = this.currentWeek(challenge, generatedAt);
    const currentWeekProgress = currentWeek
      ? await this.studyDuration.aggregateUser(
          challenge.user.id,
          {
            startsAt: currentWeek.startsAt,
            endsAtExclusive: currentWeek.endsAtExclusive,
          },
          generatedAt,
        )
      : null;

    return {
      ...this.challengeSummary(challenge, generatedAt),
      weeks: challenge.weeks.map((week) => ({
        id: week.id,
        weekNumber: week.weekNumber,
        startsAt: week.startsAt,
        endsAtExclusive: week.endsAtExclusive,
        status: week.status,
        studySeconds:
          week.status === StudyChallengeWeekStatus.PENDING ||
          week.status === StudyChallengeWeekStatus.SKIPPED
            ? null
            : week.studySeconds,
        finalizedAt: week.finalizedAt,
      })),
      currentWeekProgress:
        currentWeek && currentWeekProgress
          ? {
              weekNumber: currentWeek.weekNumber,
              studySeconds: currentWeekProgress.studySeconds,
              countedThroughAt: generatedAt,
            }
          : null,
      lifecycleEvents: challenge.lifecycleEvents.map((event) => ({
        id: event.id,
        eventType: event.eventType,
        source: event.source,
        actor: event.actor,
        actorRole: event.actorRole,
        occurredAt: event.occurredAt,
        requestId: event.requestId,
        consent: event.consentedAt
          ? {
              consentedAt: event.consentedAt,
              method: event.consentMethod,
              rulesVersion: event.consentRulesVersion,
              startsAt: event.consentStartsAt,
              endsAtExclusive: event.consentEndsAtExclusive,
              evidence: event.consentEvidence,
            }
          : null,
        termination: event.terminationKind
          ? {
              kind: event.terminationKind,
              reasonCode: event.reasonCode,
              reasonNote: event.reasonNote,
              relatedPaymentId: event.relatedPaymentId,
            }
          : null,
      })),
      generatedAt,
    };
  }

  private challengeWhere(
    input: GetAdminStudyChallengesInput,
  ): Prisma.StudyChallengeWhereInput {
    const text = input.text?.trim();
    return {
      confirmedAt: { not: null },
      ...(input.status ? { status: input.status } : {}),
      user: {
        ...(input.branchId ? { branchId: input.branchId } : {}),
        ...(text
          ? {
              OR: [
                { name: { contains: text, mode: 'insensitive' } },
                { phone: { contains: text, mode: 'insensitive' } },
                { examType: { contains: text, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
    };
  }

  private challengeSummary(challenge: AdminChallenge, generatedAt: Date) {
    const passed = challenge.weeks.filter(
      (week) => week.status === StudyChallengeWeekStatus.PASSED,
    );
    const failed = challenge.weeks.filter(
      (week) => week.status === StudyChallengeWeekStatus.FAILED,
    );
    const pending = challenge.weeks.filter(
      (week) => week.status === StudyChallengeWeekStatus.PENDING,
    );
    const skipped = challenge.weeks.filter(
      (week) => week.status === StudyChallengeWeekStatus.SKIPPED,
    );

    return {
      id: challenge.id,
      status: challenge.status,
      rulesVersion: challenge.rulesVersion,
      confirmedAt: challenge.confirmedAt,
      startsAt: challenge.startsAt,
      endsAtExclusive: challenge.endsAtExclusive,
      finalizedAt: challenge.finalizedAt,
      requiredWeeks: challenge.requiredWeeks,
      weeklyTargetSeconds: challenge.weeklyTargetSeconds,
      eligibilityKind: this.eligibilityKind(challenge),
      member: {
        id: challenge.user.id,
        name: challenge.user.name,
        phone: challenge.user.phone,
        examType: challenge.user.examType?.trim() || null,
        branch: challenge.user.branch,
      },
      weekSummary: {
        total: challenge.weeks.length,
        passed: passed.length,
        failed: failed.length,
        pending: pending.length,
        skipped: skipped.length,
        finalizedStudySeconds: [...passed, ...failed].reduce(
          (total, week) => total + week.studySeconds,
          0,
        ),
      },
      currentWeekNumber:
        this.currentWeek(challenge, generatedAt)?.weekNumber ?? null,
    };
  }

  private eligibilityKind(
    challenge: Pick<
      AdminChallenge,
      'eligibilityPaymentId' | 'eligibilityGrantId'
    >,
  ): 'PAYMENT' | 'REWARD' | 'INVALID' {
    const hasPayment = Boolean(challenge.eligibilityPaymentId);
    const hasReward = Boolean(challenge.eligibilityGrantId);
    if (hasPayment === hasReward) return 'INVALID';
    return hasPayment ? 'PAYMENT' : 'REWARD';
  }

  private currentWeek(challenge: AdminChallenge, generatedAt: Date) {
    if (
      challenge.status !== StudyChallengeStatus.SCHEDULED &&
      challenge.status !== StudyChallengeStatus.ACTIVE
    ) {
      return null;
    }

    return (
      challenge.weeks.find(
        (week) =>
          week.status === StudyChallengeWeekStatus.PENDING &&
          week.startsAt <= generatedAt &&
          generatedAt < week.endsAtExclusive,
      ) ?? null
    );
  }
}
