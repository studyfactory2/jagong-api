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
import { StaffAccessClosureService } from './staff-access-closure.service';
import { MemberOrderSwapService } from './member-order-swap.service';
import {
  MEMBER_ERASURE_CLEARANCE,
  MemberPermanentDeletionService,
  unavailableErasureClearance,
} from './member-permanent-deletion.service';

@Module({
  imports: [AuthModule, PolicyModule, RealtimeModule, CamSessionModule],
  controllers: [UsersController],
  providers: [
    UsersService,
    MemberStatusService,
    MemberDeletionPreviewService,
    MemberAccessClosureService,
    StaffAccessClosureService,
    MemberOrderSwapService,
    MemberPermanentDeletionService,
    {
      provide: MEMBER_ERASURE_CLEARANCE,
      useValue: unavailableErasureClearance,
    },
  ],
})
export class UsersModule {}
