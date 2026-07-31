import { Module } from '@nestjs/common';
import { CamSessionController } from './cam-session.controller';
import { CamSessionService } from './cam-session.service';
import { AuthModule } from '../auth/auth.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { StudyTimeModule } from '../study-time/study-time.module';
import { LiveKitReconciliationService } from './livekit-reconciliation.service';

@Module({
  imports: [AuthModule, RealtimeModule, StudyTimeModule],
  controllers: [CamSessionController],
  providers: [CamSessionService, LiveKitReconciliationService],
})
export class CamSessionModule {}
