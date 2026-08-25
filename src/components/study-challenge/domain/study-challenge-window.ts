import {
  addSeoulDays,
  firstSeoulMondayOnOrAfter,
} from '../../../libs/seoul-time';
import { STUDY_CHALLENGE_WEEK_COUNT } from '../../../libs/study-challenge-rules';

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

export const STUDY_CHALLENGE_DAYS_PER_WEEK = 7;

export type StudyChallengeWindow = {
  startsAt: Date;
  endsAtExclusive: Date;
};

export function addStudyChallengeDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * MILLISECONDS_PER_DAY);
}

export function nextStudyChallengeWindow(
  referenceAt: Date,
): StudyChallengeWindow {
  const startsAt = firstSeoulMondayOnOrAfter(addSeoulDays(referenceAt, 1));
  return {
    startsAt,
    endsAtExclusive: addStudyChallengeDays(
      startsAt,
      STUDY_CHALLENGE_WEEK_COUNT * STUDY_CHALLENGE_DAYS_PER_WEEK,
    ),
  };
}
