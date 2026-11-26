import { Module } from '@nestjs/common';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { AuthModule } from '../auth/auth.module';
import { PolicyModule } from '../policy/policy.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { CamSessionModule } from '../cam-session/cam-session.module';
import { MemberStatusService } from './member-status.service';
import { MemberDeletionPreviewService } from './deletion-preview/member-deletion-preview.service';
import { MemberAccessClosureService } from './member-access-closure.service';

@Module({
  imports: [AuthModule, PolicyModule, RealtimeModule, CamSessionModule],
  controllers: [UsersController],
  providers: [
    UsersService,
    MemberStatusService,
    MemberDeletionPreviewService,
    MemberAccessClosureService,
  ],
})
export class UsersModule {}
