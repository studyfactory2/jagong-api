import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { AttendanceModule } from './attendance/attendance.module';
import { BranchModule } from './branch/branch.module';
import { LeaveModule } from './leave/leave.module';
import { TimetableModule } from './timetable/timetable.module';
import { ConsultationModule } from './consultation/consultation.module';
import { ChatModule } from './chat/chat.module';
import { CamSessionModule } from './cam-session/cam-session.module';
import { RealtimeModule } from './realtime/realtime.module';
import { NotifyModule } from './notify/notify.module';
import { NoticeModule } from './notice/notice.module';
import { MembershipModule } from './membership/membership.module';
import { StorageModule } from './storage/storage.module';
import { StudyPlanModule } from './study-plan/study-plan.module';
import { PolicyModule } from './policy/policy.module';
import { StudyTimeModule } from './study-time/study-time.module';
import { StudyChallengeModule } from './study-challenge/study-challenge.module';
import { StudyStatisticsModule } from './study-statistics/study-statistics.module';
import { StudyRoomEntryModule } from './study-room-entry/study-room-entry.module';

@Module({
  imports: [
    AuthModule,
    UsersModule,
    AttendanceModule,
    BranchModule,
    LeaveModule,
    TimetableModule,
    ConsultationModule,
    ChatModule,
    CamSessionModule,
    RealtimeModule,
    NotifyModule,
    NoticeModule,
    MembershipModule,
    StorageModule,
    StudyPlanModule,
    PolicyModule,
    StudyTimeModule,
    StudyStatisticsModule,
    StudyChallengeModule,
    StudyRoomEntryModule,
  ],
})
export class ComponentsModule {}
