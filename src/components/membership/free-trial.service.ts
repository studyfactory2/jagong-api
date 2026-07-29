import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MembershipGrantType } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { GrantFreeTrialInput } from '../../libs/dto/membership/membership.input';

@Injectable()
export class FreeTrialService {
  constructor(private readonly prisma: PrismaService) {}

  public async grantFreeTrial(grantedById: string, input: GrantFreeTrialInput) {
    const user = await this.prisma.user.findUnique({
      where: { id: input.userId },
      select: { id: true, startDate: true, membershipEnd: true },
    });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');

    const selectedStart = input.startDate
      ? this.parseDateOnly(input.startDate)
      : this.startOfDay(new Date());

    const hasLaterMembershipEnd = Boolean(
      user.membershipEnd &&
      user.membershipEnd.getTime() > selectedStart.getTime(),
    );
    const periodStart =
      hasLaterMembershipEnd && user.membershipEnd
        ? user.membershipEnd
        : selectedStart;
    const periodEnd = this.addDays(periodStart, input.days);
    const userStartDate =
      hasLaterMembershipEnd && user.startDate ? user.startDate : periodStart;

    const [grant] = await this.prisma.$transaction([
      this.prisma.membershipGrant.create({
        data: {
          userId: input.userId,
          type: MembershipGrantType.TRIAL,
          days: input.days,
          periodStart,
          periodEnd,
          adminMemo: input.adminMemo ?? null,
          grantedById,
        },
      }),
      this.prisma.user.update({
        where: { id: input.userId },
        data: { startDate: { set: userStartDate }, membershipEnd: periodEnd },
      }),
    ]);

    return grant;
  }

  private parseDateOnly(value: string): Date {
    const datePart = value.slice(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart);
    if (!match) {
      throw new BadRequestException('시작일 형식이 올바르지 않습니다.');
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const start = new Date(year, month - 1, day);
    if (
      Number.isNaN(start.getTime()) ||
      start.getFullYear() !== year ||
      start.getMonth() !== month - 1 ||
      start.getDate() !== day
    ) {
      throw new BadRequestException('시작일 형식이 올바르지 않습니다.');
    }

    return this.startOfDay(start);
  }

  private addDays(date: Date, days: number): Date {
    const d = new Date(date);
    d.setDate(d.getDate() + days);
    return this.startOfDay(d);
  }

  private startOfDay(date: Date): Date {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    return d;
  }
}
