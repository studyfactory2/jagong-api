import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { StudyChallengeLifecycleSource } from '@prisma/client';
import {
  JoinStudyChallengeInput,
  TerminateMyStudyChallengeInput,
} from '../../libs/dto/study-challenge/study-challenge.input';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { AuthGuard } from '../auth/guards/auth.guard';
import { StudyChallengeTerminationService } from './services/study-challenge-termination.service';
import { StudyChallengeService } from './study-challenge.service';

@Controller('study-challenges')
export class StudyChallengeController {
  constructor(
    private readonly studyChallengeService: StudyChallengeService,
    private readonly terminationService: StudyChallengeTerminationService,
  ) {}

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

  @UseGuards(AuthGuard)
  @Post(':challengeId/terminate')
  public async terminateMyStudyChallenge(
    @AuthUser('userId') userId: string,
    @Param('challengeId') challengeId: string,
    @Body() input: TerminateMyStudyChallengeInput,
  ) {
    console.log('POST: terminateMyStudyChallenge');
    return await this.terminationService.terminate({
      challengeId,
      actorUserId: userId,
      source: StudyChallengeLifecycleSource.MEMBER_SELF,
      reasonCode: 'MEMBER_REQUEST',
      reasonNote: input.reasonNote,
    });
  }
}
