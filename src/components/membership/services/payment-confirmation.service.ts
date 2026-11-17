import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { PaymentKind, Prisma } from '@prisma/client';
import { Webhook } from '@portone/server-sdk';
import type { IncomingHttpHeaders } from 'node:http';
import { PrismaService } from '../../../database/prisma.service';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { PortOneWebhookInput } from '../../../libs/dto/membership/membership.input';
import { PLANS } from '../../../libs/dto/membership/plans';
import { startOfSeoulDay } from '../../../libs/seoul-time';
import {
  computePaidMembershipPeriod,
  setMembershipWindow,
} from '../domain/membership-window';
import { PAID_SUCCESS_VISIBILITY_MS } from '../domain/membership-checkout.constants';
import { PaymentGatewayService } from '../payments-gateway.service';
import { assertMembershipPayment } from '../domain/payment-kind';

type GatewayVerification = Awaited<ReturnType<PaymentGatewayService['verify']>>;

type MemberPaymentCandidate = {
  id: string;
  kind: PaymentKind;
  userId: string | null;
  planMonths: number | null;
  amount: number;
  baseAmount: number | null;
  extraAmount: number | null;
  discountAmount: number;
  discountReason: string | null;
  discountedById: string | null;
  refundMonthlyBase: number;
};

type ConsultationPaymentCandidate = {
  id: string;
  kind: PaymentKind;
  consultationId: string | null;
  planMonths: number | null;
  amount: number;
  baseAmount: number | null;
  extraAmount: number | null;
  discountAmount: number;
  discountReason: string | null;
  discountedById: string | null;
  refundMonthlyBase: number;
  periodStart: Date | null;
  periodEnd: Date | null;
};

@Injectable()
export class PaymentConfirmationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pg: PaymentGatewayService,
  ) {}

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
    if (payment.kind !== PaymentKind.MEMBERSHIP) {
      return { ok: true, ignored: true, paymentId, reason: 'not_membership' };
    }
    assertMembershipPayment(payment);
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

  public async applyVerifiedMemberPayment(
    payment: MemberPaymentCandidate,
    verified: GatewayVerification,
    fallbackPaymentKey?: string,
  ) {
    assertMembershipPayment(payment);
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
          assertMembershipPayment(current);
          if (
            current.planMonths !== payment.planMonths ||
            current.amount !== payment.amount ||
            current.baseAmount !== payment.baseAmount ||
            current.extraAmount !== payment.extraAmount ||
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
            await computePaidMembershipPeriod(tx, current.userId, plan.months);
          const result = await tx.payment.updateMany({
            where: {
              id: current.id,
              kind: PaymentKind.MEMBERSHIP,
              status: 'PENDING',
              userId: current.userId,
              planMonths: current.planMonths,
              amount: current.amount,
              baseAmount: current.baseAmount,
              extraAmount: current.extraAmount,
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
              originalPeriodStart: periodStart,
              originalPeriodEnd: periodEnd,
              originalPeriodCapturedAt: new Date(),
            },
          });

          if (result.count !== 1) {
            const raced = await tx.payment.findUnique({
              where: { id: current.id },
            });
            if (raced?.status === 'PAID') {
              assertMembershipPayment(raced);
              return raced;
            }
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
          assertMembershipPayment(updated);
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

  public async applyVerifiedConsultationPayment(
    payment: ConsultationPaymentCandidate,
    verified: GatewayVerification,
    fallbackPaymentKey?: string,
  ) {
    assertMembershipPayment(payment);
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
          assertMembershipPayment(current);
          if (
            current.planMonths !== payment.planMonths ||
            current.amount !== payment.amount ||
            current.baseAmount !== payment.baseAmount ||
            current.extraAmount !== payment.extraAmount ||
            current.discountAmount !== payment.discountAmount ||
            current.discountReason !== payment.discountReason ||
            current.discountedById !== payment.discountedById ||
            current.refundMonthlyBase !== payment.refundMonthlyBase
          ) {
            throw new ConflictException(
              '결제 조건이 변경되었습니다. 결제 내역을 다시 확인해주세요.',
            );
          }
          // Effective dates may have been audited and adjusted after settlement.
          if (current.status === 'PAID') return current;
          if (
            current.periodStart?.getTime() !== payment.periodStart?.getTime() ||
            current.periodEnd?.getTime() !== payment.periodEnd?.getTime()
          ) {
            throw new ConflictException(
              '결제 조건이 변경되었습니다. 결제 내역을 다시 확인해주세요.',
            );
          }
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
          // Preserve financial reconciliation for malformed legacy checkouts,
          // but never invent an original service period for them.
          const canCaptureOriginal = Boolean(
            current.periodStart &&
            current.periodEnd &&
            Number.isFinite(current.periodStart.getTime()) &&
            Number.isFinite(current.periodEnd.getTime()) &&
            startOfSeoulDay(current.periodStart) <
              startOfSeoulDay(current.periodEnd),
          );
          const paymentResultExpiresAt = new Date(
            reconciledAt.getTime() + PAID_SUCCESS_VISIBILITY_MS,
          );
          const result = await tx.payment.updateMany({
            where: {
              id: current.id,
              kind: PaymentKind.MEMBERSHIP,
              consultationId: current.consultationId,
              status: current.status,
              planMonths: current.planMonths,
              amount: current.amount,
              baseAmount: current.baseAmount,
              extraAmount: current.extraAmount,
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
              ...(canCaptureOriginal
                ? {
                    originalPeriodStart: current.periodStart,
                    originalPeriodEnd: current.periodEnd,
                    originalPeriodCapturedAt: reconciledAt,
                  }
                : {}),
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
            if (raced?.status === 'PAID') {
              assertMembershipPayment(raced);
              return raced;
            }
            throw new ConflictException(
              '결제 상태가 변경되었습니다. 결제 내역을 다시 확인해주세요.',
            );
          }

          await tx.payment.updateMany({
            where: {
              consultationId: current.consultationId,
              kind: PaymentKind.MEMBERSHIP,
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
              kind: PaymentKind.MEMBERSHIP,
              id: { not: current.id },
              status: 'PAID',
            },
            select: { id: true },
          });
          if (otherPaid) {
            await tx.payment.updateMany({
              where: {
                id: { in: [current.id, otherPaid.id] },
                kind: PaymentKind.MEMBERSHIP,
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
          assertMembershipPayment(updated);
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
}
