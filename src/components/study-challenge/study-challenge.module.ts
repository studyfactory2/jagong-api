import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CamSessionModule } from '../cam-session/cam-session.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { StudyTimeModule } from '../study-time/study-time.module';
import { StudyChallengeAdminController } from './study-challenge-admin.controller';
import { StudyChallengeController } from './study-challenge.controller';
import { StudyChallengeService } from './study-challenge.service';
import { StudyChallengeAdminQueryService } from './services/study-challenge-admin-query.service';
import { StudyChallengeEligibilityService } from './services/study-challenge-eligibility.service';
import { StudyChallengeEnrollmentService } from './services/study-challenge-enrollment.service';
import { StudyChallengeMemberQueryService } from './services/study-challenge-member-query.service';
import { StudyChallengeReconciliationService } from './services/study-challenge-reconciliation.service';
import { StudyChallengeTerminationService } from './services/study-challenge-termination.service';

@Module({
  imports: [AuthModule, CamSessionModule, RealtimeModule, StudyTimeModule],
  controllers: [StudyChallengeController, StudyChallengeAdminController],
  providers: [
    StudyChallengeService,
    StudyChallengeAdminQueryService,
    StudyChallengeEligibilityService,
    StudyChallengeEnrollmentService,
    StudyChallengeMemberQueryService,
    StudyChallengeReconciliationService,
    StudyChallengeTerminationService,
  ],
  exports: [StudyChallengeService, StudyChallengeTerminationService],
})
export class StudyChallengeModule {}
