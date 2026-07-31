import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { StudyTimeModule } from '../study-time/study-time.module';
import { StudyChallengeController } from './study-challenge.controller';
import { StudyChallengeService } from './study-challenge.service';
import { StudyChallengeReconciliationService } from './services/study-challenge-reconciliation.service';

@Module({
  imports: [AuthModule, StudyTimeModule],
  controllers: [StudyChallengeController],
  providers: [StudyChallengeService, StudyChallengeReconciliationService],
  exports: [StudyChallengeService],
})
export class StudyChallengeModule {}
