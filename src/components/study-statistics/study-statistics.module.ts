import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { StudyTimeModule } from '../study-time/study-time.module';
import { VoluntaryStudyReportService } from './services/voluntary-study-report.service';
import { StudyStatisticsController } from './study-statistics.controller';
import { StudyStatisticsService } from './study-statistics.service';

@Module({
  imports: [AuthModule, StudyTimeModule],
  controllers: [StudyStatisticsController],
  providers: [StudyStatisticsService, VoluntaryStudyReportService],
  exports: [StudyStatisticsService],
})
export class StudyStatisticsModule {}
