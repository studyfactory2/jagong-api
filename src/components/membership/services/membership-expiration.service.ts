import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { MemberStatus } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import {
  addSeoulDays,
  SEOUL_TIME_ZONE,
  startOfSeoulDay,
} from '../../../libs/seoul-time';
import { EventsGateway } from '../../realtime/events.gateway';

@Injectable()
export class MembershipExpirationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
  ) {}

  @Cron('0 9 * * *', { timeZone: SEOUL_TIME_ZONE })
  public async notifyExpiring() {
    console.log('cron: notify expiring memberships');
    for (const d of [5, 3, 1, 0]) {
      const membershipEndStart = addSeoulDays(startOfSeoulDay(), d + 1);
      const membershipEndEnd = addSeoulDays(membershipEndStart, 1);

      const users = await this.prisma.user.findMany({
        where: {
          membershipEnd: { gte: membershipEndStart, lt: membershipEndEnd },
          isActive: true,
          memberStatus: MemberStatus.ACTIVE,
        },
        select: { id: true },
      });

      for (const user of users) {
        const body =
          d === 0
            ? '오늘 멤버십이 만료됩니다. 연장하기를 눌러 결제해 주세요.'
            : d === 5
              ? '재등록 기간이 시작되었어요. 만료 5일 전입니다.'
              : `${d}일 후 멤버십이 만료됩니다. 연장을 잊지 마세요.`;

        const notification = await this.prisma.notification.create({
          data: {
            userId: user.id,
            title: '멤버십 만료 안내',
            body,
            type: 'MEMBERSHIP',
          },
        });
        this.events.emitToUser(user.id, 'notification', notification);
      }
    }
  }
}
