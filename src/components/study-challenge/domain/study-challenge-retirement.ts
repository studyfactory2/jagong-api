import { GoneException } from '@nestjs/common';

// Product retirement, not an environment toggle. Existing enrollments and
// benefits must stay as recorded; reactivation needs a separately reviewed flow.
export const STUDY_CHALLENGE_RETIRED = true;
export const STUDY_CHALLENGE_RETIREMENT_CODE = 'STUDY_CHALLENGE_RETIRED';
export const STUDY_CHALLENGE_RETIREMENT_MESSAGE =
  '주 60시간 도전 기능이 종료되었습니다. 기존 이용기간과 도전 기록은 유지됩니다.';

export function assertStudyChallengeWritable(): void {
  if (STUDY_CHALLENGE_RETIRED) {
    throw new GoneException({
      statusCode: 410,
      code: STUDY_CHALLENGE_RETIREMENT_CODE,
      message: STUDY_CHALLENGE_RETIREMENT_MESSAGE,
    });
  }
}

export function studyChallengeRetirementResponse() {
  return {
    retired: STUDY_CHALLENGE_RETIRED,
    readOnly: true,
    automationEnabled: false,
    retirementCode: STUDY_CHALLENGE_RETIREMENT_CODE,
    retirementMessage: STUDY_CHALLENGE_RETIREMENT_MESSAGE,
  };
}
