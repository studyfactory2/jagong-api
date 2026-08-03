import { Module } from '@nestjs/common';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { AuthModule } from '../auth/auth.module';
import { PolicyModule } from '../policy/policy.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { CamSessionModule } from '../cam-session/cam-session.module';
import { MemberStatusService } from './member-status.service';

@Module({
  imports: [AuthModule, PolicyModule, RealtimeModule, CamSessionModule],
  controllers: [UsersController],
  providers: [UsersService, MemberStatusService],
})
export class UsersModule {}
