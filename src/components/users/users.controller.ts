import {
  Controller,
  Post,
  Get,
  Header,
  HttpCode,
  Body,
  Param,
  UseGuards,
  Query,
  Req,
  BadRequestException,
  ParseUUIDPipe,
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
  GetUsersPageInput,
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
import { MemberDeletionPreviewService } from './deletion-preview/member-deletion-preview.service';
import { UpdateMemberMemoInput } from '../../libs/dto/user/member-memo.input';
import { MemberAccessClosureService } from './member-access-closure.service';
import { StaffAccessClosureService } from './staff-access-closure.service';
import { MemberOrderSwapService } from './member-order-swap.service';
import { MemberOrderSwapInput } from '../../libs/dto/user/member-order-swap.input';
import {
  ClosedMemberSearchInput,
  RestoreMemberInput,
  CloseMemberAccessInput,
  CloseStaffAccessInput,
  PermanentMemberDeletionInput,
} from '../../libs/dto/user/member-access-closure.input';
import { MemberPermanentDeletionService } from './member-permanent-deletion.service';

@Controller('users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly memberStatusService: MemberStatusService,
    private readonly deletionPreview: MemberDeletionPreviewService,
    private readonly accessClosure: MemberAccessClosureService,
    private readonly permanentDeletion: MemberPermanentDeletionService,
    private readonly staffAccessClosure: StaffAccessClosureService,
    private readonly memberOrderSwap: MemberOrderSwapService,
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
    return await this.usersService.getMyProfile(userId);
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

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('staff/:id/close-access')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  public closeStaffAccess(
    @AuthUser() actor: JwtPayload,
    @Param('id', new ParseUUIDPipe({ version: '4' })) staffId: string,
    @Body() input: CloseStaffAccessInput,
  ) {
    return this.staffAccessClosure.close(
      actor,
      staffId,
      input.confirmedStaffId,
    );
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
    @Query() input: GetUsersPageInput,
  ) {
    console.log('GET: getUsers');
    return await this.usersService.getUsers(input, authUser);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('members/closed')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  closedMembers(@Body() input: ClosedMemberSearchInput) {
    return this.usersService.closedMembers(input.name.trim());
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('members/:id/restore-access')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  restoreMember(
    @AuthUser() actor: JwtPayload,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() input: RestoreMemberInput,
  ) {
    return this.usersService.restoreMember(actor, id, input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get('members/:id/deletion-preview')
  @Header('Cache-Control', 'private, no-store')
  public getMemberDeletionPreview(
    @AuthUser() actor: JwtPayload,
    @Param('id', new ParseUUIDPipe({ version: '4' })) userId: string,
  ) {
    return this.deletionPreview.preview(actor, userId);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get('members/:id/deletion-readiness')
  @Header('Cache-Control', 'private, no-store')
  public getMemberDeletionReadiness(
    @AuthUser() actor: JwtPayload,
    @Param('id', new ParseUUIDPipe({ version: '4' })) userId: string,
  ) {
    return this.deletionPreview.readiness(actor, userId);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('members/:id/close-access')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  public closeMemberAccess(
    @AuthUser() actor: JwtPayload,
    @Param('id', new ParseUUIDPipe({ version: '4' })) memberId: string,
    @Body() input: CloseMemberAccessInput,
  ) {
    console.log('POST: closeMemberAccess');
    return this.accessClosure.close(actor, memberId, input.confirmedMemberId);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('members/:id/swap-order')
  @HttpCode(200)
  public swapMemberOrder(
    @AuthUser() actor: JwtPayload,
    @Param('id', new ParseUUIDPipe({ version: '4' })) memberId: string,
    @Body() input: MemberOrderSwapInput,
  ) {
    return this.memberOrderSwap.swap(actor, memberId, input);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('members/:id/permanent-deletion')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  public deleteMemberPermanently(
    @AuthUser() actor: JwtPayload,
    @Param('id', new ParseUUIDPipe({ version: '4' })) memberId: string,
    @Body() input: PermanentMemberDeletionInput,
  ) {
    return this.permanentDeletion.erase(
      actor,
      memberId,
      input.confirmedMemberId,
      input.confirmation,
    );
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Get('members/:id/memo')
  public async getMemberMemo(
    @Param(
      'id',
      new ParseUUIDPipe({
        version: '4',
        exceptionFactory: () =>
          new BadRequestException('회원 ID 형식이 올바르지 않습니다.'),
      }),
    )
    userId: string,
  ) {
    console.log('GET: getMemberMemo');
    return await this.usersService.getMemberMemo(userId);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('members/:id/memo')
  public async updateMemberMemo(
    @Param(
      'id',
      new ParseUUIDPipe({
        version: '4',
        exceptionFactory: () =>
          new BadRequestException('회원 ID 형식이 올바르지 않습니다.'),
      }),
    )
    userId: string,
    @Body() input: UpdateMemberMemoInput,
  ) {
    console.log('POST: updateMemberMemo');
    return await this.usersService.updateMemberMemo(userId, input);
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
