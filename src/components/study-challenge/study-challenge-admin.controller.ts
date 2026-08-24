import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Role, StudyChallengeLifecycleSource } from '@prisma/client';
import {
  AdminEnrollStudyChallengeInput,
  GetAdminStudyChallengesInput,
  TerminateAdminStudyChallengeInput,
} from '../../libs/dto/study-challenge/study-challenge.input';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { StudyChallengeAdminQueryService } from './services/study-challenge-admin-query.service';
import { StudyChallengeTerminationService } from './services/study-challenge-termination.service';
import { StudyChallengeService } from './study-challenge.service';

@Controller('study-challenges/admin')
export class StudyChallengeAdminController {
  constructor(
    private readonly adminQueryService: StudyChallengeAdminQueryService,
    private readonly studyChallengeService: StudyChallengeService,
    private readonly terminationService: StudyChallengeTerminationService,
  ) {}

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get()
  public async getStudyChallenges(
    @Query() input: GetAdminStudyChallengesInput,
  ) {
    console.log('GET: getStudyChallenges');
    return await this.adminQueryService.getChallenges(input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get('enrollments/:userId')
  public async getStudyChallengeEnrollment(
    @Param('userId', new ParseUUIDPipe({ version: '4' })) userId: string,
  ) {
    console.log('GET: getStudyChallengeEnrollment');
    return await this.studyChallengeService.getMyChallengeStatus(userId);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('enrollments/:userId')
  public async enrollStudyChallenge(
    @AuthUser('userId') adminUserId: string,
    @Param('userId', new ParseUUIDPipe({ version: '4' })) userId: string,
    @Body() input: AdminEnrollStudyChallengeInput,
  ) {
    console.log('POST: enrollStudyChallenge');
    return await this.studyChallengeService.enrollChallengeForAdmin(
      adminUserId,
      userId,
      input,
    );
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get(':challengeId')
  public async getStudyChallenge(@Param('challengeId') challengeId: string) {
    console.log('GET: getStudyChallenge');
    return await this.adminQueryService.getChallenge(challengeId);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post(':challengeId/terminate')
  public async terminateStudyChallenge(
    @AuthUser('userId') adminUserId: string,
    @Param('challengeId') challengeId: string,
    @Body() input: TerminateAdminStudyChallengeInput,
  ) {
    console.log('POST: terminateStudyChallenge');
    return await this.terminationService.terminate({
      challengeId,
      actorUserId: adminUserId,
      source: StudyChallengeLifecycleSource.ADMIN_ACTION,
      reasonCode: 'ADMIN_ACTION',
      reasonNote: input.reasonNote as string,
    });
  }
}
