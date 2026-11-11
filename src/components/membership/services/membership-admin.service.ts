import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  MembershipGrantType,
  Payment,
  Prisma,
  Role,
  StudyChallengeLifecycleEventType,
  StudyChallengeLifecycleSource,
  StudyChallengeStatus,
  StudyChallengeTerminationKind,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { paginated, pagination } from '../../../libs/dto/common/pagination';
import {
  GetPaymentsInput,
  ManualPaymentInput,
  ManualRefundInput,
} from '../../../libs/dto/membership/membership.input';
import { PLANS } from '../../../libs/dto/membership/plans';
import { startOfSeoulDay } from '../../../libs/seoul-time';
import { StorageService } from '../../storage/storage.service';
import { EventsGateway } from '../../realtime/events.gateway';
import { parseMembershipDateOnly } from '../domain/membership-date';
import {
  calculateRefund,
  createPaymentPricing,
} from '../domain/membership-pricing';
import {
  computePaidMembershipPeriod,
  rebuildMembershipWindow,
  setMembershipWindow,
} from '../domain/membership-window';
import { CamSessionService } from '../../cam-session/cam-session.service';
import { resolvePaymentReplayPeriod } from '../domain/payment-period-replay';

type UploadFile = { buffer: Buffer; mimetype: string; size: number };

