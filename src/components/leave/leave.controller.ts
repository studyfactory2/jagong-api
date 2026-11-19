import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  UseGuards,
  ParseUUIDPipe,
  BadRequestException,
} from '@nestjs/common';
import { LeaveService } from './leave.service';
import { MembershipGuard } from '../auth/guards/membership.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import {
  CreateLeaveInput,
  CreateFixedLeaveExceptionInput,
  CreateFixedLeaveInput,
  CreateSpecialLeaveInput,
  GetFixedLeavesInput,
  GetLeaveAttendanceCoverageInput,
  GetMemberLeaveCalendarInput,
  GetSpecialLeavesInput,
  GetLeavesInput,
  LeaveCalendarQuery,
} from '../../libs/dto/leave/leave.input';
import type { JwtPayload } from '../../libs/dto/user/user';
import { LeaveCancellationService } from './services/leave-cancellation.service';
import { LeaveApplicationService } from './services/leave-application.service';
import { ApplyMemberLeaveInput } from '../../libs/dto/leave/leave-application.input';
import {
  CancelLeaveSlotInput,
  CancelLeaveDatesInput,
} from '../../libs/dto/leave/leave-cancellation.input';

@Controller('leaves')
export class LeaveController {
  constructor(
    private readonly leaveService: LeaveService,
    private readonly cancellationService: LeaveCancellationService,
    private readonly applicationService: LeaveApplicationService,
  ) {}

  // ════════════ USER ════════════
  @UseGuards(MembershipGuard)
  @Post()
  public async requestLeave(
    @AuthUser('userId') userId: string,
    @Body() input: CreateLeaveInput,
  ) {
    console.log('POST: requestLeave');
    return await this.leaveService.requestLeave(userId, input);
  }

  @UseGuards(MembershipGuard)
  @Get('me')
  public async getMyLeaves(@AuthUser('userId') userId: string) {
    console.log('GET: getMyLeaves');
    return await this.leaveService.getMyLeaves(userId);
  }

  @UseGuards(MembershipGuard)
  @Get('calendar')
  public async getCalendar(
    @AuthUser('userId') userId: string,
    @Query() input: LeaveCalendarQuery,
  ) {
    console.log('GET: getCalendar');
    return await this.leaveService.getCalendar(userId, input.month);
  }

  @UseGuards(MembershipGuard)
  @Post('cancel/:id')
  public async cancelLeave(
    @AuthUser('userId') userId: string,
    @Param('id') id: string,
  ) {
    console.log('POST: cancelLeave');
    return await this.leaveService.cancelLeave(userId, id);
  }

  // ════════════ ADMIN / STAFF ════════════

  // New granular actions are ADMIN-only; existing manager routes retain their
  // established branch scopes and STAFF access below.
  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('members/:userId/apply')
  public async applyMemberLeave(
    @AuthUser() authUser: JwtPayload,
    @Param(
      'userId',
      new ParseUUIDPipe({
        version: '4',
        exceptionFactory: () =>
          new BadRequestException('회원 ID 형식이 올바르지 않습니다.'),
      }),
    )
    userId: string,
    @Body() input: ApplyMemberLeaveInput,
  ) {
    return await this.applicationService.apply(userId, input, authUser);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('members/:userId/cancel-slot')
  public async cancelMemberLeaveSlot(
    @AuthUser() authUser: JwtPayload,
    @Param(
      'userId',
      new ParseUUIDPipe({
        version: '4',
        exceptionFactory: () =>
          new BadRequestException('회원 ID 형식이 올바르지 않습니다.'),
      }),
    )
    userId: string,
    @Body() input: CancelLeaveSlotInput,
  ) {
    return await this.cancellationService.cancelSlot(userId, input, authUser);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('members/:userId/cancel-dates')
  public async cancelMemberLeaveDates(
    @AuthUser() authUser: JwtPayload,
    @Param(
      'userId',
      new ParseUUIDPipe({
        version: '4',
        exceptionFactory: () =>
          new BadRequestException('회원 ID 형식이 올바르지 않습니다.'),
      }),
    )
    userId: string,
    @Body() input: CancelLeaveDatesInput,
  ) {
    return await this.cancellationService.cancelDates(userId, input, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('attendance-coverage')
  public async getAttendanceCoverage(
    @AuthUser() authUser: JwtPayload,
    @Query() input: GetLeaveAttendanceCoverageInput,
  ) {
    return await this.leaveService.getAttendanceCoverage(input, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('member-calendar')
  public async getMemberCalendar(
    @AuthUser() authUser: JwtPayload,
    @Query() input: GetMemberLeaveCalendarInput,
  ) {
    return await this.leaveService.getMemberCalendar(input, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get()
  public async getLeaves(
    @AuthUser() authUser: JwtPayload,
    @Query() input: GetLeavesInput,
  ) {
    console.log('GET: getLeaves');
    return await this.leaveService.getLeaves(input, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('approve/:id')
  public async approveLeave(
    @AuthUser() authUser: JwtPayload,
    @Param('id') id: string,
  ) {
    console.log('POST: approveLeave');
    return await this.leaveService.approveLeave(id, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('reject/:id')
  public async rejectLeave(
    @AuthUser() authUser: JwtPayload,
    @Param('id') id: string,
  ) {
    console.log('POST: rejectLeave');
    return await this.leaveService.rejectLeave(id, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('attendance/cancel/:id')
  public async cancelLeaveForManager(
    @AuthUser() authUser: JwtPayload,
    @Param('id') id: string,
  ) {
    return await this.leaveService.cancelLeaveForManager(id, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('fixed')
  public async createFixedLeave(
    @AuthUser() authUser: JwtPayload,
    @Body() input: CreateFixedLeaveInput,
  ) {
    return await this.leaveService.createFixedLeave(authUser, input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('fixed')
  public async getFixedLeaves(
    @AuthUser() authUser: JwtPayload,
    @Query() input: GetFixedLeavesInput,
  ) {
    return await this.leaveService.getFixedLeaves(input, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('fixed/cancel/:id')
  public async cancelFixedLeave(
    @AuthUser() authUser: JwtPayload,
    @Param('id') id: string,
  ) {
    return await this.leaveService.cancelFixedLeave(id, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('fixed/:id/exceptions')
  public async cancelFixedLeaveOccurrence(
    @AuthUser() authUser: JwtPayload,
    @Param('id') id: string,
    @Body() input: CreateFixedLeaveExceptionInput,
  ) {
    return await this.leaveService.cancelFixedLeaveOccurrence(
      id,
      input,
      authUser,
    );
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('special')
  public async createSpecialLeave(
    @AuthUser() authUser: JwtPayload,
    @Body() input: CreateSpecialLeaveInput,
  ) {
    console.log('POST: createSpecialLeave');
    return await this.leaveService.createSpecialLeave(authUser, input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('special')
  public async getSpecialLeaves(
    @AuthUser() authUser: JwtPayload,
    @Query() input: GetSpecialLeavesInput,
  ) {
    console.log('GET: getSpecialLeaves');
    return await this.leaveService.getSpecialLeaves(input, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('special/cancel/:id')
  public async cancelSpecialLeave(
    @AuthUser() authUser: JwtPayload,
    @Param('id') id: string,
  ) {
    console.log('POST: cancelSpecialLeave');
    return await this.leaveService.cancelSpecialLeave(id, authUser);
  }
}
