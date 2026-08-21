export const STUDY_CHALLENGE_RULES_VERSION_V1 = '2026-07-31-v1';
export const STUDY_CHALLENGE_RULES_VERSION_V2 = '2026-08-21-v2';
// Expand release: switch this to v2 only after every reader and the DB enum
// understand SKIPPED, so the activation release can roll back safely.
export const STUDY_CHALLENGE_RULES_VERSION = STUDY_CHALLENGE_RULES_VERSION_V1;
export const STUDY_CHALLENGE_WEEK_COUNT = 4;
export const STUDY_CHALLENGE_WEEKLY_TARGET_HOURS = 60;
export const STUDY_CHALLENGE_WEEKLY_TARGET_SECONDS =
  STUDY_CHALLENGE_WEEKLY_TARGET_HOURS * 60 * 60;
export const STUDY_CHALLENGE_WEEK_SETTLEMENT_DELAY_MS = 2 * 60 * 1000;
