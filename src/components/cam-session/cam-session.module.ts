import { Module } from '@nestjs/common';
import { CamSessionController } from './cam-session.controller';
import { CamSessionService } from './cam-session.service';
import { AuthModule } from '../auth/auth.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { StudyTimeModule } from '../study-time/study-time.module';
import { LiveKitReconciliationService } from './services/livekit-reconciliation.service';
import { CamAlertService } from './services/cam-alert.service';
import { CamQueryService } from './services/cam-query.service';
import { LiveKitCameraBindingService } from './services/livekit-camera-binding.service';
import { LiveKitCameraPresenceService } from './services/livekit-camera-presence.service';
import { LiveKitTokenService } from './services/livekit-token.service';
import { LiveKitWebhookService } from './services/livekit-webhook.service';
import { StudyStatisticsModule } from '../study-statistics/study-statistics.module';

@Module({
  imports: [AuthModule, RealtimeModule, StudyTimeModule, StudyStatisticsModule],
  controllers: [CamSessionController],
  providers: [
    CamSessionService,
    CamAlertService,
    CamQueryService,
    LiveKitCameraPresenceService,
    LiveKitCameraBindingService,
    LiveKitReconciliationService,
    LiveKitTokenService,
    LiveKitWebhookService,
  ],
})
export class CamSessionModule {}
