import {
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  MembershipGrantType,
  PaymentStatus,
  Prisma,
  StudyChallengeStatus,
} from '@prisma/client';
import { Webhook } from '@portone/server-sdk';
import type { IncomingHttpHeaders } from 'node:http';
import { PrismaService } from '../../database/prisma.service';
import { runSerializableTransaction } from '../../database/serializable-transaction';
import { EventsGateway } from '../realtime/events.gateway';
import { StorageService } from '../storage/storage.service';
import { PaymentGatewayService } from './payments-gateway.service';
import {
  PLANS,
  CURRENT_REFUND_MONTHLY_BASE,
  DAY_MS,
} from '../../libs/dto/membership/plans';
import {
  CheckoutInput,
  ConsultationCheckoutInput,
  ReplaceConsultationCheckoutInput,
  ConfirmPaymentInput,
  ManualPaymentInput,
  GetPaymentsInput,
  PortOneWebhookInput,
} from '../../libs/dto/membership/membership.input';
import { paginated, pagination } from '../../libs/dto/common/pagination';
import {
  addSeoulDays,
  addSeoulMonths,
  parseSeoulDateOnly,
  SEOUL_TIME_ZONE,
  startOfSeoulDay,
} from '../../libs/seoul-time';
import { setMembershipWindow } from './membership-window';

type UploadFile = { buffer: Buffer; mimetype: string; size: number };
type RateLimitEntry = { count: number; resetAt: number };
type GatewayVerification = Awaited<ReturnType<PaymentGatewayService['verify']>>;
type RefundCalculation = {
  amount: number;
  refundAmount: number;
  refundCharge: number;
  refundUsedDays: number;
};
type PaymentPricing = {
  amount: number;
  discountAmount: number;
  discountReason: string | null;
  discountedById: string | null;
  refundMonthlyBase: number;
};
type DiscountRequest = {
  discountAmount?: number;
  discountReason?: string;
};
type MembershipWindowSegment = {
  periodStart: Date | null;
  periodEnd: Date | null;
  createdAt: Date;
};

@Injectable()
export class MembershipService {
  private readonly publicCheckoutReads = new Map<string, RateLimitEntry>();
  private readonly publicCheckoutConfirms = new Map<string, RateLimitEntry>();
  private readonly pendingCheckoutTtlMs = 48 * 60 * 60 * 1000;
  private readonly paidSuccessVisibilityMs = 48 * 60 * 60 * 1000;
  private readonly unavailablePublicCheckoutMessage =
    '사용할 수 없거나 만료된 결제 링크입니다. 관리자에게 새 링크를 요청해주세요.';

  constructor(
    private readonly prisma: PrismaService,
    private readonly pg: PaymentGatewayService,
    private readonly events: EventsGateway,
    private readonly storage: StorageService,
  ) {}

  // ════════════ MEMBER ════════════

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
        planMonths: true,
        amount: true,
        status: true,
        receiptUrl: true,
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
    const pricing = this.paymentPricing(plan);

    const payment = await this.prisma.payment.create({
      data: {
        userId,
        planMonths: plan.months,
        ...pricing,
        method: 'CARD',
        status: 'PENDING',
      },
    });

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

