import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PaymentKind, PaymentStatus } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { fenceMemberActivity } from '../../../database/member-activity-fence';
import { MemberTransferInput } from '../../../libs/dto/membership/membership.input';
import { DAY_MS, PLANS } from '../../../libs/dto/membership/plans';
import { startOfSeoulDay } from '../../../libs/seoul-time';
import { StorageService } from '../../storage/storage.service';
import {
  assertPaymentPriceConfirmation,
  createPaymentPricing,
} from '../domain/membership-pricing';
import { assertMembershipPayment } from '../domain/payment-kind';

@Injectable()
export class MemberMembershipService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  public async getPlans() {
    console.log('get plans');
    return await Promise.resolve(Object.values(PLANS));
  }

  public async getMyMembership(userId: string) {
    console.log('get my membership');
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { startDate: true, membershipEnd: true },
    });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');

    const now = new Date();
    const start = user.startDate ? startOfSeoulDay(user.startDate) : null;
    const end = user.membershipEnd ? startOfSeoulDay(user.membershipEnd) : null;
    const daysLeft = end
      ? Math.max(0, Math.ceil((end.getTime() - now.getTime()) / DAY_MS))
      : null;
    const active = Boolean(
      start &&
      end &&
      start.getTime() <= now.getTime() &&
      end.getTime() > now.getTime(),
    );

    return {
      startDate: start,
      membershipEnd: end,
      daysLeft,
      active,
      reEnrollPeriod: daysLeft !== null && daysLeft <= 5 && daysLeft >= 0,
    };
  }

  public async getMyPayments(userId: string) {
    console.log('get my payments');
    const payments = await this.prisma.payment.findMany({
      where: { userId },
      select: {
        id: true,
        kind: true,
        planMonths: true,
        amount: true,
        baseAmount: true,
        extraAmount: true,
        status: true,
        method: true,
        depositorName: true,
        receiptUrl: true,
        reviewRequiredAt: true,
        periodStart: true,
        periodEnd: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
    return await Promise.all(
      payments.map((payment) => this.memberPaymentResult(payment)),
    );
  }

  public async requestTransfer(userId: string, input: MemberTransferInput) {
    const plan = PLANS[input.planMonths];
    if (!plan) throw new BadRequestException('유효하지 않은 플랜입니다.');
    const pricing = createPaymentPricing(plan);
    assertPaymentPriceConfirmation(pricing.amount, input.expectedAmount);

    const payment = await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        const pending = await tx.payment.findFirst({
          where: {
            userId,
            kind: 'MEMBERSHIP',
            method: 'TRANSFER',
            status: 'PENDING',
            consultationId: null,
          },
        });
        if (pending) {
          if (
            pending.planMonths === plan.months &&
            pending.amount === pricing.amount &&
            pending.depositorName === input.depositorName.trim()
          )
            return pending;
          throw new ConflictException(
            '이미 접수된 송금 요청이 있습니다. 관리자에게 문의해주세요.',
          );
        }
        const review = await tx.payment.findFirst({
          where: {
            userId,
            kind: PaymentKind.MEMBERSHIP,
            status: 'PAID',
            consultationId: null,
            manualRequestId: null,
            reviewRequiredAt: { not: null },
          },
          select: { id: true },
        });
        if (review) {
          throw new ConflictException({
            code: 'MEMBERSHIP_PAYMENT_REVIEW_REQUIRED',
            paymentId: review.id,
            message:
              '이미 확인된 결제의 이용기간을 관리자가 확인 중입니다. 다시 결제하지 말고 관리자에게 문의해주세요.',
          });
        }
        return await tx.payment.create({
          data: {
            userId,
            kind: PaymentKind.MEMBERSHIP,
            planMonths: plan.months,
            ...pricing,
            method: 'TRANSFER',
            depositorName: input.depositorName.trim(),
            status: 'PENDING',
          },
        });
      },
      '결제 상태가 변경되었습니다. 결제 내역을 다시 확인해주세요.',
    );
    assertMembershipPayment(payment);

    return {
      paymentId: payment.id,
      amount: payment.amount,
      planMonths: payment.planMonths,
    };
  }

  private async memberPaymentResult(payment: {
    id: string;
    kind: PaymentKind;
    planMonths: number | null;
    amount: number;
    baseAmount: number | null;
    extraAmount: number | null;
    status: PaymentStatus;
    method: string | null;
    depositorName: string | null;
    receiptUrl: string | null;
    reviewRequiredAt: Date | null;
    periodStart: Date | null;
    periodEnd: Date | null;
    createdAt: Date;
  }) {
    let receiptSignedUrl: string | null = null;
    if (payment.receiptUrl?.startsWith('http')) {
      receiptSignedUrl = payment.receiptUrl;
    } else if (payment.receiptUrl) {
      try {
        receiptSignedUrl = await this.storage.signedUrl(payment.receiptUrl);
      } catch (error) {
        console.error(
          `[Membership] failed to sign member receipt for ${payment.id}`,
          error,
        );
      }
    }

    return {
      id: payment.id,
      kind: payment.kind,
      planMonths: payment.planMonths,
      amount: payment.amount,
      baseAmount: payment.baseAmount,
      extraAmount: payment.extraAmount,
      status: payment.status,
      transferCancelled:
        payment.method === 'TRANSFER' &&
        !!payment.depositorName &&
        payment.status === 'CANCELLED',
      transferRequested:
        payment.method === 'TRANSFER' &&
        !!payment.depositorName &&
        payment.status === 'PENDING',
      createdAt: payment.createdAt,
      receiptSignedUrl,
      reviewRequiredAt: payment.reviewRequiredAt,
      periodStart: payment.periodStart,
      periodEnd: payment.periodEnd,
      servicePeriodStatus:
        payment.kind === PaymentKind.AMOUNT_ONLY
          ? 'NOT_APPLICABLE'
          : payment.status === 'PAID' &&
              payment.reviewRequiredAt &&
              !payment.periodStart &&
              !payment.periodEnd
            ? 'REVIEW_REQUIRED'
            : payment.periodStart && payment.periodEnd
              ? 'ASSIGNED'
              : 'NOT_ASSIGNED',
      message:
        payment.status === 'PAID' &&
        payment.reviewRequiredAt &&
        !payment.periodStart &&
        !payment.periodEnd
          ? '결제는 확인되었으며 이용기간은 관리자 확인 중입니다. 기존 이용기간은 변경되지 않았습니다. 다시 결제하지 말고 관리자에게 문의해주세요.'
          : null,
    };
  }
}
