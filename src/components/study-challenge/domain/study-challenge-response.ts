import { Prisma, StudyChallengeWeekStatus } from '@prisma/client';
import {
  STUDY_CHALLENGE_RULES_VERSION,
  STUDY_CHALLENGE_WEEK_COUNT,
  STUDY_CHALLENGE_WEEKLY_TARGET_SECONDS,
} from '../../../libs/study-challenge-rules';

export type StudyChallengeWithWeeks = Prisma.StudyChallengeGetPayload<{
  include: { weeks: true };
}>;

export function studyChallengeRulesResponse(
  challenge?: StudyChallengeWithWeeks,
) {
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

export function studyChallengeResponse(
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
