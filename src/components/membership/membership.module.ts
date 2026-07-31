import { Module } from '@nestjs/common';
import { MembershipController } from './membership.controller';
import { MembershipService } from './membership.service';
import { FreeTrialService } from './free-trial.service';
import { PaymentConfirmationService } from './payment-confirmation.service';
import { PaymentGatewayService } from './payments-gateway.service';
import { RealtimeModule } from '../realtime/realtime.module';
import { StorageModule } from '../storage/storage.module';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [AuthModule, RealtimeModule, StorageModule],
  controllers: [MembershipController],
  providers: [
    MembershipService,
    FreeTrialService,
    PaymentConfirmationService,
    PaymentGatewayService,
  ],
})
export class MembershipModule {}
