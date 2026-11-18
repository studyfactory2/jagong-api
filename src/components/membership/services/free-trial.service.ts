import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MembershipGrantPurpose, MembershipGrantType } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { GrantFreeTrialInput } from '../../../libs/dto/membership/membership.input';
import {
  addSeoulDays,
  parseSeoulDateOnly,
  startOfSeoulDay,
} from '../../../libs/seoul-time';
import { CamSessionService } from '../../cam-session/cam-session.service';
import { setMembershipWindow } from '../domain/membership-window';

@Injectable()
export class FreeTrialService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly camSessions: CamSessionService,
  ) {}

  public async grantFreeTrial(grantedById: string, input: GrantFreeTrialInput) {
    // Defend direct service calls too; null must not opt into the legacy default.
    if (
      input.purpose !== undefined &&
      input.purpose !== MembershipGrantPurpose.UNCLASSIFIED &&
      input.purpose !== MembershipGrantPurpose.PROMOTIONAL
    ) {
      throw new BadRequestException(
        '무료 이용권 구분은 UNCLASSIFIED 또는 PROMOTIONAL이어야 합니다.',
      );
    }
    const purpose = input.purpose ?? MembershipGrantPurpose.UNCLASSIFIED;
    const selectedStart = input.startDate
      ? this.parseDateOnly(input.startDate)
      : startOfSeoulDay();

    const grant = await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: input.userId },
          select: { id: true, startDate: true, membershipEnd: true },
        });
        if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');

        const membershipEnd = user.membershipEnd
          ? startOfSeoulDay(user.membershipEnd)
          : null;
        const startDate = user.startDate
          ? startOfSeoulDay(user.startDate)
          : null;
        const hasLaterMembershipEnd = Boolean(
          membershipEnd && membershipEnd.getTime() > selectedStart.getTime(),
        );
        const periodStart =
          hasLaterMembershipEnd && membershipEnd
            ? membershipEnd
            : selectedStart;
        const periodEnd = addSeoulDays(periodStart, input.days);
        const userStartDate =
          hasLaterMembershipEnd && startDate ? startDate : periodStart;

        const grant = await tx.membershipGrant.create({
          data: {
            userId: input.userId,
            type: MembershipGrantType.TRIAL,
            purpose,
            days: input.days,
            periodStart,
            periodEnd,
            // Actual scheduled dates, not the requested start or inferred history.
            originalPeriodStart: periodStart,
            originalPeriodEnd: periodEnd,
            originalPeriodCapturedAt: new Date(),
            adminMemo: input.adminMemo ?? null,
            grantedById,
          },
        });

        await setMembershipWindow(tx, input.userId, userStartDate, periodEnd);

        return grant;
      },
      '체험권 처리 중 이용기간이 변경되었습니다. 다시 시도해 주세요.',
    );

    if (selectedStart > new Date()) {
      await this.camSessions.reconcileUserPreviewAccess(input.userId);
    }
    return grant;
  }

  private parseDateOnly(value: string): Date {
    const start = parseSeoulDateOnly(value);
    if (!start) {
      throw new BadRequestException('시작일 형식이 올바르지 않습니다.');
    }

    return start;
  }
}
