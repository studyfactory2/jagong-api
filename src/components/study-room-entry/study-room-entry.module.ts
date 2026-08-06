import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { StudyRoomEntryController } from './study-room-entry.controller';
import { StudyRoomEntryService } from './study-room-entry.service';

@Module({
  imports: [AuthModule, RealtimeModule],
  controllers: [StudyRoomEntryController],
  providers: [StudyRoomEntryService],
  exports: [StudyRoomEntryService],
})
export class StudyRoomEntryModule {}
