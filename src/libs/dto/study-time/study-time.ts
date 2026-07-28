import { StudyIntervalState, StudyTransitionSource } from '@prisma/client';

export class StudyTimeStatusDto {
  active: boolean;
  sessionId?: string | null;
  state?: StudyIntervalState | null;
  source?: StudyTransitionSource | null;
  sessionStartedAt?: Date | null;
  stateStartedAt?: Date | null;
}
