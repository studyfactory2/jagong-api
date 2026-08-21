import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { StudyTimeModule } from '../study-time/study-time.module';
import { StudyChallengeAdminController } from './study-challenge-admin.controller';
import { StudyChallengeController } from './study-challenge.controller';
import { StudyChallengeService } from './study-challenge.service';
import { StudyChallengeAdminQueryService } from './services/study-challenge-admin-query.service';
import { StudyChallengeReconciliationService } from './services/study-challenge-reconciliation.service';

@Module({
  imports: [AuthModule, StudyTimeModule],
  controllers: [StudyChallengeController, StudyChallengeAdminController],
  providers: [
    StudyChallengeService,
    StudyChallengeAdminQueryService,
    StudyChallengeReconciliationService,
  ],
  exports: [StudyChallengeService],
})
export class StudyChallengeModule {}
