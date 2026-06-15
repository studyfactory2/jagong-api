import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { EventsGateway } from '../realtime/events.gateway';
import { StorageService } from '../storage/storage.service';
import { PaymentGatewayService } from './payments-gateway.service';
import { PLANS, FULL_DAILY, DAY_MS } from '../../libs/dto/membership/plans';
import {
  CheckoutInput,
  ConfirmPaymentInput,
  ManualPaymentInput,
  GetPaymentsInput,
} from '../../libs/dto/membership/membership.input';
import { paginated, pagination } from '../../libs/dto/common/pagination';

type UploadFile = { buffer: Buffer; mimetype: string; size: number };

@Injectable()
export class MembershipService {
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

    const end = user.membershipEnd;
    const daysLeft = end
      ? Math.max(0, Math.ceil((end.getTime() - Date.now()) / DAY_MS))
      : null;

    return {
      startDate: user.startDate,
      membershipEnd: end,
      daysLeft,
      active: !!end && end.getTime() > Date.now(),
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
    if (!verified.ok) {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'FAILED' },
      });
      throw new BadRequestException('결제 승인에 실패했습니다.');
    }

    const { periodStart, periodEnd } = await this.computePeriod(
      userId,
      PLANS[payment.planMonths].days,
    );

    const [updated] = await this.prisma.$transaction([
      this.prisma.payment.update({
        where: { id: payment.id },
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
      }),
      this.prisma.user.update({
        where: { id: userId },
        data: { membershipEnd: periodEnd, startDate: { set: periodStart } },
      }),
    ]);

    return updated;
  }

  // ════════════ ADMIN ════════════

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
      ];
    }

    const [payments, total] = await this.prisma.$transaction([
      this.prisma.payment.findMany({
        where,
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

    const { periodStart, periodEnd } = await this.computePeriod(
      input.userId,
      plan.days,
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
          paidAt: new Date(input.paidAt),
          adminMemo: input.adminMemo ?? null,
          confirmedById,
          receiptUrl: input.receiptUrl ?? null,
          periodStart,
          periodEnd,
        },
      }),
      this.prisma.user.update({
        where: { id: input.userId },
        data: { membershipEnd: periodEnd, startDate: { set: periodStart } },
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
      await tx.payment.update({
        where: { id: paymentId },
        data: {
          status: 'REFUNDED',
          refundAmount: calc.refund,
          refundCharge: calc.charge,
          refundUsedDays: calc.usedDays,
          refundedAt: new Date(),
        },
      });

      const membershipEnd = await this.rebuildOpenMembership(
        payment.userId,
        tx,
      );

      await tx.user.update({
        where: { id: payment.userId },
        data: { membershipEnd },
      });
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
        receiptSignedUrl: await this.storage.signedUrl(p.receiptUrl),
      })),
    );
  }

  private async computePeriod(userId: string, days: number) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { membershipEnd: true },
    });
    const base =
      user?.membershipEnd && user.membershipEnd.getTime() > Date.now()
        ? user.membershipEnd
        : new Date();
    return { periodStart: base, periodEnd: this.addDays(base, days) };
  }

  private async rebuildOpenMembership(
    userId: string,
    tx: Prisma.TransactionClient,
  ): Promise<Date> {
    const now = new Date();
    const paid = await tx.payment.findMany({
      where: { userId, status: 'PAID' },
      orderBy: [{ periodStart: 'asc' }, { createdAt: 'asc' }],
    });

    const current = paid.find(
      (p) =>
        p.periodStart &&
        p.periodEnd &&
        p.periodStart <= now &&
        now < p.periodEnd,
    );
    let cursor = current?.periodEnd ?? null;

    for (const payment of paid) {
      if (!payment.periodStart || !payment.periodEnd) continue;
      if (payment.periodEnd <= now) continue;
      if (current && payment.id === current.id) continue;
      if (payment.periodStart <= now) continue;

      const plan = PLANS[payment.planMonths];
      if (!plan) continue;

      const periodStart = cursor && cursor > now ? cursor : now;
      const periodEnd = this.addDays(periodStart, plan.days);

      await tx.payment.update({
        where: { id: payment.id },
        data: { periodStart, periodEnd },
      });
      cursor = periodEnd;
    }

    return cursor ?? now;
  }

  private calcRefund(
    amount: number,
    periodStart: Date | null,
    periodEnd: Date | null,
  ) {
    const now = new Date();
    if (!periodStart || now <= periodStart) {
      return { amount, usedDays: 0, charge: 0, refund: amount };
    }
    const effectiveEnd = periodEnd && periodEnd < now ? periodEnd : now;
    const usedDays = Math.max(
      0,
      Math.ceil((effectiveEnd.getTime() - periodStart.getTime()) / DAY_MS),
    );
    const charge = Math.round(usedDays * FULL_DAILY);
    const refund = Math.max(0, amount - charge);
    return { amount, usedDays, charge, refund };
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
