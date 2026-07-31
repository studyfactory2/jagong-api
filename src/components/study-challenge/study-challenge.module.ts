import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { StudyChallengeController } from './study-challenge.controller';
import { StudyChallengeService } from './study-challenge.service';

@Module({
  imports: [AuthModule],
  controllers: [StudyChallengeController],
  providers: [StudyChallengeService],
  exports: [StudyChallengeService],
})
export class StudyChallengeModule {}
