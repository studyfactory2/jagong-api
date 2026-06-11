import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { LeaveService } from './leave.service';
import { MembershipGuard } from '../auth/guards/membership.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import {
  CreateLeaveInput,
  CreateSpecialLeaveInput,
  GetSpecialLeavesInput,
  GetLeavesInput,
  LeaveCalendarQuery,
} from '../../libs/dto/leave/leave.input';

@Controller('leaves')
export class LeaveController {
  constructor(private readonly leaveService: LeaveService) {}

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
  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get()
  public async getLeaves(@Query() input: GetLeavesInput) {
    console.log('GET: getLeaves');
    return await this.leaveService.getLeaves(input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('approve/:id')
  public async approveLeave(@Param('id') id: string) {
    console.log('POST: approveLeave');
    return await this.leaveService.approveLeave(id);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('reject/:id')
  public async rejectLeave(@Param('id') id: string) {
    console.log('POST: rejectLeave');
    return await this.leaveService.rejectLeave(id);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('special')
  public async createSpecialLeave(
    @AuthUser('userId') adminId: string,
    @Body() input: CreateSpecialLeaveInput,
  ) {
    console.log('POST: createSpecialLeave');
    return await this.leaveService.createSpecialLeave(adminId, input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('special')
  public async getSpecialLeaves(@Query() input: GetSpecialLeavesInput) {
    console.log('GET: getSpecialLeaves');
    return await this.leaveService.getSpecialLeaves(input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('special/cancel/:id')
  public async cancelSpecialLeave(@Param('id') id: string) {
    console.log('POST: cancelSpecialLeave');
    return await this.leaveService.cancelSpecialLeave(id);
  }
}
