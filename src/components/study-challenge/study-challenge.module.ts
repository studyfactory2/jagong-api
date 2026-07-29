import { Module } from '@nestjs/common';
import { StudyChallengeService } from './study-challenge.service';

@Module({
  providers: [StudyChallengeService],
  exports: [StudyChallengeService],
})
export class StudyChallengeModule {}
