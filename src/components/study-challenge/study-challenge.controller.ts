import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { JoinStudyChallengeInput } from '../../libs/dto/study-challenge/study-challenge.input';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { AuthGuard } from '../auth/guards/auth.guard';
import { StudyChallengeService } from './study-challenge.service';

@Controller('study-challenges')
export class StudyChallengeController {
  constructor(private readonly studyChallengeService: StudyChallengeService) {}

  @UseGuards(AuthGuard)
  @Get('me')
  public async getMyStudyChallenge(@AuthUser('userId') userId: string) {
    console.log('GET: getMyStudyChallenge');
    return await this.studyChallengeService.getMyChallengeStatus(userId);
  }

  @UseGuards(AuthGuard)
  @Post('join')
  public async joinStudyChallenge(
    @AuthUser('userId') userId: string,
    @Body() input: JoinStudyChallengeInput,
  ) {
    console.log('POST: joinStudyChallenge');
    return await this.studyChallengeService.joinChallenge(userId, input);
  }
}
