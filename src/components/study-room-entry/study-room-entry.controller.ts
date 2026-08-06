import { Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { MembershipGuard } from '../auth/guards/membership.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import type { JwtPayload } from '../../libs/dto/user/user';
import { StudyRoomEntryService } from './study-room-entry.service';

@Controller('study-room-entry')
export class StudyRoomEntryController {
  constructor(private readonly studyRoomEntryService: StudyRoomEntryService) {}

  @UseGuards(MembershipGuard)
  @Get('me')
  public async getMyAccess(@AuthUser('userId') userId: string) {
    console.log('GET: getMyStudyRoomEntryAccess');
    return await this.studyRoomEntryService.getMyAccess(userId);
  }

  @Roles(Role.ADMIN)
  @UseGuards(RolesGuard)
  @Post('members/:id/grant')
  public async grantCurrentStudyWindow(
    @AuthUser() authUser: JwtPayload,
    @Param('id') userId: string,
  ) {
    console.log('POST: grantStudyRoomEntry');
    return await this.studyRoomEntryService.grantCurrentStudyWindow(
      userId,
      authUser.userId,
    );
  }
}
