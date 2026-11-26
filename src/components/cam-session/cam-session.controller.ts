import {
  Controller,
  Post,
  Get,
  Header,
  Body,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { CamSessionService } from './cam-session.service';
import { AuthGuard } from '../auth/guards/auth.guard';
import { MembershipGuard } from '../auth/guards/membership.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import {
  JoinCamInput,
  LeaveCamInput,
  CamTokenInput,
  GetCamRosterInput,
  GetSessionsInput,
  UpdateWorkroomModeInput,
  WarnStudentInput,
} from '../../libs/dto/cam-session/cam-session.input';
import type { JwtPayload } from '../../libs/dto/user/user';

@Controller('cam')
export class CamSessionController {
  constructor(private readonly camSessionService: CamSessionService) {}

  @Post('webhook/livekit')
  public async handleLiveKitWebhook(@Req() request: RawBodyRequest<Request>) {
    console.log('POST: handleLiveKitWebhook');
    const rawBody = request.rawBody?.toString('utf8') ?? '';
    return await this.camSessionService.handleLiveKitWebhook(
      rawBody,
      request.headers,
    );
  }

  @UseGuards(AuthGuard)
  @Post('token')
  public async issueCamToken(
    @AuthUser('userId') userId: string,
    @Body() input: CamTokenInput = {},
  ) {
    console.log('POST: issueCamToken');
    return await this.camSessionService.issueCamToken(userId, input);
  }

  // ════════════ USER (student) ════════════
  @UseGuards(MembershipGuard)
  @Post('workroom-mode')
  public async updateWorkroomMode(
    @AuthUser('userId') userId: string,
    @Body() input: UpdateWorkroomModeInput,
  ) {
    console.log('POST: updateWorkroomMode');
    return await this.camSessionService.updateWorkroomMode(userId, input);
  }

  @UseGuards(MembershipGuard)
  @Get('room-members')
  public async getRoomMembers(@AuthUser('userId') userId: string) {
    console.log('GET: getRoomMembers');
    return await this.camSessionService.getRoomMembers(userId);
  }

  @UseGuards(MembershipGuard)
  @Post('join')
  public async join(
    @AuthUser('userId') userId: string,
    @Body() input: JoinCamInput,
  ) {
    console.log('POST: join');
    return await this.camSessionService.join(userId, input.slot);
  }

  @UseGuards(MembershipGuard)
  @Post('attendance')
  public async syncAttendance(
    @AuthUser('userId') userId: string,
    @Body() input: JoinCamInput,
  ) {
    console.log('POST: syncAttendance');
    return await this.camSessionService.syncAttendance(userId, input.slot);
  }

  @UseGuards(AuthGuard)
  @Post('leave')
  public async leave(
    @AuthUser('userId') userId: string,
    @Body() input: LeaveCamInput,
  ) {
    console.log('POST: leave');
    return await this.camSessionService.leave(
      userId,
      input.participantSid,
      input.slot,
    );
  }

  // ════════════ ADMIN / STAFF (manager) ════════════
  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('roster')
  @Header('Cache-Control', 'private, no-store')
  public async getCameraRoster(
    @AuthUser() authUser: JwtPayload,
    @Query() input: GetCamRosterInput,
  ) {
    console.log('GET: getCameraRoster');
    return await this.camSessionService.getCameraRoster(
      authUser,
      input.branchId,
    );
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('sessions')
  public async getSessions(
    @AuthUser() authUser: JwtPayload,
    @Query() input: GetSessionsInput,
  ) {
    console.log('GET: getSessions');
    return await this.camSessionService.getSessions(input, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('warn')
  public async warnStudent(
    @AuthUser() authUser: JwtPayload,
    @Body() input: WarnStudentInput,
  ) {
    console.log('POST: warnStudent');
    return await this.camSessionService.warnStudent(authUser, input);
  }
}
