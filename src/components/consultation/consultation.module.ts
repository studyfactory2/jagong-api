import { Module } from '@nestjs/common';
import { ConsultationController } from './consultation.controller';
import { ConsultationService } from './consultation.service';
import { AuthModule } from '../auth/auth.module';
import { NotifyModule } from '../notify/notify.module';

@Module({
  imports: [AuthModule, NotifyModule],
  controllers: [ConsultationController],
  providers: [ConsultationService],
})
export class ConsultationModule {}