    const updated = await this.applyVerifiedMemberPayment(
      payment,
      verified,
      input.pgKey,
    );
    return await this.memberPaymentResult(updated);
  }

  // ════════════ PUBLIC CHECKOUT (상담 중 결제 링크) ════════════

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

    if (!payment || !payment.consultationId || !payment.consultation) {
      throw this.publicCheckoutUnavailable();
    }

    this.assertPublicCheckoutVisible(payment);

    return {
      id: payment.id,
      planMonths: payment.planMonths,
      amount: payment.amount,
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

  public async confirmPublicPayment(
    input: ConfirmPaymentInput,
    clientKey = 'unknown',
  ) {
    console.log('confirm public payment');
    this.assertRateLimit(
      this.publicCheckoutConfirms,
      `confirm:${clientKey}:${input.paymentId}`,
      8,
      10 * 60 * 1000,
      '결제 확인 요청이 너무 많습니다. 잠시 후 다시 시도해주세요.',
    );

    const payment = await this.prisma.payment.findUnique({
      where: { id: input.paymentId },
    });
    if (!payment || !payment.consultationId) {
      throw this.publicCheckoutUnavailable();
    }
    if (payment.status === 'PAID') {
      this.assertPublicPaymentResultVisible(payment);
      return this.publicPaymentResult(payment);
    }
    const canReconcile =
      payment.status === 'PENDING' ||
      payment.status === 'SUPERSEDED' ||
      payment.status === 'CANCELLED';
    if (!canReconcile) {
      throw this.publicCheckoutUnavailable();
    }
    const checkoutInactive =
      payment.status !== 'PENDING' ||
      this.isPendingCheckoutExpired(payment.checkoutExpiresAt);

    const verified = await this.pg.verify({
      pgKey: input.pgKey,
      orderId: payment.id,
      amount: payment.amount,
    });
    if (!verified.ok || verified.stub) {
      if (checkoutInactive) throw this.publicCheckoutUnavailable();
      throw new BadRequestException('결제 승인에 실패했습니다.');
    }

    const updated = await this.applyVerifiedConsultationPayment(
      payment,
      verified,
      input.pgKey,
    );
    return this.publicPaymentResult(updated);
  }

  public async handlePortOneWebhook(
    rawBody: string,
    headers: IncomingHttpHeaders,
  ) {
    console.log('handle portone webhook');
    const payload = await this.verifyWebhook(rawBody, headers);
    const paymentId = this.extractWebhookPaymentId(payload);
    if (!paymentId) {
      return { ok: true, ignored: true, reason: 'missing_payment_id' };
    }

    if (payload.type && !payload.type.toLowerCase().includes('paid')) {
      return {
        ok: true,
        ignored: true,
        paymentId,
        reason: 'non_paid_event',
      };
    }

    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) {
      return { ok: true, ignored: true, paymentId, reason: 'unknown_payment' };
    }
    if (payment.status === 'PAID') {
      return { ok: true, paymentId, status: 'already_paid' };
    }
    const canReconcileSupersededConsultation =
      Boolean(payment.consultationId) &&
      (payment.status === 'SUPERSEDED' || payment.status === 'CANCELLED');
    if (payment.status !== 'PENDING' && !canReconcileSupersededConsultation) {
      return {
        ok: true,
        ignored: true,
        paymentId,
        reason: 'not_pending',
        status: payment.status,
      };
    }

    const verified = await this.pg.verify({
      orderId: payment.id,
      amount: payment.amount,
    });
    if (!verified.ok || verified.stub) {
      throw new BadRequestException('웹훅 결제 검증에 실패했습니다.');
    }

    if (payment.userId) {
      const updated = await this.applyVerifiedMemberPayment(payment, verified);
      return {
        ok: true,
        paymentId: updated.id,
        status: updated.status,
        kind: 'MEMBER',
      };
    }

    if (payment.consultationId) {
      const updated = await this.applyVerifiedConsultationPayment(
        payment,
        verified,
      );
      return {
        ok: true,
        paymentId: updated.id,
        status: updated.status,
        kind: 'CONSULTATION',
      };
    }

    return { ok: true, ignored: true, paymentId, reason: 'unlinked_payment' };
  }

  // ════════════ ADMIN ════════════

  public async createConsultationCheckout(
    adminId: string,
    consultationId: string,
    input: ConsultationCheckoutInput,
  ) {
    console.log('create consultation checkout');
    const plan = PLANS[input.planMonths];
    if (!plan) throw new BadRequestException('유효하지 않은 플랜입니다.');
    const pricing = this.paymentPricing(plan, input, adminId);

    const consultation = await this.prisma.consultation.findUnique({
      where: { id: consultationId },
      select: { id: true, name: true, phone: true },
    });
    if (!consultation) {
      throw new NotFoundException('상담 예약을 찾을 수 없습니다.');
    }

    const periodStart = this.parseDateOnly(input.startDate);
    const periodEnd = this.addMembershipMonths(periodStart, plan.months);
    const checkoutIssuedAt = new Date();
    const checkoutExpiresAt = new Date(
      checkoutIssuedAt.getTime() + this.pendingCheckoutTtlMs,
    );

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const paid = await tx.payment.findFirst({
          where: { consultationId, status: 'PAID' },
          orderBy: { createdAt: 'desc' },
        });
        if (paid) {
          throw new BadRequestException('이미 결제 완료된 상담입니다.');
        }

        const pending = await tx.payment.findFirst({
          where: {
            consultationId,
            status: 'PENDING',
            supersededById: null,
          },
          orderBy: { createdAt: 'desc' },
        });

        let payment;
        if (pending) {
          this.assertSameConsultationCheckoutTerms(pending, {
            planMonths: plan.months,
            ...pricing,
            periodStart,
            periodEnd,
          });
          this.assertCheckoutCanBeReissued(periodStart);

          const refreshed = await tx.payment.updateMany({
            where: {
              id: pending.id,
              consultationId,
              status: 'PENDING',
              supersededById: null,
            },
            data: { checkoutIssuedAt, checkoutExpiresAt },
          });
          if (refreshed.count !== 1) {
            throw new BadRequestException(
              '결제 상태가 변경되었습니다. 결제 내역을 다시 확인해주세요.',
            );
          }

          await tx.payment.updateMany({
            where: {
              consultationId,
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
          this.assertCheckoutStartDateAllowed(periodStart);
          payment = await tx.payment.create({
            data: {
              consultationId,
              planMonths: plan.months,
              ...pricing,
              method: 'CARD',
              status: 'PENDING',
              periodStart,
              periodEnd,
              checkoutIssuedAt,
              checkoutExpiresAt,
            },
          });
        }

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
    const pricing = this.paymentPricing(plan, input, adminId);

    const consultation = await this.prisma.consultation.findUnique({
      where: { id: consultationId },
      select: { id: true, name: true, phone: true },
    });
    if (!consultation) {
      throw new NotFoundException('상담 예약을 찾을 수 없습니다.');
    }

    const periodStart = this.parseDateOnly(input.startDate);
    this.assertCheckoutStartDateAllowed(periodStart);
    const periodEnd = this.addMembershipMonths(periodStart, plan.months);
    const checkoutIssuedAt = new Date();
    const checkoutExpiresAt = new Date(
      checkoutIssuedAt.getTime() + this.pendingCheckoutTtlMs,
    );

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const target = await tx.payment.findFirst({
          where: { id: input.paymentId, consultationId },
        });
        if (!target) {
          throw new NotFoundException('교체할 결제링크를 찾을 수 없습니다.');
        }

        if (target.status === 'SUPERSEDED' && target.supersededById) {
          const existingReplacement = await tx.payment.findUnique({
            where: { id: target.supersededById },
          });
          if (
            !existingReplacement ||
            existingReplacement.consultationId !== consultationId ||
            !['PENDING', 'PAID'].includes(existingReplacement.status)
          ) {
            throw new ConflictException(
              '이미 다른 결제링크로 교체되었습니다. 결제 내역을 다시 확인해주세요.',
            );
          }
          this.assertSameConsultationCheckoutTerms(existingReplacement, {
            planMonths: plan.months,
            ...pricing,
            periodStart,
            periodEnd,
          });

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
          where: { consultationId, status: 'PAID' },
          orderBy: { createdAt: 'desc' },
        });
        if (paid) {
          throw new ConflictException('이미 결제 완료된 상담입니다.');
        }

        const latestPending = await tx.payment.findFirst({
          where: {
            consultationId,
            status: 'PENDING',
            supersededById: null,
          },
          orderBy: { createdAt: 'desc' },
        });
        if (
          target.status !== 'PENDING' ||
          target.supersededById ||
          latestPending?.id !== target.id
        ) {
          throw new ConflictException(
            '결제 상태가 변경되었습니다. 최신 결제 내역을 다시 확인해주세요.',
          );
        }

        const replacement = await tx.payment.create({
          data: {
            consultationId,
            planMonths: plan.months,
            ...pricing,
            method: 'CARD',
            status: 'PENDING',
            periodStart,
            periodEnd,
            checkoutIssuedAt,
            checkoutExpiresAt,
          },
        });

        const superseded = await tx.payment.updateMany({
          where: {
            id: target.id,
            consultationId,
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

  public async getPayments(input: GetPaymentsInput) {
    console.log('get payments');
    const { page, limit, skip } = pagination(input);
    const where: Prisma.PaymentWhereInput = {};
    if (input.status) where.status = input.status;
    if (input.userId) where.userId = input.userId;
    if (input.text) {
      where.OR = [
        { depositorName: { contains: input.text, mode: 'insensitive' } },
        { pgTxId: { contains: input.text, mode: 'insensitive' } },
        { adminMemo: { contains: input.text, mode: 'insensitive' } },
        { user: { name: { contains: input.text, mode: 'insensitive' } } },
        { user: { phone: { contains: input.text, mode: 'insensitive' } } },
        {
          consultation: { name: { contains: input.text, mode: 'insensitive' } },
        },
        {
          consultation: {
            phone: { contains: input.text, mode: 'insensitive' },
          },
        },
      ];
    }

    const [payments, total] = await this.prisma.$transaction([
      this.prisma.payment.findMany({
        where,
        include: {
          user: { select: { id: true, name: true, phone: true } },
          consultation: { select: { id: true, name: true, phone: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.payment.count({ where }),
    ]);

    const list = await this.withReceiptUrls(payments);
    return paginated(list, total, page, limit);
  }

  // 계좌이체 등 수동 결제 기록
  public async recordManualPayment(
    confirmedById: string,
    input: ManualPaymentInput,
  ) {
    console.log('record manual payment');
    const plan = PLANS[input.planMonths];
    if (!plan) throw new BadRequestException('유효하지 않은 플랜입니다.');
    const pricing = this.paymentPricing(plan, input, confirmedById);

    const selectedStart = this.parseAdminStartDate(input.startDate);
    const paidAt = this.parseDateOnly(input.paidAt);

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const { periodStart, periodEnd, userStartDate } =
          await this.computePeriod(
            tx,
            input.userId,
            plan.months,
            selectedStart,
          );
        const payment = await tx.payment.create({
          data: {
            userId: input.userId,
            planMonths: plan.months,
            ...pricing,
            method: 'TRANSFER',
            status: 'PAID',
            depositorName: input.depositorName,
            paidAt,
            adminMemo: input.adminMemo ?? null,
            confirmedById,
            receiptUrl: input.receiptUrl ?? null,
            periodStart,
            periodEnd,
          },
        });

        await setMembershipWindow(tx, input.userId, userStartDate, periodEnd);

        return payment;
      },
      '수동 결제 처리 중 이용기간이 변경되었습니다. 다시 시도해 주세요.',
    );
  }

  // 영수증 사진 업로드 (관리자) — 비공개 버킷에 저장, key를 receiptUrl에 보관
  public async attachReceiptFile(paymentId: string, file?: UploadFile) {
    console.log('attach receipt file');
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
    if (!file) throw new BadRequestException('이미지를 첨부해 주세요.');
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      throw new BadRequestException('이미지 파일만 업로드할 수 있습니다.');
    }
    if (file.size > 5 * 1024 * 1024) {
      throw new BadRequestException('5MB 이하 이미지만 가능합니다.');
    }
    if (!this.hasValidImageSignature(file.buffer, file.mimetype)) {
      throw new BadRequestException('올바른 이미지 파일이 아닙니다.');
    }

    const key = await this.storage.upload(
      file.buffer,
      file.mimetype,
      'receipts',
    );
    return await this.prisma.payment.update({
      where: { id: paymentId },
      data: { receiptUrl: key },
    });
  }

  public async previewRefund(paymentId: string) {
    console.log('preview refund');
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
    if (payment.status !== 'PAID') {
      throw new BadRequestException('환불 계산 가능한 결제가 아닙니다.');
    }

    return this.calcRefund(
      payment.amount,
      payment.refundMonthlyBase,
      payment.periodStart,
      payment.periodEnd,
    );
  }

  public async recordManualRefund(paymentId: string) {
    console.log('record manual refund');
    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const payment = await tx.payment.findUnique({
          where: { id: paymentId },
        });
        if (!payment) {
          throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
        }
        if (payment.status !== 'PAID') {
          throw new BadRequestException('환불 가능한 결제가 아닙니다.');
        }

        const calc = this.calcRefund(
          payment.amount,
          payment.refundMonthlyBase,
          payment.periodStart,
          payment.periodEnd,
        );
        const refundedAt = new Date();
        const locked = await tx.payment.updateMany({
          where: { id: paymentId, status: 'PAID' },
          data: {
            status: 'REFUNDED',
            refundAmount: calc.refundAmount,
            refundCharge: calc.refundCharge,
            refundUsedDays: calc.refundUsedDays,
            refundedAt,
          },
        });
        if (locked.count !== 1) {
          throw new BadRequestException('이미 처리된 환불입니다.');
        }

        if (payment.userId) {
          const affectedChallenges = await tx.studyChallenge.findMany({
            where: {
              eligibilityPaymentId: paymentId,
              status: {
                in: [
                  StudyChallengeStatus.SCHEDULED,
                  StudyChallengeStatus.ACTIVE,
                ],
              },
            },
            select: { id: true },
          });
          const challengeIds = affectedChallenges.map(({ id }) => id);

          if (challengeIds.length > 0) {
            await tx.membershipGrant.updateMany({
              where: {
                sourceChallengeId: { in: challengeIds },
                type: MembershipGrantType.CHALLENGE_EXTENSION,
                cancelledAt: null,
              },
              data: { cancelledAt: refundedAt },
            });

            await tx.studyChallenge.updateMany({
              where: { id: { in: challengeIds } },
              data: {
                status: StudyChallengeStatus.CANCELLED,
                finalizedAt: refundedAt,
              },
            });
          }

          const membershipWindow = await this.rebuildMembershipWindow(
            payment.userId,
            tx,
          );

          await tx.user.update({
            where: { id: payment.userId },
            data: membershipWindow,
          });
        }

        const current = await tx.payment.findUnique({
          where: { id: paymentId },
        });
        if (!current) {
          throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
        }
        return current;
      },
      '환불 처리 중 이용기간이 변경되었습니다. 다시 시도해 주세요.',
    );
  }

  // ════════════ 만료 알림 CRON (매일 09:00 · D-5 / D-3 / D-1 / 당일) ════════════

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
        },
        select: { id: true },
      });

      for (const u of users) {
        const body =
          d === 0
            ? '오늘 멤버십이 만료됩니다. 연장하기를 눌러 결제해 주세요.'
            : d === 5
              ? '재등록 기간이 시작되었어요. 만료 5일 전입니다.'
              : `${d}일 후 멤버십이 만료됩니다. 연장을 잊지 마세요.`;

        const noti = await this.prisma.notification.create({
          data: {
            userId: u.id,
            title: '멤버십 만료 안내',
            body,
            type: 'MEMBERSHIP',
          },
        });
        this.events.emitToUser(u.id, 'notification', noti);
      }
    }
  }

  // ── helpers ──
  private async withReceiptUrls<T extends { receiptUrl: string | null }>(
    payments: T[],
  ) {
    return Promise.all(
      payments.map(async (p) => ({
        ...p,
        // Card payments store a full PortOne receipt URL (use as-is);
        // manual uploads store a storage key (needs signing).
        receiptSignedUrl: p.receiptUrl?.startsWith('http')
          ? p.receiptUrl
          : await this.storage.signedUrl(p.receiptUrl),
      })),
    );
  }

  private async verifyWebhook(
    rawBody: string,
    headers: IncomingHttpHeaders,
  ): Promise<PortOneWebhookInput> {
    const secret = process.env.PORTONE_WEBHOOK_SECRET;

    if (!secret) {
      if (process.env.NODE_ENV === 'production') {
        throw new InternalServerErrorException(
          '웹훅 시크릿이 설정되지 않았습니다. PORTONE_WEBHOOK_SECRET를 확인해주세요.',
        );
      }
      console.log('[Webhook STUB] signature check skipped (no secret)');
      return this.parseWebhookBody(rawBody);
    }

    try {
      const verified = await Webhook.verify(
        secret,
        rawBody,
        this.webhookHeaders(headers),
      );
      return this.normalizeWebhookPayload(verified);
    } catch (err) {
      console.error('[Webhook] verify failed', err);
      throw new BadRequestException('웹훅 서명 검증에 실패했습니다.');
    }
  }

  private webhookHeaders(headers: IncomingHttpHeaders): Record<string, string> {
    const pick = (key: string): string => {
      const value = headers[key];
      if (Array.isArray(value)) return value[0] ?? '';
      return value ?? '';
    };

    return {
      'webhook-id': pick('webhook-id'),
      'webhook-signature': pick('webhook-signature'),
      'webhook-timestamp': pick('webhook-timestamp'),
    };
  }

  private parseWebhookBody(rawBody: string): PortOneWebhookInput {
    try {
      const parsed: unknown = JSON.parse(rawBody);
      return this.normalizeWebhookPayload(parsed);
    } catch {
      return {};
    }
  }

  private normalizeWebhookPayload(value: unknown): PortOneWebhookInput {
    if (!this.isRecord(value)) return {};

    const payload: PortOneWebhookInput = {};
    if (typeof value.type === 'string') payload.type = value.type;
    if (typeof value.paymentId === 'string') {
      payload.paymentId = value.paymentId;
    }
    if (this.isRecord(value.data)) payload.data = value.data;

    return payload;
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private async applyVerifiedMemberPayment(
    payment: {
      id: string;
      userId: string | null;
      planMonths: number;
      amount: number;
      discountAmount: number;
      discountReason: string | null;
      discountedById: string | null;
      refundMonthlyBase: number;
    },
    verified: GatewayVerification,
    fallbackPaymentKey?: string,
  ) {
    if (!payment.userId) {
      throw new BadRequestException('회원 결제 정보가 올바르지 않습니다.');
    }

    try {
      return await runSerializableTransaction(
        this.prisma,
        async (tx) => {
          const current = await tx.payment.findUnique({
            where: { id: payment.id },
          });
          if (!current || current.userId !== payment.userId) {
            throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
          }
          if (
            current.planMonths !== payment.planMonths ||
            current.amount !== payment.amount ||
            current.discountAmount !== payment.discountAmount ||
            current.discountReason !== payment.discountReason ||
            current.discountedById !== payment.discountedById ||
            current.refundMonthlyBase !== payment.refundMonthlyBase
          ) {
            throw new ConflictException(
              '결제 조건이 변경되었습니다. 다시 결제를 진행해주세요.',
            );
          }
          if (current.status === 'PAID') return current;
          if (current.status !== 'PENDING') {
            throw new BadRequestException('승인 가능한 결제가 아닙니다.');
          }

          const plan = PLANS[current.planMonths];
          if (!plan) {
            throw new BadRequestException('유효하지 않은 플랜입니다.');
          }

          const paymentKey = verified.paymentKey ?? fallbackPaymentKey ?? null;
          if (paymentKey) {
            const duplicate = await tx.payment.findFirst({
              where: { pgTxId: paymentKey, id: { not: current.id } },
              select: { id: true },
            });
            if (duplicate) {
              throw new ConflictException('이미 처리된 결제 키입니다.');
            }
          }

          const { periodStart, periodEnd, userStartDate } =
            await this.computePeriod(tx, current.userId, plan.months);
          const result = await tx.payment.updateMany({
            where: {
              id: current.id,
              status: 'PENDING',
              userId: current.userId,
              planMonths: current.planMonths,
              amount: current.amount,
              discountAmount: current.discountAmount,
              discountReason: current.discountReason,
              discountedById: current.discountedById,
              refundMonthlyBase: current.refundMonthlyBase,
            },
            data: {
              status: 'PAID',
              method: verified.method ?? current.method ?? 'CARD',
              pgTxId: paymentKey,
              paidAt: verified.approvedAt
                ? new Date(verified.approvedAt)
                : new Date(),
              receiptUrl: verified.receiptUrl ?? current.receiptUrl ?? null,
              periodStart,
              periodEnd,
            },
          });

          if (result.count !== 1) {
            const raced = await tx.payment.findUnique({
              where: { id: current.id },
            });
            if (raced?.status === 'PAID') return raced;
            throw new ConflictException(
              '결제 상태가 변경되었습니다. 결제 내역을 다시 확인해주세요.',
            );
          }

          await setMembershipWindow(
            tx,
            current.userId,
            userStartDate,
            periodEnd,
          );

          const updated = await tx.payment.findUnique({
            where: { id: current.id },
          });
          if (!updated) {
            throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
          }
          return updated;
        },
        '결제 처리 중 이용기간이 변경되었습니다. 다시 시도해 주세요.',
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('이미 처리된 결제 키입니다.');
      }
      throw error;
    }
  }

  private async applyVerifiedConsultationPayment(
    payment: {
      id: string;
      consultationId: string | null;
      planMonths: number;
      amount: number;
      discountAmount: number;
      discountReason: string | null;
      discountedById: string | null;
      refundMonthlyBase: number;
      periodStart: Date | null;
      periodEnd: Date | null;
    },
    verified: GatewayVerification,
    fallbackPaymentKey?: string,
  ) {
    if (!payment.consultationId) {
      throw new BadRequestException('상담 결제 정보가 올바르지 않습니다.');
    }

    try {
      return await runSerializableTransaction(
        this.prisma,
        async (tx) => {
          const current = await tx.payment.findUnique({
            where: { id: payment.id },
          });
          if (!current || current.consultationId !== payment.consultationId) {
            throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
          }
          if (
            current.planMonths !== payment.planMonths ||
            current.amount !== payment.amount ||
            current.discountAmount !== payment.discountAmount ||
            current.discountReason !== payment.discountReason ||
            current.discountedById !== payment.discountedById ||
            current.refundMonthlyBase !== payment.refundMonthlyBase ||
            current.periodStart?.getTime() !== payment.periodStart?.getTime() ||
            current.periodEnd?.getTime() !== payment.periodEnd?.getTime()
          ) {
            throw new ConflictException(
              '결제 조건이 변경되었습니다. 결제 내역을 다시 확인해주세요.',
            );
          }
          if (current.status === 'PAID') return current;

          const reconcilable =
            current.status === 'PENDING' ||
            current.status === 'SUPERSEDED' ||
            current.status === 'CANCELLED';
          if (!reconcilable) {
            throw new BadRequestException(
              '이미 처리 중이거나 승인 가능한 결제가 아닙니다.',
            );
          }

          const paymentKey = verified.paymentKey ?? fallbackPaymentKey ?? null;
          if (paymentKey) {
            const duplicate = await tx.payment.findFirst({
              where: { pgTxId: paymentKey, id: { not: current.id } },
              select: { id: true },
            });
            if (duplicate) {
              throw new ConflictException('이미 처리된 결제 키입니다.');
            }
          }

          const reconciledAt = new Date();
          // After PAID, this deadline bounds retries of the minimal confirmation
          // result. Consultation-detail visibility remains anchored to paidAt.
          const paymentResultExpiresAt = new Date(
            reconciledAt.getTime() + this.paidSuccessVisibilityMs,
          );
          const result = await tx.payment.updateMany({
            where: {
              id: current.id,
              consultationId: current.consultationId,
              status: current.status,
              planMonths: current.planMonths,
              amount: current.amount,
              discountAmount: current.discountAmount,
              discountReason: current.discountReason,
              discountedById: current.discountedById,
              refundMonthlyBase: current.refundMonthlyBase,
              periodStart: current.periodStart,
              periodEnd: current.periodEnd,
            },
            data: {
              status: 'PAID',
              method: verified.method ?? current.method ?? 'CARD',
              pgTxId: paymentKey,
              paidAt: verified.approvedAt
                ? new Date(verified.approvedAt)
                : reconciledAt,
              checkoutExpiresAt: paymentResultExpiresAt,
              receiptUrl: verified.receiptUrl ?? current.receiptUrl ?? null,
              reviewRequiredAt:
                current.status === 'PENDING'
                  ? current.reviewRequiredAt
                  : (current.reviewRequiredAt ?? reconciledAt),
            },
          });

          if (result.count !== 1) {
            const raced = await tx.payment.findUnique({
              where: { id: current.id },
            });
            if (raced?.status === 'PAID') return raced;
            throw new ConflictException(
              '결제 상태가 변경되었습니다. 결제 내역을 다시 확인해주세요.',
            );
          }

          await tx.payment.updateMany({
            where: {
              consultationId: current.consultationId,
              id: { not: current.id },
              status: 'PENDING',
            },
            data: {
              status: 'CANCELLED',
              checkoutExpiresAt: reconciledAt,
            },
          });

          const otherPaid = await tx.payment.findFirst({
            where: {
              consultationId: current.consultationId,
              id: { not: current.id },
              status: 'PAID',
            },
            select: { id: true },
          });
          if (otherPaid) {
            await tx.payment.updateMany({
              where: {
                id: { in: [current.id, otherPaid.id] },
                status: 'PAID',
                reviewRequiredAt: null,
              },
              data: { reviewRequiredAt: reconciledAt },
            });
          }

          const updated = await tx.payment.findUnique({
            where: { id: current.id },
          });
          if (!updated) {
            throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
          }
          return updated;
        },
        '결제 처리 중 상태가 변경되었습니다. 다시 확인해주세요.',
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('이미 처리된 결제 키입니다.');
      }
      throw error;
    }
  }

  private extractWebhookPaymentId(input: PortOneWebhookInput): string | null {
    return (
      this.stringValue(input.paymentId) ??
      this.stringValue(input.data?.paymentId) ??
      this.stringValue(input.data?.id) ??
      this.stringValue(input.data?.orderId) ??
      null
    );
  }

  private stringValue(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  private async memberPaymentResult(payment: {
    id: string;
    planMonths: number;
    amount: number;
    status: PaymentStatus;
    receiptUrl: string | null;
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
      planMonths: payment.planMonths,
      amount: payment.amount,
      status: payment.status,
      createdAt: payment.createdAt,
      receiptSignedUrl,
    };
  }

  private publicPaymentResult(payment: {
    id: string;
    status: string;
    amount: number;
    planMonths: number;
    periodStart: Date | null;
    periodEnd: Date | null;
  }) {
    return {
      id: payment.id,
      status: payment.status,
      amount: payment.amount,
      planMonths: payment.planMonths,
      periodStart: payment.periodStart,
      periodEnd: payment.periodEnd,
    };
  }

  private assertSameConsultationCheckoutTerms(
    payment: {
      planMonths: number;
      amount: number;
      discountAmount: number;
      discountReason: string | null;
      refundMonthlyBase: number;
      periodStart: Date | null;
      periodEnd: Date | null;
    },
    requested: {
      planMonths: number;
      amount: number;
      discountAmount: number;
      discountReason: string | null;
      refundMonthlyBase: number;
      periodStart: Date;
      periodEnd: Date;
    },
  ): void {
    const periodStart = payment.periodStart
      ? startOfSeoulDay(payment.periodStart)
      : null;
    const periodEnd = payment.periodEnd
      ? startOfSeoulDay(payment.periodEnd)
      : null;
    const sameTerms =
      payment.planMonths === requested.planMonths &&
      payment.amount === requested.amount &&
      payment.discountAmount === requested.discountAmount &&
      payment.discountReason === requested.discountReason &&
      payment.refundMonthlyBase === requested.refundMonthlyBase &&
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
      now < payment.paidAt.getTime() + this.paidSuccessVisibilityMs
    ) {
      return;
    }

    throw this.publicCheckoutUnavailable();
  }

  private assertPublicPaymentResultVisible(payment: {
    status: string;
    checkoutExpiresAt: Date | null;
    paidAt: Date | null;
  }): void {
    const now = Date.now();
    const approvedResultExpiresAt = payment.paidAt
      ? payment.paidAt.getTime() + this.paidSuccessVisibilityMs
      : 0;
    const reconciledResultExpiresAt = payment.checkoutExpiresAt?.getTime() ?? 0;

    if (
      payment.status === 'PAID' &&
      now < Math.max(approvedResultExpiresAt, reconciledResultExpiresAt)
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

  private async computePeriod(
    tx: Prisma.TransactionClient,
    userId: string,
    months: number,
    selectedStart?: Date,
  ) {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { startDate: true, membershipEnd: true },
    });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');

    const preferredStart = startOfSeoulDay(selectedStart ?? new Date());
    const membershipEnd = user.membershipEnd
      ? startOfSeoulDay(user.membershipEnd)
      : null;
    const startDate = user.startDate ? startOfSeoulDay(user.startDate) : null;
    const hasLaterMembershipEnd = Boolean(
      membershipEnd && membershipEnd.getTime() > preferredStart.getTime(),
    );
    const base =
      hasLaterMembershipEnd && membershipEnd ? membershipEnd : preferredStart;
    const userStartDate = hasLaterMembershipEnd && startDate ? startDate : base;

    return {
      periodStart: base,
      periodEnd: this.addMembershipMonths(base, months),
      userStartDate,
    };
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

  private parseAdminStartDate(value: string): Date {
    return this.parseDateOnly(value);
  }

  private parseDateOnly(value: string): Date {
    const start = parseSeoulDateOnly(value);
    if (!start) {
      throw new BadRequestException('시작일 형식이 올바르지 않습니다.');
    }

    return start;
  }

  private async rebuildMembershipWindow(
    userId: string,
    tx: Prisma.TransactionClient,
  ): Promise<{ startDate: Date | null; membershipEnd: Date | null }> {
    const now = new Date();
    const [paid, grants] = await Promise.all([
      tx.payment.findMany({
        where: {
          userId,
          status: 'PAID',
          periodStart: { not: null },
          periodEnd: { not: null },
        },
        select: { periodStart: true, periodEnd: true, createdAt: true },
      }),
      tx.membershipGrant.findMany({
        where: {
          userId,
          cancelledAt: null,
        },
        select: { periodStart: true, periodEnd: true, createdAt: true },
      }),
    ]);

    const segments = [...paid, ...grants]
      .map((segment) => ({
        ...segment,
        periodStart: segment.periodStart
          ? startOfSeoulDay(segment.periodStart)
          : null,
        periodEnd: segment.periodEnd
          ? startOfSeoulDay(segment.periodEnd)
          : null,
      }))
      .sort((a, b) => {
        const startDiff =
          (a.periodStart?.getTime() ?? 0) - (b.periodStart?.getTime() ?? 0);
        if (startDiff !== 0) return startDiff;
        return a.createdAt.getTime() - b.createdAt.getTime();
      });

    const current = segments.find(
      (p) =>
        p.periodStart &&
        p.periodEnd &&
        p.periodStart <= now &&
        now < p.periodEnd,
    );
    const next = segments.find(
      (p) => p.periodStart && p.periodEnd && p.periodEnd > now,
    );
    const seed = current ?? next;

    if (!seed?.periodStart || !seed.periodEnd) {
      return { startDate: null, membershipEnd: null };
    }

    return {
      startDate: seed.periodStart,
      membershipEnd: this.contiguousMembershipEnd(seed.periodEnd, segments),
    };
  }

  private calcRefund(
    amount: number,
    refundMonthlyBase: number,
    periodStart: Date | null,
    periodEnd: Date | null,
  ): RefundCalculation {
    const now = new Date();
    const normalizedStart = periodStart ? startOfSeoulDay(periodStart) : null;
    const normalizedEnd = periodEnd ? startOfSeoulDay(periodEnd) : null;
    if (!normalizedStart || !normalizedEnd || now <= normalizedStart) {
      return {
        amount,
        refundUsedDays: 0,
        refundCharge: 0,
        refundAmount: amount,
      };
    }

    const effectiveEnd = normalizedEnd < now ? normalizedEnd : now;
    const usedDays = Math.max(
      0,
      Math.ceil((effectiveEnd.getTime() - normalizedStart.getTime()) / DAY_MS),
    );
    const charge = Math.min(
      amount,
      Math.round((refundMonthlyBase * usedDays) / 30),
    );
    const refund = Math.max(0, amount - charge);
    return {
      amount,
      refundUsedDays: usedDays,
      refundCharge: charge,
      refundAmount: refund,
    };
  }

  private paymentPricing(
    plan: { total: number },
    input: DiscountRequest = {},
    adminId?: string,
  ): PaymentPricing {
    const discountAmount = input.discountAmount ?? 0;
    if (!Number.isInteger(discountAmount) || discountAmount < 0) {
      throw new BadRequestException('할인 금액은 0원 이상의 정수여야 합니다.');
    }
    if (discountAmount >= plan.total) {
      throw new BadRequestException(
        '할인 금액은 이용권 정상가보다 작아야 합니다. 무료 이용은 체험권으로 등록해주세요.',
      );
    }

    const discountReason = input.discountReason?.trim() || null;
    if (discountAmount > 0 && !discountReason) {
      throw new BadRequestException('할인 적용 시 할인 사유를 입력해주세요.');
    }
    if (discountAmount > 0 && !adminId) {
      throw new BadRequestException('할인 처리 관리자 정보가 필요합니다.');
    }

    return {
      amount: plan.total - discountAmount,
      discountAmount,
      discountReason: discountAmount > 0 ? discountReason : null,
      discountedById: discountAmount > 0 ? (adminId ?? null) : null,
      refundMonthlyBase: CURRENT_REFUND_MONTHLY_BASE,
    };
  }

  private contiguousMembershipEnd(
    seedEnd: Date,
    segments: MembershipWindowSegment[],
  ): Date {
    let end = seedEnd;

    for (const segment of segments) {
      if (!segment.periodStart || !segment.periodEnd) continue;
      if (segment.periodStart.getTime() > end.getTime()) break;
      if (segment.periodEnd.getTime() > end.getTime()) {
        end = segment.periodEnd;
      }
    }

    return end;
  }

  private hasValidImageSignature(buffer: Buffer, mimetype: string): boolean {
    if (mimetype === 'image/png') {
      return buffer
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }

    if (mimetype === 'image/jpeg') {
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    }

    if (mimetype === 'image/webp') {
      return (
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    }

    return false;
  }

  private addMembershipMonths(date: Date, months: number): Date {
    return addSeoulMonths(date, months);
  }
}
