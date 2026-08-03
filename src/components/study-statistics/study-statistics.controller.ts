import { Controller, Get, UseGuards } from '@nestjs/common';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { MembershipGuard } from '../auth/guards/membership.guard';
import { StudyStatisticsService } from './study-statistics.service';

@Controller('study-statistics')
export class StudyStatisticsController {
  constructor(private readonly studyStatistics: StudyStatisticsService) {}

  @UseGuards(MembershipGuard)
  @Get('me')
  public async getMyStatistics(@AuthUser('userId') userId: string) {
    console.log('GET: getMyStudyStatistics');
    return await this.studyStatistics.getMyStatistics(userId);
  }

  @UseGuards(MembershipGuard)
  @Get('leaderboard/weekly')
  public async getWeeklyLeaderboard(@AuthUser('userId') userId: string) {
    console.log('GET: getWeeklyStudyLeaderboard');
    return await this.studyStatistics.getWeeklyLeaderboard(userId);
  }
}
