import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { AttendanceModule } from './attendance/attendance.module';
import { BranchModule } from './branch/branch.module';

@Module({
  imports: [AuthModule, UsersModule, AttendanceModule, BranchModule],
})
export class ComponentsModule {}
