import { Module } from '@nestjs/common';
import { MembershipController } from './membership.controller';
import { MembershipService } from './membership.service';
import { FreeTrialService } from './services/free-trial.service';
import { PaymentConfirmationService } from './services/payment-confirmation.service';
import { PaymentGatewayService } from './payments-gateway.service';
import { RealtimeModule } from '../realtime/realtime.module';
import { StorageModule } from '../storage/storage.module';
import { AuthModule } from '../auth/auth.module';
import { ConsultationCheckoutService } from './services/consultation-checkout.service';
import { MemberMembershipService } from './services/member-membership.service';
import { MembershipAdminService } from './services/membership-admin.service';
import { MembershipExpirationService } from './services/membership-expiration.service';
import { CamSessionModule } from '../cam-session/cam-session.module';
import { MembershipTimelineService } from './services/membership-timeline.service';
import { MembershipPeriodPreviewService } from './services/membership-period-preview.service';
import { MembershipPeriodApplyService } from './services/membership-period-apply.service';
import { MembershipPaidFirstPreviewService } from './services/membership-paid-first-preview.service';
import { MembershipReviewPreviewService } from './services/membership-review-preview.service';
import { MembershipReviewApplyService } from './services/membership-review-apply.service';

@Module({
  imports: [AuthModule, RealtimeModule, StorageModule, CamSessionModule],
  controllers: [MembershipController],
  providers: [
    MembershipService,
    MemberMembershipService,
    ConsultationCheckoutService,
    MembershipAdminService,
    MembershipTimelineService,
    MembershipPaidFirstPreviewService,
    MembershipReviewPreviewService,
    MembershipReviewApplyService,
    MembershipPeriodPreviewService,
    MembershipPeriodApplyService,
    MembershipExpirationService,
    FreeTrialService,
    PaymentConfirmationService,
    PaymentGatewayService,
  ],
})
export class MembershipModule {}
