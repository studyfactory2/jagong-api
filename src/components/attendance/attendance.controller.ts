import {
  Controller,
  Post,
  Get,
  Body,
  Query,
  UseGuards,
  HttpCode,
} from '@nestjs/common';
import { AttendanceService } from './attendance.service';
import { MembershipGuard } from '../auth/guards/membership.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import {
  MarkAttendanceInput,
  UndoPresentAttendanceInput,
  GetAttendanceInput,
  GetMyAttendanceInput,
} from '../../libs/dto/attendance/attendance.input';
import type { JwtPayload } from '../../libs/dto/user/user';

@Controller('attendance')
export class AttendanceController {
  constructor(private readonly attendanceService: AttendanceService) {}

  /** STUDENT **/
  @UseGuards(MembershipGuard)
  @Get('me')
  public async getMyAttendance(
    @AuthUser('userId') userId: string,
    @Query() input: GetMyAttendanceInput,
  ) {
    console.log('GET: getMyAttendance');
    return await this.attendanceService.getMyAttendance(userId, input);
  }

  /** ADMIN / STAFF **/
  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('mark')
  public async markAttendance(
    @AuthUser() authUser: JwtPayload,
    @Body() input: MarkAttendanceInput,
  ) {
    console.log('POST: markAttendance');
    return await this.attendanceService.markAttendance(input, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get()
  public async getAttendance(
    @AuthUser() authUser: JwtPayload,
    @Query() input: GetAttendanceInput,
  ) {
    console.log('GET: getAttendance');
    return await this.attendanceService.getAttendance(input, authUser);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('undo-present')
  @HttpCode(200)
  public undoPresent(
    @AuthUser() authUser: JwtPayload,
    @Body() input: UndoPresentAttendanceInput,
  ) {
    return this.attendanceService.undoPresent(input, authUser);
  }
}
