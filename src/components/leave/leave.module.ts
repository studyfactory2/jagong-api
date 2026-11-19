import { Module } from '@nestjs/common';
import { LeaveController } from './leave.controller';
import { LeaveService } from './leave.service';
import { AuthModule } from '../auth/auth.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { AttendanceModule } from '../attendance/attendance.module';
import { LeaveCalendarQueryService } from './services/leave-calendar-query.service';
import { LeaveCancellationService } from './services/leave-cancellation.service';
import { LeaveApplicationService } from './services/leave-application.service';
import { FixedLeaveApplicationService } from './services/fixed-leave-application.service';

@Module({
  imports: [AuthModule, RealtimeModule, AttendanceModule],
  controllers: [LeaveController],
  providers: [
    LeaveService,
    LeaveCalendarQueryService,
    LeaveCancellationService,
    LeaveApplicationService,
    FixedLeaveApplicationService,
  ],
})
export class LeaveModule {}
