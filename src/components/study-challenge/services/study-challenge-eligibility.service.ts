import { ConflictException, Injectable } from '@nestjs/common';
import {
  MembershipGrantType,
  PaymentKind,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { startOfSeoulDay } from '../../../libs/seoul-time';

export type StudyChallengeEligibleAccess = {
  kind: 'PAYMENT' | 'REWARD';
  id: string;
  periodEnd: Date;
};

type StudyChallengeEligibilitySnapshot = {
  eligibilityPaymentId: string | null;
  eligibilityGrantId: string | null;
};

@Injectable()
export class StudyChallengeEligibilityService {
  public async findEligibleAccess(
    tx: Prisma.TransactionClient,
    userId: string,
    startsAt: Date,
    existing: StudyChallengeEligibilitySnapshot | null,
  ): Promise<StudyChallengeEligibleAccess | null> {
    if (existing?.eligibilityPaymentId && existing.eligibilityGrantId) {
      throw new ConflictException(
        '공부 도전의 이용권 출처 정보가 올바르지 않습니다.',
      );
    }

    if (existing?.eligibilityPaymentId) {
      const payment = await tx.payment.findFirst({
        where: {
          id: existing.eligibilityPaymentId,
          userId,
          kind: PaymentKind.MEMBERSHIP,
          status: PaymentStatus.PAID,
          periodStart: { not: null },
          periodEnd: { not: null },
        },
        select: { id: true, periodStart: true, periodEnd: true },
      });
      if (payment?.periodStart && payment.periodEnd) {
        return this.toEligibleAccess(
          'PAYMENT',
          payment.id,
          payment.periodStart,
          payment.periodEnd,
          startsAt,
        );
      }
      return null;
    }

    if (existing?.eligibilityGrantId) {
      const grant = await tx.membershipGrant.findFirst({
        where: {
          id: existing.eligibilityGrantId,
          userId,
          type: MembershipGrantType.CHALLENGE_REWARD,
          cancelledAt: null,
        },
        select: { id: true, periodStart: true, periodEnd: true },
      });
      if (grant) {
        return this.toEligibleAccess(
          'REWARD',
          grant.id,
          grant.periodStart,
          grant.periodEnd,
          startsAt,
        );
      }
      return null;
    }

    if (existing) {
      throw new ConflictException('공부 도전의 이용권 출처 정보가 없습니다.');
    }

    const [payments, rewards] = await Promise.all([
      tx.payment.findMany({
        where: {
          userId,
          kind: PaymentKind.MEMBERSHIP,
          status: PaymentStatus.PAID,
          periodStart: { not: null },
          periodEnd: { not: null },
        },
        select: {
          id: true,
          planMonths: true,
          periodStart: true,
          periodEnd: true,
          _count: {
            select: {
              studyChallenges: {
                where: { confirmedAt: { not: null } },
              },
            },
          },
        },
      }),
      tx.membershipGrant.findMany({
        where: {
          userId,
          type: MembershipGrantType.CHALLENGE_REWARD,
          cancelledAt: null,
          eligibleStudyChallenge: null,
        },
        select: { id: true, periodStart: true, periodEnd: true },
      }),
    ]);

    const paid = payments
      .flatMap((payment) => {
        if (!payment.periodStart || !payment.periodEnd) return [];
        if (payment.planMonths === null || payment.planMonths < 1) return [];
        if (payment._count.studyChallenges >= payment.planMonths) return [];
        const access = this.toEligibleAccess(
          'PAYMENT',
          payment.id,
          payment.periodStart,
          payment.periodEnd,
          startsAt,
        );
        return access ? [access] : [];
      })
      .sort((a, b) => b.periodEnd.getTime() - a.periodEnd.getTime())[0];
    if (paid) {
      return { kind: 'PAYMENT', id: paid.id, periodEnd: paid.periodEnd };
    }

    const reward = rewards
      .flatMap((grant) => {
        const access = this.toEligibleAccess(
          'REWARD',
          grant.id,
          grant.periodStart,
          grant.periodEnd,
          startsAt,
        );
        return access ? [access] : [];
      })
      .sort((a, b) => b.periodEnd.getTime() - a.periodEnd.getTime())[0];
    if (!reward) return null;

    return { kind: 'REWARD', id: reward.id, periodEnd: reward.periodEnd };
  }

  public eligibilityData(eligibleAccess: StudyChallengeEligibleAccess): {
    eligibilityPaymentId: string | null;
    eligibilityGrantId: string | null;
  } {
    return eligibleAccess.kind === 'PAYMENT'
      ? {
          eligibilityPaymentId: eligibleAccess.id,
          eligibilityGrantId: null,
        }
      : {
          eligibilityPaymentId: null,
          eligibilityGrantId: eligibleAccess.id,
        };
  }

  private toEligibleAccess(
    kind: StudyChallengeEligibleAccess['kind'],
    id: string,
    periodStartValue: Date,
    periodEndValue: Date,
    startsAt: Date,
  ): StudyChallengeEligibleAccess | null {
    const periodStart = startOfSeoulDay(periodStartValue);
    const periodEnd = startOfSeoulDay(periodEndValue);
    if (periodStart > startsAt || startsAt >= periodEnd) return null;
    return { kind, id, periodEnd };
  }
}
