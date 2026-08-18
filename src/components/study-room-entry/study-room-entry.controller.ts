import { Controller, Get, UseGuards } from '@nestjs/common';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { MembershipGuard } from '../auth/guards/membership.guard';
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
}