@Injectable()
export class MembershipAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly eventsGateway: EventsGateway,
    private readonly camSessions: CamSessionService,
  ) {}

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
          refundedBy: { select: { id: true, name: true } },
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

  public async recordManualPayment(
    confirmedById: string,
    input: ManualPaymentInput,
  ) {
    console.log('record manual payment');
    const manualRequestId = input.requestId.trim().toLowerCase();
    const plan = PLANS[input.planMonths];
    if (!plan) {
      throw new BadRequestException('유효하지 않은 플랜입니다.');
    }
    const depositorName = input.depositorName.trim();
    if (!depositorName) {
      throw new BadRequestException('입금자명을 입력해주세요.');
    }
    const pricing = createPaymentPricing(plan, input, confirmedById);
    const selectedStart = parseMembershipDateOnly(input.startDate);
    const paidAt = parseMembershipDateOnly(input.paidAt, '결제일');
    if (paidAt > startOfSeoulDay()) {
      throw new BadRequestException('결제일은 오늘 이후로 입력할 수 없습니다.');
    }
    const adminMemo = this.optionalText(input.adminMemo);

    const payment = await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const existing = await tx.payment.findUnique({
          where: { manualRequestId },
        });
        if (existing) {
          const replayPeriod = await resolvePaymentReplayPeriod(tx, existing);
          this.assertManualPaymentReplayMatches(
            existing,
            {
              userId: input.userId,
              planMonths: plan.months,
              depositorName,
              paidAt,
              selectedStart,
              discountAmount: pricing.discountAmount,
              discountReason: pricing.discountReason,
              adminMemo,
            },
            replayPeriod.periodStart,
          );
          return existing;
        }

        const { periodStart, periodEnd, userStartDate } =
          await computePaidMembershipPeriod(
            tx,
            input.userId,
            plan.months,
            selectedStart,
          );
        const payment = await tx.payment.create({
          data: {
            userId: input.userId,
            manualRequestId,
            planMonths: plan.months,
            ...pricing,
            method: 'TRANSFER',
            status: 'PAID',
            depositorName,
            paidAt,
            adminMemo,
            confirmedById,
            receiptUrl: input.receiptUrl ?? null,
            periodStart,
            periodEnd,
            originalPeriodStart: periodStart,
            originalPeriodEnd: periodEnd,
            originalPeriodCapturedAt: new Date(),
          },
        });

        await setMembershipWindow(tx, input.userId, userStartDate, periodEnd);

        return payment;
      },
      '수동 결제 처리 중 이용기간이 변경되었습니다. 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );

    await Promise.all([
      this.eventsGateway.refreshUserSockets(payment.userId),
      ...(selectedStart > new Date()
        ? [this.camSessions.reconcileUserPreviewAccess(payment.userId)]
        : []),
    ]);
    return payment;
  }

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

    return calculateRefund(
      payment.amount,
      payment.refundMonthlyBase,
      payment.periodStart,
      payment.periodEnd,
    );
  }

  public async recordManualRefund(
    refundedById: string,
    paymentId: string,
    input: ManualRefundInput,
  ) {
    console.log('record manual refund');
    const refundExternalReference = this.optionalText(input?.externalReference);
    const refundEvidence = this.optionalText(input?.evidence);
    const refundMemo = this.optionalText(input?.memo);
    if (!refundExternalReference && !refundEvidence) {
      throw new BadRequestException(
        '외부 환불 참조번호 또는 증빙을 입력해주세요.',
      );
    }
    const refundRequestId = randomUUID();

    const payment = await runSerializableTransaction(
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

        const calc = calculateRefund(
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
            refundedById,
            refundExternalReference,
            refundEvidence,
            refundMemo,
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
              OR: [
                { confirmedAt: null },
                { rulesVersion: null },
                { endsAtExclusive: { gt: refundedAt } },
              ],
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

            const cancelledChallenges = await tx.studyChallenge.updateMany({
              where: {
                id: { in: challengeIds },
                eligibilityPaymentId: paymentId,
                status: {
                  in: [
                    StudyChallengeStatus.SCHEDULED,
                    StudyChallengeStatus.ACTIVE,
                  ],
                },
              },
              data: {
                status: StudyChallengeStatus.CANCELLED,
                finalizedAt: refundedAt,
              },
            });
            if (cancelledChallenges.count !== challengeIds.length) {
              throw new ConflictException(
                '환불 대상 공부 도전이 동시에 변경되었습니다. 다시 시도해 주세요.',
              );
            }

            await tx.studyChallengeLifecycleEvent.createMany({
              data: challengeIds.map((challengeId) => ({
                challengeId,
                eventType: StudyChallengeLifecycleEventType.TERMINATED,
                source: StudyChallengeLifecycleSource.PAYMENT_REFUND,
                actorUserId: refundedById,
                actorRole: Role.ADMIN,
                occurredAt: refundedAt,
                requestId: refundRequestId,
                terminationKind: StudyChallengeTerminationKind.CANCELLED,
                reasonCode: 'PAYMENT_REFUND',
                reasonNote: refundMemo,
                relatedPaymentId: paymentId,
              })),
            });
          }

          const membershipWindow = await rebuildMembershipWindow(
            tx,
            payment.userId,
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

    if (payment.userId) {
      await Promise.all([
        this.eventsGateway.refreshUserSockets(payment.userId),
        this.camSessions.reconcileUserPreviewAccess(payment.userId),
      ]);
    }
    return payment;
  }

  private async withReceiptUrls<T extends { receiptUrl: string | null }>(
    payments: T[],
  ) {
    return Promise.all(
      payments.map(async (payment) => ({
        ...payment,
        receiptSignedUrl: payment.receiptUrl?.startsWith('http')
          ? payment.receiptUrl
          : await this.storage.signedUrl(payment.receiptUrl),
      })),
    );
  }

  private assertManualPaymentReplayMatches(
    payment: Payment,
    expected: Readonly<{
      userId: string;
      planMonths: number;
      depositorName: string;
      paidAt: Date;
      selectedStart: Date;
      discountAmount: number;
      discountReason: string | null;
      adminMemo: string | null;
    }>,
    replayStart: Date,
  ): void {
    const paidAtMatches =
      payment.paidAt?.getTime() === expected.paidAt.getTime();
    const selectedStartIsCompatible = Boolean(
      replayStart && expected.selectedStart.getTime() <= replayStart.getTime(),
    );
    const matches =
      payment.method === 'TRANSFER' &&
      payment.userId === expected.userId &&
      payment.planMonths === expected.planMonths &&
      payment.depositorName === expected.depositorName &&
      paidAtMatches &&
      selectedStartIsCompatible &&
      payment.discountAmount === expected.discountAmount &&
      payment.discountReason === expected.discountReason &&
      payment.adminMemo === expected.adminMemo;

    if (!matches) {
      throw new ConflictException(
        '동일한 요청 ID가 다른 수동 결제에 사용되었습니다.',
      );
    }
  }

  private optionalText(value?: string): string | null {
    return value?.trim() || null;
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
}
