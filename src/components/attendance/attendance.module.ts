import { Module } from '@nestjs/common';
import { AttendanceController } from './attendance.controller';
import { AttendanceService } from './attendance.service';
import { AuthModule } from '../auth/auth.module';
import { VerifiedAttendanceService } from './services/verified-attendance.service';

@Module({
  imports: [AuthModule],
  controllers: [AttendanceController],
  providers: [AttendanceService, VerifiedAttendanceService],
  exports: [VerifiedAttendanceService],
})
export class AttendanceModule {}
