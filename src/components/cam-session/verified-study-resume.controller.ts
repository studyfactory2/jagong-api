import { Controller, Post, UseGuards } from '@nestjs/common';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { MembershipGuard } from '../auth/guards/membership.guard';
import { CamSessionService } from './cam-session.service';

@Controller('study-time')
export class VerifiedStudyResumeController {
  constructor(private readonly camSessionService: CamSessionService) {}

  @UseGuards(MembershipGuard)
  @Post('resume')
  public async resumeStudy(@AuthUser('userId') userId: string) {
    console.log('POST: resumeStudyWithVerifiedCamera');
    return await this.camSessionService.resumeStudyWithVerifiedCamera(userId);
  }
}
