import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EventsGateway } from './events.gateway';
import { BellService } from './bell.service';
import { ScheduleModule } from '@nestjs/schedule';

@Module({
  imports: [AuthModule, ScheduleModule.forRoot()],
  providers: [EventsGateway, BellService],
  exports: [EventsGateway],
})
export class RealtimeModule {}
