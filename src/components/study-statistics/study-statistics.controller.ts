import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import {
  GetMonthlyStudyReportInput,
  GetOvernightVoluntaryStudyInput,
  GetWeeklyStudyHistoryInput,
} from '../../libs/dto/study-statistics/study-statistics.input';
import type { JwtPayload } from '../../libs/dto/user/user';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { MembershipGuard } from '../auth/guards/membership.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { VoluntaryStudyReportService } from './services/voluntary-study-report.service';
import { StudyStatisticsService } from './study-statistics.service';

@Controller('study-statistics')
export class StudyStatisticsController {
  constructor(
    private readonly studyStatistics: StudyStatisticsService,
    private readonly voluntaryStudyReport: VoluntaryStudyReportService,
  ) {}

  @UseGuards(MembershipGuard)
  @Get('me')
  public async getMyStatistics(@AuthUser('userId') userId: string) {
    console.log('GET: getMyStudyStatistics');
    return await this.studyStatistics.getMyStatistics(userId);
  }

  @UseGuards(MembershipGuard)
  @Get('me/monthly')
  public async getMyMonthlyReport(
    @AuthUser('userId') userId: string,
    @Query() input: GetMonthlyStudyReportInput,
  ) {
    console.log('GET: getMyMonthlyStudyReport');
    return await this.studyStatistics.getMyMonthlyReport(userId, input.month);
  }

  @UseGuards(MembershipGuard)
  @Get('me/weekly')
  public async getMyWeeklyHistory(
    @AuthUser('userId') userId: string,
    @Query() input: GetWeeklyStudyHistoryInput,
  ) {
    console.log('GET: getMyWeeklyStudyHistory');
    return await this.studyStatistics.getMyWeeklyHistory(userId, input);
  }

  @UseGuards(MembershipGuard)
  @Get('leaderboard/weekly')
  public async getWeeklyLeaderboard(@AuthUser('userId') userId: string) {
    console.log('GET: getWeeklyStudyLeaderboard');
    return await this.studyStatistics.getWeeklyLeaderboard(userId);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('camera/weekly')
  public async getAdminCameraWeeklyStudy(@AuthUser() authUser: JwtPayload) {
    console.log('GET: getAdminCameraWeeklyStudy');
    return await this.studyStatistics.getAdminCameraWeeklyStudy(authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('members/:id')
  public async getMemberStatistics(
    @AuthUser() authUser: JwtPayload,
    @Param('id', new ParseUUIDPipe({ version: '4' })) userId: string,
  ) {
    console.log('GET: getMemberStudyStatistics');
    return await this.studyStatistics.getMemberStatistics(userId, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('members/:id/weekly')
  public async getMemberWeeklyHistory(
    @AuthUser() authUser: JwtPayload,
    @Param('id', new ParseUUIDPipe({ version: '4' })) userId: string,
    @Query() input: GetWeeklyStudyHistoryInput,
  ) {
    console.log('GET: getMemberWeeklyStudyHistory');
    return await this.studyStatistics.getMemberWeeklyHistory(
      userId,
      authUser,
      input,
    );
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get('members/:id/voluntary/overnight')
  public async getOvernightVoluntaryStudy(
    @Param('id') userId: string,
    @Query() input: GetOvernightVoluntaryStudyInput,
  ) {
    console.log('GET: getOvernightVoluntaryStudy');
    return await this.voluntaryStudyReport.getOvernightReport(
      userId,
      input.date,
    );
  }
}
