import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { GetAdminStudyChallengesInput } from '../../libs/dto/study-challenge/study-challenge.input';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { StudyChallengeAdminQueryService } from './services/study-challenge-admin-query.service';

@Controller('study-challenges/admin')
export class StudyChallengeAdminController {
  constructor(
    private readonly adminQueryService: StudyChallengeAdminQueryService,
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
  @Get(':challengeId')
  public async getStudyChallenge(@Param('challengeId') challengeId: string) {
    console.log('GET: getStudyChallenge');
    return await this.adminQueryService.getChallenge(challengeId);
  }
}
