import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { NoticeService } from './notice.service';
import { AuthGuard } from '../auth/guards/auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import {
  CreateNoticeInput,
  CreateNotificationInput,
} from '../../libs/dto/notice/notice.input';

@Controller('notices')
export class NoticeController {
  constructor(private readonly noticeService: NoticeService) {}

  /** BROADCAST **/

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post()
  public async createNotice(
    @AuthUser('userId') userId: string,
    @Body() input: CreateNoticeInput,
  ) {
    console.log('POST: createNotice');
    return await this.noticeService.createNotice(userId, input);
  }

  @UseGuards(AuthGuard)
  @Get()
  public async getNotices() {
    console.log('GET: getNotices');
    return await this.noticeService.getNotices();
  }

  @UseGuards(AuthGuard)
  @Get('latest')
  public async getLatestNotice() {
    console.log('GET: getLatestNotice');
    return await this.noticeService.getLatestNotice();
  }

  /** ALARM - TARGETED **/

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('notify/:userId')
  public async sendNotification(
    @Param('userId') userId: string,
    @Body() input: CreateNotificationInput,
  ) {
    console.log('POST: sendNotification');
    return await this.noticeService.sendNotification(userId, input);
  }

  @UseGuards(AuthGuard)
  @Get('notify/me')
  public async getMyNotifications(@AuthUser('userId') userId: string) {
    console.log('GET: getMyNotifications');
    return await this.noticeService.getMyNotifications(userId);
  }

  @UseGuards(AuthGuard)
  @Post('notify/read/:id')
  public async markRead(
    @AuthUser('userId') userId: string,
    @Param('id') id: string,
  ) {
    console.log('POST: markRead');
    return await this.noticeService.markRead(userId, id);
  }
}
