import {
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PaymentKind } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import {
  TransferInput,
  MemberTransferInput,
  ConsultationCheckoutInput,
  ReplaceConsultationCheckoutInput,
} from '../../../libs/dto/membership/membership.input';
import { PLANS } from '../../../libs/dto/membership/plans';
import {
  addSeoulDays,
  addSeoulMonths,
  startOfSeoulDay,
} from '../../../libs/seoul-time';
import {
  PAID_SUCCESS_VISIBILITY_MS,
  PENDING_CHECKOUT_TTL_MS,
} from '../domain/membership-checkout.constants';
import { parseMembershipDateOnly } from '../domain/membership-date';
import {
  assertPaymentPriceConfirmation,
  createPaymentPricing,
  normalizePaymentDiscount,
} from '../domain/membership-pricing';
import { resolvePaymentReplayPeriod } from '../domain/payment-period-replay';
import { assertMembershipPayment } from '../domain/payment-kind';

type RateLimitEntry = { count: number; resetAt: number };

@Injectable()
export class ConsultationCheckoutService {
  private readonly publicCheckoutReads = new Map<string, RateLimitEntry>();
  private readonly publicCheckoutConfirms = new Map<string, RateLimitEntry>();
  private readonly unavailablePublicCheckoutMessage =
    '사용할 수 없거나 만료된 결제 링크입니다. 관리자에게 새 링크를 요청해주세요.';

  constructor(private readonly prisma: PrismaService) {}

