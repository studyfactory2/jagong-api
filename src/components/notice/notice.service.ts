import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { EventsGateway } from '../realtime/events.gateway';
import {
  CreateNoticeInput,
  CreateNotificationInput,
} from '../../libs/dto/notice/notice.input';

@Injectable()
export class NoticeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
  ) {}

  /** BROADCAST **/

  public async createNotice(authorId: string, input: CreateNoticeInput) {
    console.log('create notice');
    const notice = await this.prisma.notice.create({
      data: {
        title: input.title,
        body: input.body,
        level: input.level ?? 'NOTICE',
        authorId,
      },
    });

    this.events.broadcast('notice', notice);
    return notice;
  }

  public async getNotices() {
    console.log('get notices');
    return await this.prisma.notice.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  public async getLatestNotice() {
    console.log('get latest notice');
    return await this.prisma.notice.findFirst({
      orderBy: { createdAt: 'desc' },
    });
  }

  /** ALARM - TARGETED **/

  public async sendNotification(
    userId: string,
    input: CreateNotificationInput,
  ) {
    console.log('send notification');
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');

    const noti = await this.prisma.notification.create({
      data: {
        userId,
        title: input.title,
        body: input.body,
        type: input.type ?? 'GENERAL',
      },
    });

    this.events.emitToUser(userId, 'notification', noti);
    return noti;
  }

  public async getMyNotifications(userId: string) {
    console.log('get my notifications');
    return await this.prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
  }

  public async markRead(userId: string, id: string) {
    console.log('mark notification read');
    const noti = await this.prisma.notification.findUnique({ where: { id } });
    if (!noti || noti.userId !== userId) {
      throw new NotFoundException('알림을 찾을 수 없습니다.');
    }
    return await this.prisma.notification.update({
      where: { id },
      data: { isRead: true },
    });
  }
}
