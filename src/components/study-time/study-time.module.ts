import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { StudyTimeController } from './study-time.controller';
import { StudyTimeService } from './study-time.service';
import { StudyScheduleStateService } from './services/study-schedule-state.service';
import { StudyTimeAccessService } from './services/study-time-access.service';
import { StudyDurationAggregationService } from './services/study-duration-aggregation.service';
import { StudyTimeScheduleSyncService } from './services/study-time-schedule-sync.service';
import { StudyTimeSessionClosureService } from './services/study-time-session-closure.service';
import { StudyTimeStatusService } from './services/study-time-status.service';

@Module({
  imports: [AuthModule],
  controllers: [StudyTimeController],
  providers: [
    StudyTimeService,
    StudyScheduleStateService,
    StudyTimeAccessService,
    StudyDurationAggregationService,
    StudyTimeScheduleSyncService,
    StudyTimeSessionClosureService,
    StudyTimeStatusService,
  ],
  exports: [StudyTimeService, StudyDurationAggregationService],
})
export class StudyTimeModule {}