  public async getPublicCheckout(paymentId: string, clientKey = 'unknown') {
    console.log('get public checkout');
    this.assertRateLimit(
      this.publicCheckoutReads,
      `read:${clientKey}:${paymentId}`,
      60,
      15 * 60 * 1000,
      '요청이 너무 많습니다. 잠시 후 다시 시도해주세요.',
    );

    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        consultation: {
          select: {
            id: true,
            name: true,
            phone: true,
            desiredDate: true,
            timeSlot: true,
            consultType: true,
          },
        },
      },
    });

    if (
      !payment ||
      payment.kind !== PaymentKind.MEMBERSHIP ||
      !payment.consultationId ||
      !payment.consultation
    ) {
      throw this.publicCheckoutUnavailable();
    }

    assertMembershipPayment(payment);
    this.assertPublicCheckoutVisible(payment);

    return {
      id: payment.id,
      planMonths: payment.planMonths,
      amount: payment.amount,
      transferRequested:
        payment.method === 'TRANSFER' && !!payment.depositorName,
      status: payment.status,
      periodStart: payment.periodStart,
      periodEnd: payment.periodEnd,
      consultation: {
        name: this.maskName(payment.consultation.name),
        phoneLast4: this.phoneLast4(payment.consultation.phone),
        desiredDate: payment.consultation.desiredDate,
        timeSlot: payment.consultation.timeSlot,
        consultType: payment.consultation.consultType,
      },
    };
  }

  async requestImmediateTransfer(
    consultationId: string,
    input: MemberTransferInput,
    clientKey: string,
  ) {
    this.assertRateLimit(
      this.publicCheckoutConfirms,
      clientKey,
      15,
      900000,
      '잠시 후 다시 시도해주세요.',
    );
    const plan = PLANS[input.planMonths];
    if (!plan) throw new BadRequestException('이용권을 확인해주세요.');
    const pricing = createPaymentPricing(plan);
    assertPaymentPriceConfirmation(pricing.amount, input.expectedAmount);
    return runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const guest = await tx.consultation.findFirst({
          where: {
            id: consultationId,
            consultType: 'IMMEDIATE',
            status: { in: ['PENDING', 'CONFIRMED'] },
            userId: null,
            createdAt: { gte: new Date(Date.now() - PENDING_CHECKOUT_TTL_MS) },
          },
        });
        if (!guest) throw this.publicCheckoutUnavailable();
        const existing = await tx.payment.findFirst({
          where: {
            consultationId,
            kind: 'MEMBERSHIP',
            status: { in: ['PAID', 'PENDING'] },
          },
        });
        if (existing) {
          if (
            existing.status === 'PENDING' &&
            existing.method === 'TRANSFER' &&
            existing.depositorName === input.depositorName.trim() &&
            existing.planMonths === plan.months &&
            existing.amount === pricing.amount
          )
            return { paymentId: existing.id };
          throw new ConflictException(
            '기존 결제 요청이 있습니다. 관리자에게 문의해주세요.',
          );
        }
        const payment = await tx.payment.create({
          data: {
            consultationId,
            kind: 'MEMBERSHIP',
            method: 'TRANSFER',
            status: 'PENDING',
            depositorName: input.depositorName.trim(),
            planMonths: plan.months,
            ...pricing,
          },
        });
        return { paymentId: payment.id };
      },
      '송금 요청 상태를 다시 확인해주세요.',
    );
  }

  async requestTransfer(id: string, input: TransferInput, clientKey: string) {
    this.assertRateLimit(
      this.publicCheckoutConfirms,
      clientKey,
      15,
      900000,
      '잠시 후 다시 시도해주세요.',
    );
    return runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const payment = await tx.payment.findUnique({ where: { id } });
        if (
          !payment?.consultationId ||
          payment.kind !== 'MEMBERSHIP' ||
          payment.status !== 'PENDING' ||
          payment.supersededById ||
          payment.pgTxId
        )
          throw this.publicCheckoutUnavailable();
        this.assertPublicCheckoutVisible(payment);
        assertPaymentPriceConfirmation(payment.amount, input.expectedAmount);
        if (!payment.depositorName) {
          const result = await tx.payment.updateMany({
            where: {
              id,
              status: 'PENDING',
              depositorName: null,
              supersededById: null,
            },
            data: {
              method: 'TRANSFER',
              depositorName: input.depositorName.trim(),
            },
          });
          if (result.count !== 1) throw this.publicCheckoutUnavailable();
        }
        return { paymentId: id };
      },
      '송금 요청 상태를 다시 확인해주세요.',
    );
  }

  public async createConsultationCheckout(
    adminId: string,
    consultationId: string,
    input: ConsultationCheckoutInput,
  ) {
    console.log('create consultation checkout');
    const plan = PLANS[input.planMonths];
    if (!plan) throw new BadRequestException('유효하지 않은 플랜입니다.');
    const discount = normalizePaymentDiscount(input, adminId);

    const consultation = await this.prisma.consultation.findUnique({
      where: { id: consultationId },
      select: { id: true, name: true, phone: true },
    });
    if (!consultation) {
      throw new NotFoundException('상담 예약을 찾을 수 없습니다.');
    }

    const periodStart = parseMembershipDateOnly(input.startDate);
    const periodEnd = addSeoulMonths(periodStart, plan.months);
    const checkoutIssuedAt = new Date();
    const checkoutExpiresAt = new Date(
      checkoutIssuedAt.getTime() + PENDING_CHECKOUT_TTL_MS,
    );

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const paid = await tx.payment.findFirst({
          where: {
            consultationId,
            kind: PaymentKind.MEMBERSHIP,
            status: 'PAID',
          },
          orderBy: { createdAt: 'desc' },
        });
        if (paid) {
          throw new BadRequestException('이미 결제 완료된 상담입니다.');
        }

        const pending = await tx.payment.findFirst({
          where: {
            consultationId,
            kind: PaymentKind.MEMBERSHIP,
            status: 'PENDING',
            supersededById: null,
          },
          orderBy: { createdAt: 'desc' },
        });

        let payment;
        if (pending) {
          if (pending.depositorName)
            throw new ConflictException('이미 송금 확인을 요청한 상담입니다.');
          this.assertSameConsultationCheckoutTerms(pending, {
            planMonths: plan.months,
            ...discount,
            periodStart,
            periodEnd,
          });
          assertPaymentPriceConfirmation(pending.amount, input.expectedAmount);
          this.assertCheckoutCanBeReissued(periodStart);

          const refreshed = await tx.payment.updateMany({
            where: {
              id: pending.id,
              consultationId,
              kind: PaymentKind.MEMBERSHIP,
              status: 'PENDING',
              supersededById: null,
            },
            data: { method: 'TRANSFER', checkoutIssuedAt, checkoutExpiresAt },
          });
          if (refreshed.count !== 1) {
            throw new BadRequestException(
              '결제 상태가 변경되었습니다. 결제 내역을 다시 확인해주세요.',
            );
          }

          await tx.payment.updateMany({
            where: {
              consultationId,
              kind: PaymentKind.MEMBERSHIP,
              id: { not: pending.id },
              status: 'PENDING',
            },
            data: {
              status: 'CANCELLED',
              checkoutExpiresAt: checkoutIssuedAt,
            },
          });

          payment = await tx.payment.findUnique({ where: { id: pending.id } });
          if (!payment) {
            throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
          }
        } else {
          const pricing = createPaymentPricing(plan, input, adminId);
          assertPaymentPriceConfirmation(pricing.amount, input.expectedAmount);
          this.assertCheckoutStartDateAllowed(periodStart);
          payment = await tx.payment.create({
            data: {
              consultationId,
              kind: PaymentKind.MEMBERSHIP,
              planMonths: plan.months,
              ...pricing,
              method: 'TRANSFER',
              status: 'PENDING',
              periodStart,
              periodEnd,
              checkoutIssuedAt,
              checkoutExpiresAt,
            },
          });
        }
        assertMembershipPayment(payment);

        return {
          paymentId: payment.id,
          standardAmount: payment.amount + payment.discountAmount,
          discountAmount: payment.discountAmount,
          amount: payment.amount,
          planMonths: payment.planMonths,
          periodStart: payment.periodStart,
          periodEnd: payment.periodEnd,
          checkoutIssuedAt: payment.checkoutIssuedAt,
          checkoutExpiresAt: payment.checkoutExpiresAt,
          consultation,
        };
      },
      '결제링크 발급 중 상태가 변경되었습니다. 다시 시도해주세요.',
    );
  }

  public async replaceConsultationCheckout(
    adminId: string,
    consultationId: string,
    input: ReplaceConsultationCheckoutInput,
  ) {
    console.log('replace consultation checkout');
    const plan = PLANS[input.planMonths];
    if (!plan) throw new BadRequestException('유효하지 않은 플랜입니다.');
    const discount = normalizePaymentDiscount(input, adminId);

    const consultation = await this.prisma.consultation.findUnique({
      where: { id: consultationId },
      select: { id: true, name: true, phone: true },
    });
    if (!consultation) {
      throw new NotFoundException('상담 예약을 찾을 수 없습니다.');
    }

    const periodStart = parseMembershipDateOnly(input.startDate);
    const periodEnd = addSeoulMonths(periodStart, plan.months);
    const checkoutIssuedAt = new Date();
    const checkoutExpiresAt = new Date(
      checkoutIssuedAt.getTime() + PENDING_CHECKOUT_TTL_MS,
    );

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const target = await tx.payment.findFirst({
          where: {
            id: input.paymentId,
            consultationId,
            kind: PaymentKind.MEMBERSHIP,
          },
        });
        if (!target) {
          throw new NotFoundException('교체할 결제링크를 찾을 수 없습니다.');
        }
        assertMembershipPayment(target);

        if (target.status === 'SUPERSEDED' && target.supersededById) {
          const existingReplacement = await tx.payment.findUnique({
            where: { id: target.supersededById },
          });
          if (
            !existingReplacement ||
            existingReplacement.kind !== PaymentKind.MEMBERSHIP ||
            existingReplacement.consultationId !== consultationId ||
            !['PENDING', 'PAID'].includes(existingReplacement.status)
          ) {
            throw new ConflictException(
              '이미 다른 결제링크로 교체되었습니다. 결제 내역을 다시 확인해주세요.',
            );
          }
          assertMembershipPayment(existingReplacement);
          const replayTerms =
            existingReplacement.status === 'PAID'
              ? {
                  ...existingReplacement,
                  ...(await resolvePaymentReplayPeriod(
                    tx,
                    existingReplacement,
                  )),
                }
              : existingReplacement;
          this.assertSameConsultationCheckoutTerms(replayTerms, {
            planMonths: plan.months,
            ...discount,
            periodStart,
            periodEnd,
          });
          assertPaymentPriceConfirmation(
            existingReplacement.amount,
            input.expectedAmount,
          );

          return {
            paymentId: existingReplacement.id,
            standardAmount:
              existingReplacement.amount + existingReplacement.discountAmount,
            discountAmount: existingReplacement.discountAmount,
            amount: existingReplacement.amount,
            planMonths: existingReplacement.planMonths,
            periodStart: existingReplacement.periodStart,
            periodEnd: existingReplacement.periodEnd,
            checkoutIssuedAt: existingReplacement.checkoutIssuedAt,
            checkoutExpiresAt: existingReplacement.checkoutExpiresAt,
            consultation,
          };
        }

        const paid = await tx.payment.findFirst({
          where: {
            consultationId,
            kind: PaymentKind.MEMBERSHIP,
            status: 'PAID',
          },
          orderBy: { createdAt: 'desc' },
        });
        if (paid) {
          throw new ConflictException('이미 결제 완료된 상담입니다.');
        }

        const latestPending = await tx.payment.findFirst({
          where: {
            consultationId,
            kind: PaymentKind.MEMBERSHIP,
            status: 'PENDING',
            supersededById: null,
          },
          orderBy: { createdAt: 'desc' },
        });
        if (
          target.depositorName ||
          target.status !== 'PENDING' ||
          target.supersededById ||
          latestPending?.id !== target.id
        ) {
          throw new ConflictException(
            '결제 상태가 변경되었습니다. 최신 결제 내역을 다시 확인해주세요.',
          );
        }

        // A replay above returns the existing link; only a new link needs this gate.
        const pricing = createPaymentPricing(plan, input, adminId);
        assertPaymentPriceConfirmation(pricing.amount, input.expectedAmount);
        this.assertCheckoutStartDateAllowed(periodStart);
        const replacement = await tx.payment.create({
          data: {
            consultationId,
            kind: PaymentKind.MEMBERSHIP,
            planMonths: plan.months,
            ...pricing,
            method: 'TRANSFER',
            status: 'PENDING',
            periodStart,
            periodEnd,
            checkoutIssuedAt,
            checkoutExpiresAt,
          },
        });
        assertMembershipPayment(replacement);

        const superseded = await tx.payment.updateMany({
          where: {
            id: target.id,
            consultationId,
            kind: PaymentKind.MEMBERSHIP,
            status: 'PENDING',
            supersededById: null,
          },
          data: {
            status: 'SUPERSEDED',
            supersededAt: checkoutIssuedAt,
            supersededById: replacement.id,
            checkoutExpiresAt: checkoutIssuedAt,
          },
        });
        if (superseded.count !== 1) {
          throw new ConflictException(
            '결제 상태가 변경되었습니다. 결제 내역을 다시 확인해주세요.',
          );
        }

        await tx.payment.updateMany({
          where: {
            consultationId,
            kind: PaymentKind.MEMBERSHIP,
            id: { notIn: [target.id, replacement.id] },
            status: 'PENDING',
          },
          data: {
            status: 'CANCELLED',
            checkoutExpiresAt: checkoutIssuedAt,
          },
        });

        return {
          paymentId: replacement.id,
          standardAmount: replacement.amount + replacement.discountAmount,
          discountAmount: replacement.discountAmount,
          amount: replacement.amount,
          planMonths: replacement.planMonths,
          periodStart: replacement.periodStart,
          periodEnd: replacement.periodEnd,
          checkoutIssuedAt: replacement.checkoutIssuedAt,
          checkoutExpiresAt: replacement.checkoutExpiresAt,
          consultation,
        };
      },
      '결제링크 교체 중 상태가 변경되었습니다. 다시 시도해주세요.',
    );
  }

  private assertSameConsultationCheckoutTerms(
    payment: {
      kind: PaymentKind;
      planMonths: number | null;
      discountAmount: number;
      discountReason: string | null;
      periodStart: Date | null;
      periodEnd: Date | null;
    },
    requested: {
      planMonths: number;
      discountAmount: number;
      discountReason: string | null;
      periodStart: Date;
      periodEnd: Date;
    },
  ): void {
    assertMembershipPayment(payment);
    const periodStart = payment.periodStart
      ? startOfSeoulDay(payment.periodStart)
      : null;
    const periodEnd = payment.periodEnd
      ? startOfSeoulDay(payment.periodEnd)
      : null;
    // Amount and refund basis belong to the saved quote, not today's catalog.
    const sameTerms =
      payment.planMonths === requested.planMonths &&
      payment.discountAmount === requested.discountAmount &&
      payment.discountReason === requested.discountReason &&
      periodStart?.getTime() === requested.periodStart.getTime() &&
      periodEnd?.getTime() === requested.periodEnd.getTime();

    if (!sameTerms) {
      throw new BadRequestException(
        '기존 결제링크와 다른 조건으로 재발급할 수 없습니다. 기존 링크의 이용권, 할인, 시작일을 확인해주세요.',
      );
    }
  }

  private assertPublicCheckoutVisible(payment: {
    status: string;
    checkoutExpiresAt: Date | null;
    paidAt: Date | null;
  }): void {
    const now = Date.now();
    if (
      payment.status === 'PENDING' &&
      !this.isPendingCheckoutExpired(payment.checkoutExpiresAt, now)
    ) {
      return;
    }
    if (
      payment.status === 'PAID' &&
      payment.paidAt &&
      now < payment.paidAt.getTime() + PAID_SUCCESS_VISIBILITY_MS
    ) {
      return;
    }

    throw this.publicCheckoutUnavailable();
  }

  private isPendingCheckoutExpired(
    checkoutExpiresAt: Date | null,
    now = Date.now(),
  ): boolean {
    return !checkoutExpiresAt || now >= checkoutExpiresAt.getTime();
  }

  private publicCheckoutUnavailable(): GoneException {
    return new GoneException(this.unavailablePublicCheckoutMessage);
  }

  private assertRateLimit(
    store: Map<string, RateLimitEntry>,
    key: string,
    limit: number,
    windowMs: number,
    message: string,
  ): void {
    const now = Date.now();
    const existing = store.get(key);
    if (!existing || existing.resetAt <= now) {
      store.set(key, { count: 1, resetAt: now + windowMs });
      this.pruneRateLimitStore(store, now);
      return;
    }

    if (existing.count >= limit) {
      throw new BadRequestException(message);
    }

    existing.count += 1;
  }

  private pruneRateLimitStore(
    store: Map<string, RateLimitEntry>,
    now: number,
  ): void {
    if (store.size < 1000) return;
    for (const [key, value] of store.entries()) {
      if (value.resetAt <= now) store.delete(key);
    }
  }

  private maskName(name: string): string {
    const value = name.trim();
    if (!value) return '고객';
    if (value.length <= 1) return value;
    if (value.length === 2) return value[0] + '*';
    return value[0] + '*'.repeat(value.length - 2) + value[value.length - 1];
  }

  private phoneLast4(phone: string | null): string | null {
    const digits = (phone ?? '').replace(/\D/g, '');
    return digits ? digits.slice(-4) : null;
  }

  private assertCheckoutStartDateAllowed(start: Date): void {
    const today = startOfSeoulDay();
    const max = addSeoulDays(today, 30);
    if (start < today) {
      throw new BadRequestException('시작일은 오늘 이후로 선택해주세요.');
    }
    if (start > max) {
      throw new BadRequestException(
        '시작일은 결제일 기준 30일 이내로 선택해주세요.',
      );
    }
  }

  private assertCheckoutCanBeReissued(start: Date): void {
    const today = startOfSeoulDay();
    if (start < today) {
      throw new ConflictException(
        '기존 시작일이 지났습니다. 새 시작일을 선택해 결제링크를 교체해주세요.',
      );
    }
    this.assertCheckoutStartDateAllowed(start);
  }
}
