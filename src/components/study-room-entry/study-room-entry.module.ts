import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { StudyRoomEntryController } from './study-room-entry.controller';
import { StudyRoomEntryService } from './study-room-entry.service';

@Module({
  imports: [AuthModule],
  controllers: [StudyRoomEntryController],
  providers: [StudyRoomEntryService],
  exports: [StudyRoomEntryService],
})
export class StudyRoomEntryModule {}
