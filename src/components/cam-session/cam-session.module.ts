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
import { LiveKitStudyResumeService } from './services/livekit-study-resume.service';
import { StudyStatisticsModule } from '../study-statistics/study-statistics.module';
import { MemberAccessRevocationService } from './services/member-access-revocation.service';
import { StudyRoomEntryModule } from '../study-room-entry/study-room-entry.module';
import { VerifiedStudyResumeController } from './verified-study-resume.controller';
import { LiveKitPreviewAccessService } from './services/livekit-preview-access.service';
import { AttendanceModule } from '../attendance/attendance.module';
import { LiveKitWorkroomModeService } from './services/livekit-workroom-mode.service';
import { ClosedMemberCameraService } from './services/closed-member-camera.service';

@Module({
  imports: [
    AuthModule,
    AttendanceModule,
    RealtimeModule,
    StudyTimeModule,
    StudyStatisticsModule,
    StudyRoomEntryModule,
  ],
  controllers: [CamSessionController, VerifiedStudyResumeController],
  providers: [
    CamSessionService,
    CamAlertService,
    CamQueryService,
    LiveKitCameraPresenceService,
    LiveKitCameraBindingService,
    LiveKitReconciliationService,
    LiveKitTokenService,
    LiveKitWebhookService,
    LiveKitStudyResumeService,
    LiveKitPreviewAccessService,
    LiveKitWorkroomModeService,
    MemberAccessRevocationService,
    ClosedMemberCameraService,
  ],
  exports: [CamSessionService, ClosedMemberCameraService],
})
export class CamSessionModule {}
