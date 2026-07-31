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

@Module({
  imports: [AuthModule, RealtimeModule, StorageModule],
  controllers: [MembershipController],
  providers: [
    MembershipService,
    MemberMembershipService,
    ConsultationCheckoutService,
    MembershipAdminService,
    MembershipExpirationService,
    FreeTrialService,
    PaymentConfirmationService,
    PaymentGatewayService,
  ],
})
export class MembershipModule {}
