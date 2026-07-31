import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { StudyTimeController } from './study-time.controller';
import { StudyTimeService } from './study-time.service';
import { StudyDurationAggregationService } from './services/study-duration-aggregation.service';

@Module({
  imports: [AuthModule],
  controllers: [StudyTimeController],
  providers: [StudyTimeService, StudyDurationAggregationService],
  exports: [StudyTimeService, StudyDurationAggregationService],
})
export class StudyTimeModule {}
