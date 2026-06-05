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
import { AuthGuard } from '../auth/guards/auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import {
  CreateLeaveInput,
  GetLeavesInput,
} from '../../libs/dto/leave/leave.input';

@Controller('leaves')
export class LeaveController {
  constructor(private readonly leaveService: LeaveService) {}

  // ════════════ USER ════════════
  @UseGuards(AuthGuard)
  @Post()
  public async requestLeave(
    @AuthUser('userId') userId: string,
    @Body() input: CreateLeaveInput,
  ) {
    console.log('POST: requestLeave');
    return await this.leaveService.requestLeave(userId, input);
  }

  @UseGuards(AuthGuard)
  @Get('me')
  public async getMyLeaves(@AuthUser('userId') userId: string) {
    console.log('GET: getMyLeaves');
    return await this.leaveService.getMyLeaves(userId);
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
}
