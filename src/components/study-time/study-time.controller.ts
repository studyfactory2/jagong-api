import { Controller, Get, Post, UseGuards } from '@nestjs/common';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { MembershipGuard } from '../auth/guards/membership.guard';
import { StudyTimeService } from './study-time.service';

@Controller('study-time')
export class StudyTimeController {
  constructor(private readonly studyTimeService: StudyTimeService) {}

  @UseGuards(MembershipGuard)
  @Get('me')
  public async getMyStatus(@AuthUser('userId') userId: string) {
    console.log('GET: getMyStudyTimeStatus');
    return await this.studyTimeService.getStatus(userId);
  }

  @UseGuards(MembershipGuard)
  @Post('break')
  public async startBreak(@AuthUser('userId') userId: string) {
    console.log('POST: startStudyBreak');
    return await this.studyTimeService.startBreak(userId);
  }

  @UseGuards(MembershipGuard)
  @Post('resume')
  public async resumeStudy(@AuthUser('userId') userId: string) {
    console.log('POST: resumeStudy');
    return await this.studyTimeService.resumeStudy(userId);
  }
}
