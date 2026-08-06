import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  UseGuards,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { UsersService } from './users.service';
import { AuthGuard } from '../auth/guards/auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import {
  LoginInput,
  RegisterInput,
  PreRegisterInput,
  CreateStaffInput,
  GetPreRegistrationsInput,
  GetUsersInput,
} from '../../libs/dto/user/user.input';
import {
  UpdateMyProfileInput,
  UpdateUserInput,
} from '../../libs/dto/user/user.update';
import { UpdatePrefsInput } from '../../libs/dto/user/prefs.input';
import { PolicyConsentContext } from '../policy/decorators/consent-context.decorator';
import type { ConsentContext } from '../../libs/dto/policy/policy';
import type { JwtPayload } from '../../libs/dto/user/user';
import { UpdateMemberStatusInput } from '../../libs/dto/user/member-status.input';
import { MemberStatusService } from './member-status.service';

@Controller('users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly memberStatusService: MemberStatusService,
  ) {}

  private clientKey(request: Request): string {
    const forwardedFor = request.headers['x-forwarded-for'];
    const value = Array.isArray(forwardedFor)
      ? forwardedFor[0]
      : forwardedFor?.split(',')[0];
    return value?.trim() || request.ip || 'unknown';
  }

  @Post('login')
  public async login(@Body() input: LoginInput, @Req() request: Request) {
    console.log('POST: login');
    return await this.usersService.login(input, this.clientKey(request));
  }

  @Post('register')
  public async register(
    @Body() input: RegisterInput,
    @PolicyConsentContext() consentContext: ConsentContext,
  ) {
    console.log('POST: register');
    return await this.usersService.register(input, consentContext);
  }

  @Get('online-count')
  public async getOnlineCount() {
    console.log('GET: getOnlineCount');
    return await this.usersService.getOnlineCount();
  }

  @UseGuards(AuthGuard)
  @Get('me')
  public async getMe(@AuthUser('userId') userId: string) {
    console.log('GET: getMe');
    return await this.usersService.getUser(userId);
  }

  @UseGuards(AuthGuard)
  @Post('update-me')
  public async updateMyProfile(
    @AuthUser('userId') userId: string,
    @Body() input: UpdateMyProfileInput,
  ) {
    console.log('POST: updateMyProfile');
    return await this.usersService.updateMyProfile(userId, input);
  }

  // PREFS
  @UseGuards(AuthGuard)
  @Get('prefs')
  public async getPrefs(@AuthUser('userId') userId: string) {
    console.log('GET: getPrefs');
    return await this.usersService.getPrefs(userId);
  }

  @UseGuards(AuthGuard)
  @Post('prefs')
  public async updatePrefs(
    @AuthUser('userId') userId: string,
    @Body() input: UpdatePrefsInput,
  ) {
    console.log('POST: updatePrefs');
    return await this.usersService.updatePrefs(userId, input);
  }

  /** ADMIN **/
  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('pre-register')
  public async preRegister(@Body() input: PreRegisterInput) {
    console.log('POST: preRegister');
    return await this.usersService.preRegister(input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get('pre-registrations')
  public async getPreRegistrations(@Query() input: GetPreRegistrationsInput) {
    console.log('GET: getPreRegistrations');
    return await this.usersService.getPreRegistrations(input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('staff')
  public async createStaff(@Body() input: CreateStaffInput) {
    console.log('POST: createStaff');
    return await this.usersService.createStaff(input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('admin-stats')
  public async getAdminStats(@AuthUser() authUser: JwtPayload) {
    console.log('GET: getAdminStats');
    return await this.usersService.getAdminStats(authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('members/all')
  public async getAllMembers(
    @AuthUser() authUser: JwtPayload,
    @Query() input: GetUsersInput,
  ) {
    console.log('GET: getAllMembers');
    return await this.usersService.getAllMembers(input, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get()
  public async getUsers(
    @AuthUser() authUser: JwtPayload,
    @Query() input: GetUsersInput,
  ) {
    console.log('GET: getUsers');
    return await this.usersService.getUsers(input, authUser);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('members/:id/status')
  public async updateMemberStatus(
    @Param('id') userId: string,
    @Body() input: UpdateMemberStatusInput,
  ) {
    console.log('POST: updateMemberStatus');
    return await this.memberStatusService.updateMemberStatus(userId, input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('update/:id')
  public async updateUser(
    @Param('id') userId: string,
    @Body() input: UpdateUserInput,
  ) {
    console.log('POST: updateUser');
    return await this.usersService.updateUser(userId, input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('delete/:id')
  public async deleteUser(@Param('id') userId: string) {
    console.log('POST: deleteUser');
    return await this.usersService.deleteUser(userId);
  }
}
