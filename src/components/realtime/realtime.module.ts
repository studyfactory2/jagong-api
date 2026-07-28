import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EventsGateway } from './events.gateway';
import { BellService } from './bell.service';
import { ScheduleModule } from '@nestjs/schedule';
import { StudyTimeModule } from '../study-time/study-time.module';

@Module({
  imports: [AuthModule, ScheduleModule.forRoot(), StudyTimeModule],
  providers: [EventsGateway, BellService],
  exports: [EventsGateway],
})
export class RealtimeModule {}
