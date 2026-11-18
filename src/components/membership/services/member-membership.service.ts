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
import {
  CheckoutInput,
  ConfirmPaymentInput,
} from '../../../libs/dto/membership/membership.input';
import { DAY_MS, PLANS } from '../../../libs/dto/membership/plans';
import { startOfSeoulDay } from '../../../libs/seoul-time';
import { StorageService } from '../../storage/storage.service';
import {
  assertPaymentPriceConfirmation,
  createPaymentPricing,
} from '../domain/membership-pricing';
import { PaymentConfirmationService } from './payment-confirmation.service';
import { PaymentGatewayService } from '../payments-gateway.service';
import { assertMembershipPayment } from '../domain/payment-kind';

@Injectable()
export class MemberMembershipService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pg: PaymentGatewayService,
    private readonly paymentConfirmation: PaymentConfirmationService,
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

  public async checkout(userId: string, input: CheckoutInput) {
    console.log('checkout');
    const plan = PLANS[input.planMonths];
    if (!plan) throw new BadRequestException('유효하지 않은 플랜입니다.');
    const pricing = createPaymentPricing(plan);
    assertPaymentPriceConfirmation(pricing.amount, input.expectedAmount);

    const payment = await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        // Coordinate new orders with the capture/review decision. Existing issued
        // orders may still settle; their received funds must also be reconciled.
        await fenceMemberActivity(tx, userId);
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
            method: 'CARD',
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

  public async confirmPayment(userId: string, input: ConfirmPaymentInput) {
    console.log('confirm payment');
    const payment = await this.prisma.payment.findUnique({
      where: { id: input.paymentId },
    });
    if (!payment || payment.userId !== userId) {
      throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
    }
    assertMembershipPayment(payment);
    if (payment.status === 'PAID') {
      return await this.memberPaymentResult(payment);
    }
    if (payment.status !== 'PENDING') {
      throw new BadRequestException('승인 가능한 결제가 아닙니다.');
    }

    const verified = await this.pg.verify({
      pgKey: input.pgKey,
      orderId: payment.id,
      amount: payment.amount,
    });
    if (!verified.ok || verified.stub) {
      throw new BadRequestException('결제 승인에 실패했습니다.');
    }

    // A linked consultation quote keeps its reserved dates even after the
    // applicant becomes a member. Never reinterpret it as a direct purchase.
    const updated = payment.consultationId
      ? await this.paymentConfirmation.applyVerifiedConsultationPayment(
          payment,
          verified,
          input.pgKey,
        )
      : await this.paymentConfirmation.applyVerifiedMemberPayment(
          payment,
          verified,
        );
    return await this.memberPaymentResult(updated);
  }

  private async memberPaymentResult(payment: {
    id: string;
    kind: PaymentKind;
    planMonths: number | null;
    amount: number;
    baseAmount: number | null;
    extraAmount: number | null;
    status: PaymentStatus;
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
