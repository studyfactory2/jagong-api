import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MembershipGrantType } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { runSerializableTransaction } from '../../database/serializable-transaction';
import { GrantFreeTrialInput } from '../../libs/dto/membership/membership.input';
import { setMembershipWindow } from './membership-window';

@Injectable()
export class FreeTrialService {
  constructor(private readonly prisma: PrismaService) {}

  public async grantFreeTrial(grantedById: string, input: GrantFreeTrialInput) {
    const selectedStart = input.startDate
      ? this.parseDateOnly(input.startDate)
      : this.startOfDay(new Date());

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: input.userId },
          select: { id: true, startDate: true, membershipEnd: true },
        });
        if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');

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
          hasLaterMembershipEnd && user.startDate
            ? user.startDate
            : periodStart;

        const grant = await tx.membershipGrant.create({
          data: {
            userId: input.userId,
            type: MembershipGrantType.TRIAL,
            days: input.days,
            periodStart,
            periodEnd,
            adminMemo: input.adminMemo ?? null,
            grantedById,
          },
        });

        await setMembershipWindow(tx, input.userId, userStartDate, periodEnd);

        return grant;
      },
      '체험권 처리 중 이용기간이 변경되었습니다. 다시 시도해 주세요.',
    );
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
