import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { Webhook } from '@portone/server-sdk';
import type { IncomingHttpHeaders } from 'node:http';
import { PrismaService } from '../../database/prisma.service';
import { EventsGateway } from '../realtime/events.gateway';
import { StorageService } from '../storage/storage.service';
import { PaymentGatewayService } from './payments-gateway.service';
import {
  PLANS,
  NORMAL_MONTHLY_PRICE,
  DAY_MS,
} from '../../libs/dto/membership/plans';
import {
  CheckoutInput,
  ConsultationCheckoutInput,
  ConfirmPaymentInput,
  ManualPaymentInput,
  GetPaymentsInput,
  PortOneWebhookInput,
} from '../../libs/dto/membership/membership.input';
import { paginated, pagination } from '../../libs/dto/common/pagination';

type UploadFile = { buffer: Buffer; mimetype: string; size: number };
type RateLimitEntry = { count: number; resetAt: number };
type GatewayVerification = Awaited<ReturnType<PaymentGatewayService['verify']>>;

@Injectable()
export class MembershipService {
  private readonly publicCheckoutReads = new Map<string, RateLimitEntry>();
  private readonly publicCheckoutConfirms = new Map<string, RateLimitEntry>();
  private readonly checkoutLinkTtlMs = 48 * 60 * 60 * 1000;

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
    const start = user.startDate;
    const end = user.membershipEnd;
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
      orderBy: { createdAt: 'desc' },
    });
    return this.withReceiptUrls(payments);
  }

  public async checkout(userId: string, input: CheckoutInput) {
    console.log('checkout');
    const plan = PLANS[input.planMonths];
    if (!plan) throw new BadRequestException('유효하지 않은 플랜입니다.');

    const payment = await this.prisma.payment.create({
      data: {
        userId,
        planMonths: plan.months,
        amount: plan.total,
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
    if (payment.status === 'PAID') return payment;
    if (payment.status !== 'PENDING') {
      throw new BadRequestException('승인 가능한 결제가 아닙니다.');
    }

    if (input.pgKey) {
      const existing = await this.prisma.payment.findFirst({
        where: { pgTxId: input.pgKey, id: { not: payment.id } },
      });
      if (existing) {
        throw new BadRequestException('이미 처리된 결제 키입니다.');
      }
    }

    const verified = await this.pg.verify({
      pgKey: input.pgKey,
      orderId: payment.id,
      amount: payment.amount,
    });
    if (!verified.ok || verified.stub) {
      throw new BadRequestException('결제 승인에 실패했습니다.');
    }

    const plan = PLANS[payment.planMonths];
    if (!plan) throw new BadRequestException('유효하지 않은 플랜입니다.');

    const { periodStart, periodEnd, userStartDate } = await this.computePeriod(
      userId,
      plan.months,
    );

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.payment.updateMany({
        where: { id: payment.id, status: 'PENDING', userId },
        data: {
          status: 'PAID',
          pgTxId: verified.paymentKey ?? input.pgKey ?? null,
          paidAt: verified.approvedAt
            ? new Date(verified.approvedAt)
            : new Date(),
          receiptUrl: verified.receiptUrl ?? null,
          periodStart,
          periodEnd,
        },
      });

      if (result.count !== 1) {
        const current = await tx.payment.findUnique({
          where: { id: payment.id },
        });
        if (current?.status === 'PAID') return current;
        throw new BadRequestException(
          '이미 처리 중이거나 승인 가능한 결제가 아닙니다.',
        );
      }

      await tx.user.update({
        where: { id: userId },
        data: { membershipEnd: periodEnd, startDate: { set: userStartDate } },
      });

      const current = await tx.payment.findUnique({
        where: { id: payment.id },
      });
      if (!current)
        throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
      return current;
    });

    return updated;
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
      throw new NotFoundException('결제 링크를 찾을 수 없습니다.');
    }

    // TTL keys off updatedAt so re-issuing a checkout refreshes the link.
    this.assertPublicCheckoutVisible(payment.status, payment.updatedAt);

    return {
      id: payment.id,
      planMonths: payment.planMonths,
      amount: payment.amount,
      status: payment.status,
      periodStart: payment.periodStart,
      periodEnd: payment.periodEnd,
      consultation: {
        id: payment.consultation.id,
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
      throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
    }
    if (payment.status === 'PAID') return this.publicPaymentResult(payment);
    if (payment.status !== 'PENDING') {
      throw new BadRequestException('승인 가능한 결제가 아닙니다.');
    }
    // TTL keys off updatedAt so a re-issued checkout link is still valid.
    this.assertCheckoutLinkNotExpired(payment.updatedAt);

    if (input.pgKey) {
      const existing = await this.prisma.payment.findFirst({
        where: { pgTxId: input.pgKey, id: { not: payment.id } },
      });
      if (existing) {
        throw new BadRequestException('이미 처리된 결제 키입니다.');
      }
    }

    const verified = await this.pg.verify({
      pgKey: input.pgKey,
      orderId: payment.id,
      amount: payment.amount,
    });
    if (!verified.ok || verified.stub) {
      throw new BadRequestException('결제 승인에 실패했습니다.');
    }

    const result = await this.prisma.payment.updateMany({
      where: {
        id: payment.id,
        status: 'PENDING',
        consultationId: { not: null },
      },
      data: {
        status: 'PAID',
        pgTxId: verified.paymentKey ?? input.pgKey ?? null,
        paidAt: verified.approvedAt
          ? new Date(verified.approvedAt)
          : new Date(),
        receiptUrl: verified.receiptUrl ?? null,
      },
    });

    if (result.count !== 1) {
      const current = await this.prisma.payment.findUnique({
        where: { id: payment.id },
      });
      if (current?.status === 'PAID') return this.publicPaymentResult(current);
      throw new BadRequestException(
        '이미 처리 중이거나 승인 가능한 결제가 아닙니다.',
      );
    }

    const updated = await this.prisma.payment.findUnique({
      where: { id: payment.id },
    });
    if (!updated) throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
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
    if (payment.status !== 'PENDING') {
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
    consultationId: string,
    input: ConsultationCheckoutInput,
  ) {
    console.log('create consultation checkout');
    const plan = PLANS[input.planMonths];
    if (!plan) throw new BadRequestException('유효하지 않은 플랜입니다.');

    const consultation = await this.prisma.consultation.findUnique({
      where: { id: consultationId },
      select: { id: true, name: true, phone: true },
    });
    if (!consultation) {
      throw new NotFoundException('상담 예약을 찾을 수 없습니다.');
    }

    const periodStart = this.parseStartDate(input.startDate);
    const periodEnd = this.addMembershipMonths(periodStart, plan.months);

    const paid = await this.prisma.payment.findFirst({
      where: { consultationId, status: 'PAID' },
      orderBy: { createdAt: 'desc' },
    });
    if (paid) {
      throw new BadRequestException('이미 결제 완료된 상담입니다.');
    }

    const pending = await this.prisma.payment.findFirst({
      where: { consultationId, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
    });

    const payment = pending
      ? await this.prisma.payment.update({
          where: { id: pending.id },
          data: {
            planMonths: plan.months,
            amount: plan.total,
            method: 'CARD',
            periodStart,
            periodEnd,
          },
        })
      : await this.prisma.payment.create({
          data: {
            consultationId,
            planMonths: plan.months,
            amount: plan.total,
            method: 'CARD',
            status: 'PENDING',
            periodStart,
            periodEnd,
          },
        });

    return {
      paymentId: payment.id,
      amount: payment.amount,
      planMonths: payment.planMonths,
      periodStart: payment.periodStart,
      periodEnd: payment.periodEnd,
      consultation,
    };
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

    const user = await this.prisma.user.findUnique({
      where: { id: input.userId },
      select: { id: true },
    });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');

    const selectedStart = this.parseAdminStartDate(input.startDate);
    const { periodStart, periodEnd, userStartDate } = await this.computePeriod(
      input.userId,
      plan.months,
      selectedStart,
    );

    const [payment] = await this.prisma.$transaction([
      this.prisma.payment.create({
        data: {
          userId: input.userId,
          planMonths: plan.months,
          amount: plan.total,
          method: 'TRANSFER',
          status: 'PAID',
          depositorName: input.depositorName,
          paidAt: this.parseDateOnly(input.paidAt),
          adminMemo: input.adminMemo ?? null,
          confirmedById,
          receiptUrl: input.receiptUrl ?? null,
          periodStart,
          periodEnd,
        },
      }),
      this.prisma.user.update({
        where: { id: input.userId },
        data: { membershipEnd: periodEnd, startDate: { set: userStartDate } },
      }),
    ]);

    return payment;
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
    return this.calcRefund(
      payment.amount,
      payment.periodStart,
      payment.periodEnd,
      payment.planMonths,
    );
  }

  public async refundPayment(paymentId: string) {
    console.log('refund payment');
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
    if (payment.status !== 'PAID') {
      throw new BadRequestException('환불 가능한 결제가 아닙니다.');
    }

    const calc = this.calcRefund(
      payment.amount,
      payment.periodStart,
      payment.periodEnd,
      payment.planMonths,
    );

    if (calc.refund > 0 && payment.method === 'CARD') {
      const cancelled = await this.pg.cancel({
        paymentId: payment.id,
        amount: calc.refund,
        reason: '회원 환불',
      });
      if (!cancelled.ok) {
        throw new BadRequestException('PG 환불에 실패했습니다.');
      }
    }

    await this.prisma.$transaction(async (tx) => {
      // Guard against a double-refund race: only flip PAID -> REFUNDED once.
      const locked = await tx.payment.updateMany({
        where: { id: paymentId, status: 'PAID' },
        data: {
          status: 'REFUNDED',
          refundAmount: calc.refund,
          refundCharge: calc.charge,
          refundUsedDays: calc.usedDays,
          refundedAt: new Date(),
        },
      });
      if (locked.count === 0) return;

      if (payment.userId) {
        const membershipWindow = await this.rebuildMembershipWindow(
          payment.userId,
          tx,
        );

        await tx.user.update({
          where: { id: payment.userId },
          data: membershipWindow,
        });
      }
    });

    return { ...calc, status: 'REFUNDED' };
  }

  // ════════════ 만료 알림 CRON (매일 09:00 · D-5 / D-3 / D-1 / 당일) ════════════

  @Cron('0 9 * * *')
  public async notifyExpiring() {
    console.log('cron: notify expiring memberships');
    for (const d of [5, 3, 1, 0]) {
      const start = this.startOfDay(this.addDays(new Date(), d));
      const end = this.endOfDay(start);

      const users = await this.prisma.user.findMany({
        where: { membershipEnd: { gte: start, lte: end }, isActive: true },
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
    },
    verified: GatewayVerification,
  ) {
    if (!payment.userId) {
      throw new BadRequestException('회원 결제 정보가 올바르지 않습니다.');
    }
    const plan = PLANS[payment.planMonths];
    if (!plan) throw new BadRequestException('유효하지 않은 플랜입니다.');

    await this.assertPaymentKeyUnused(payment.id, verified.paymentKey);

    const { periodStart, periodEnd, userStartDate } = await this.computePeriod(
      payment.userId,
      plan.months,
    );

    return await this.prisma.$transaction(async (tx) => {
      const result = await tx.payment.updateMany({
        where: { id: payment.id, status: 'PENDING', userId: payment.userId },
        data: {
          status: 'PAID',
          pgTxId: verified.paymentKey ?? null,
          paidAt: verified.approvedAt
            ? new Date(verified.approvedAt)
            : new Date(),
          receiptUrl: verified.receiptUrl ?? null,
          periodStart,
          periodEnd,
        },
      });

      if (result.count !== 1) {
        const current = await tx.payment.findUnique({
          where: { id: payment.id },
        });
        if (current?.status === 'PAID') return current;
        throw new BadRequestException(
          '이미 처리 중이거나 승인 가능한 결제가 아닙니다.',
        );
      }

      await tx.user.update({
        where: { id: payment.userId },
        data: { membershipEnd: periodEnd, startDate: { set: userStartDate } },
      });

      const current = await tx.payment.findUnique({
        where: { id: payment.id },
      });
      if (!current)
        throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
      return current;
    });
  }

  private async applyVerifiedConsultationPayment(
    payment: {
      id: string;
      consultationId: string | null;
    },
    verified: GatewayVerification,
  ) {
    if (!payment.consultationId) {
      throw new BadRequestException('상담 결제 정보가 올바르지 않습니다.');
    }

    await this.assertPaymentKeyUnused(payment.id, verified.paymentKey);

    const result = await this.prisma.payment.updateMany({
      where: {
        id: payment.id,
        status: 'PENDING',
        consultationId: { not: null },
      },
      data: {
        status: 'PAID',
        pgTxId: verified.paymentKey ?? null,
        paidAt: verified.approvedAt
          ? new Date(verified.approvedAt)
          : new Date(),
        receiptUrl: verified.receiptUrl ?? null,
      },
    });

    if (result.count !== 1) {
      const current = await this.prisma.payment.findUnique({
        where: { id: payment.id },
      });
      if (current?.status === 'PAID') return current;
      throw new BadRequestException(
        '이미 처리 중이거나 승인 가능한 결제가 아닙니다.',
      );
    }

    const current = await this.prisma.payment.findUnique({
      where: { id: payment.id },
    });
    if (!current) throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
    return current;
  }

  private async assertPaymentKeyUnused(
    paymentId: string,
    paymentKey?: string | null,
  ): Promise<void> {
    if (!paymentKey) return;
    const existing = await this.prisma.payment.findFirst({
      where: { pgTxId: paymentKey, id: { not: paymentId } },
    });
    if (existing) {
      throw new BadRequestException('이미 처리된 결제 키입니다.');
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

  private assertPublicCheckoutVisible(status: string, createdAt: Date): void {
    if (status === 'PENDING') {
      this.assertCheckoutLinkNotExpired(createdAt);
      return;
    }
    if (status === 'PAID') return;
    throw new BadRequestException('사용할 수 없는 결제 링크입니다.');
  }

  private assertCheckoutLinkNotExpired(createdAt: Date): void {
    if (createdAt.getTime() + this.checkoutLinkTtlMs < Date.now()) {
      throw new BadRequestException(
        '만료된 결제 링크입니다. 관리자에게 새 링크를 요청해주세요.',
      );
    }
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
    userId: string,
    months: number,
    selectedStart?: Date,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { startDate: true, membershipEnd: true },
    });

    const preferredStart = this.startOfDay(selectedStart ?? new Date());
    const hasLaterMembershipEnd = Boolean(
      user?.membershipEnd &&
      user.membershipEnd.getTime() > preferredStart.getTime(),
    );
    const base =
      hasLaterMembershipEnd && user?.membershipEnd
        ? user.membershipEnd
        : preferredStart;
    const userStartDate =
      hasLaterMembershipEnd && user?.startDate ? user.startDate : base;

    return {
      periodStart: base,
      periodEnd: this.addMembershipMonths(base, months),
      userStartDate,
    };
  }

  private parseStartDate(value: string): Date {
    const start = this.parseDateOnly(value);

    const today = this.startOfDay(new Date());
    const max = this.addDays(today, 30);
    if (start < today) {
      throw new BadRequestException('시작일은 오늘 이후로 선택해주세요.');
    }
    if (start > max) {
      throw new BadRequestException(
        '시작일은 결제일 기준 30일 이내로 선택해주세요.',
      );
    }

    return start;
  }

  private parseAdminStartDate(value: string): Date {
    return this.parseDateOnly(value);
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

  private async rebuildMembershipWindow(
    userId: string,
    tx: Prisma.TransactionClient,
  ): Promise<{ startDate: Date | null; membershipEnd: Date | null }> {
    const now = new Date();
    const paid = await tx.payment.findMany({
      where: {
        userId,
        status: 'PAID',
        periodStart: { not: null },
        periodEnd: { not: null },
      },
      orderBy: [{ periodStart: 'asc' }, { createdAt: 'asc' }],
    });

    const current = paid.find(
      (p) =>
        p.periodStart &&
        p.periodEnd &&
        p.periodStart <= now &&
        now < p.periodEnd,
    );
    const next = paid.find(
      (p) => p.periodStart && p.periodEnd && p.periodEnd > now,
    );
    const seed = current ?? next;

    if (!seed?.periodStart || !seed.periodEnd) {
      return { startDate: null, membershipEnd: null };
    }

    return {
      startDate: seed.periodStart,
      membershipEnd: this.contiguousMembershipEnd(seed.periodEnd, paid),
    };
  }

  private calcRefund(
    amount: number,
    periodStart: Date | null,
    periodEnd: Date | null,
    planMonths: number,
  ) {
    const now = new Date();
    if (!periodStart || !periodEnd || now <= periodStart) {
      return { amount, usedDays: 0, charge: 0, refund: amount };
    }
    const effectiveEnd = periodEnd < now ? periodEnd : now;
    const usage = this.calcMembershipUsageCharge(
      periodStart,
      effectiveEnd,
      periodEnd,
      planMonths,
    );
    const charge = Math.min(amount, usage.charge);
    const refund = Math.max(0, amount - charge);
    return { amount, usedDays: usage.usedDays, charge, refund };
  }

  private contiguousMembershipEnd(
    seedEnd: Date,
    payments: Array<{ periodStart: Date | null; periodEnd: Date | null }>,
  ): Date {
    let end = seedEnd;

    for (const payment of payments) {
      if (!payment.periodStart || !payment.periodEnd) continue;
      if (payment.periodStart.getTime() > end.getTime()) break;
      if (payment.periodEnd.getTime() > end.getTime()) {
        end = payment.periodEnd;
      }
    }

    return end;
  }

  private calcMembershipUsageCharge(
    periodStart: Date,
    effectiveEnd: Date,
    periodEnd: Date,
    planMonths: number,
  ): { usedDays: number; charge: number } {
    let cursor = this.startOfDay(periodStart);
    const finalEnd =
      effectiveEnd.getTime() < periodEnd.getTime() ? effectiveEnd : periodEnd;
    let usedDays = 0;
    let charge = 0;

    for (
      let month = 0;
      month < planMonths && cursor.getTime() < finalEnd.getTime();
      month += 1
    ) {
      const segmentEnd = this.minDate(
        this.addMembershipMonths(cursor, 1),
        periodEnd,
      );
      const overlapEnd = this.minDate(finalEnd, segmentEnd);
      const segmentDays = Math.max(
        1,
        Math.ceil((segmentEnd.getTime() - cursor.getTime()) / DAY_MS),
      );
      const segmentUsedDays = Math.max(
        0,
        Math.ceil((overlapEnd.getTime() - cursor.getTime()) / DAY_MS),
      );

      if (segmentUsedDays >= segmentDays) {
        charge += NORMAL_MONTHLY_PRICE;
      } else if (segmentUsedDays > 0) {
        charge += Math.round(
          (NORMAL_MONTHLY_PRICE * segmentUsedDays) / segmentDays,
        );
      }

      usedDays += segmentUsedDays;
      cursor = segmentEnd;
    }

    return { usedDays, charge };
  }

  private minDate(a: Date, b: Date): Date {
    return a.getTime() <= b.getTime() ? a : b;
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

  private addDays(date: Date, days: number): Date {
    const d = new Date(date);
    d.setDate(d.getDate() + days);
    return d;
  }
  private addMembershipMonths(date: Date, months: number): Date {
    const start = this.startOfDay(date);
    const targetMonth = start.getMonth() + months;
    const day = start.getDate();
    const lastDay = this.daysInMonth(start.getFullYear(), targetMonth);

    if (day > lastDay) {
      return this.startOfDay(new Date(start.getFullYear(), targetMonth + 1, 1));
    }

    return this.startOfDay(new Date(start.getFullYear(), targetMonth, day));
  }
  private daysInMonth(year: number, monthIndex: number): number {
    return new Date(year, monthIndex + 1, 0).getDate();
  }
  private startOfDay(date: Date): Date {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    return d;
  }
  private endOfDay(date: Date): Date {
    const d = new Date(date);
    d.setHours(23, 59, 59, 999);
    return d;
  }
}
