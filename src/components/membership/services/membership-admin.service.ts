import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MembershipGrantType,
  Prisma,
  StudyChallengeStatus,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { paginated, pagination } from '../../../libs/dto/common/pagination';
import {
  GetPaymentsInput,
  ManualPaymentInput,
} from '../../../libs/dto/membership/membership.input';
import { PLANS } from '../../../libs/dto/membership/plans';
import { StorageService } from '../../storage/storage.service';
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

type UploadFile = { buffer: Buffer; mimetype: string; size: number };

@Injectable()
export class MembershipAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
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
    const plan = PLANS[input.planMonths];
    if (!plan) throw new BadRequestException('유효하지 않은 플랜입니다.');
    const pricing = createPaymentPricing(plan, input, confirmedById);

    const selectedStart = parseMembershipDateOnly(input.startDate);
    const paidAt = parseMembershipDateOnly(input.paidAt);

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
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

            await tx.studyChallenge.updateMany({
              where: { id: { in: challengeIds } },
              data: {
                status: StudyChallengeStatus.CANCELLED,
                finalizedAt: refundedAt,
              },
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
