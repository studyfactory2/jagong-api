import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Payment, PaymentKind, Prisma, Role } from '@prisma/client';
import { isUUID, maxLength } from 'class-validator';
import { PrismaService } from '../../../database/prisma.service';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { fenceMemberActivity } from '../../../database/member-activity-fence';
import { paginated, pagination } from '../../../libs/dto/common/pagination';
import {
  GetPaymentsInput,
  ApproveTransferInput,
  ManualPaymentInput,
  ManualAmountPaymentInput,
  ManualRefundInput,
} from '../../../libs/dto/membership/membership.input';
import { PLANS } from '../../../libs/dto/membership/plans';
import {
  addSeoulMonths,
  seoulDateOnly,
  startOfSeoulDay,
} from '../../../libs/seoul-time';
import { StorageService } from '../../storage/storage.service';
import { EventsGateway } from '../../realtime/events.gateway';
import { parseMembershipDateOnly } from '../domain/membership-date';
import {
  assertPaymentPriceConfirmation,
  createManualPaymentPricing,
  normalizeManualPaymentExtraAmount,
  normalizePaymentDiscount,
} from '../domain/membership-pricing';
import {
  rebuildMembershipWindow,
  setMembershipWindow,
} from '../domain/membership-window';
import { CamSessionService } from '../../cam-session/cam-session.service';
import { resolvePaymentReplayPeriod } from '../domain/payment-period-replay';
import { MembershipPaidFirstPreviewService } from './membership-paid-first-preview.service';
import { hashMembershipPeriodPreviewValue } from '../domain/membership-period-preview-receipt';
import {
  assertPaidFirstWriteFresh,
  paidFirstWriteConflict,
  writeManualPaymentGrantReflow,
} from '../domain/membership-grant-reflow-write';

type UploadFile = { buffer: Buffer; mimetype: string; size: number };

@Injectable()
export class MembershipAdminService {
  private readonly logger = new Logger(MembershipAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly eventsGateway: EventsGateway,
    private readonly camSessions: CamSessionService,
    private readonly paidFirst: MembershipPaidFirstPreviewService,
  ) {}

  public async getPayments(input: GetPaymentsInput) {
    console.log('get payments');
    const { page, limit, skip } = pagination(input);
    const where: Prisma.PaymentWhereInput = {};
    if (input.status) where.status = input.status;
    if (input.userId) where.userId = input.userId;
    if (input.text === '결제대기') {
      where.status = 'PENDING';
      where.method = 'TRANSFER';
      where.depositorName = { not: null };
    } else if (input.text) {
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
        orderBy: { updatedAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.payment.count({ where }),
    ]);

    const list = await this.withReceiptUrls(payments);
    return paginated(list, total, page, limit);
  }

  async cancelTransfer(adminId: string, id: string) {
    return runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const actor = await tx.user.findFirst({
          where: { id: adminId, role: 'ADMIN', isActive: true },
          select: { id: true },
        });
        if (!actor) throw new ForbiddenException();
        // Claim only a submitted request, never an unsubmitted checkout link.
        const { count } = await tx.payment.updateMany({
          where: {
            id,
            kind: 'MEMBERSHIP',
            method: 'TRANSFER',
            status: 'PENDING',
            depositorName: { not: null },
            NOT: { depositorName: '' },
            pgTxId: null,
          },
          data: { status: 'CANCELLED' },
        });
        if (!count) {
          throw new ConflictException(
            '취소할 수 없는 송금 요청입니다. 결제 내역을 다시 확인해주세요.',
          );
        }
        return { paymentId: id, status: 'CANCELLED' };
      },
      '송금 요청 상태를 다시 확인해주세요.',
    );
  }

  async approveTransfer(
    adminId: string,
    id: string,
    input: ApproveTransferInput,
  ) {
    const request = await this.prisma.payment.findUnique({
      where: { id },
      include: { consultation: { select: { userId: true } } },
    });
    if (
      !request ||
      request.kind !== 'MEMBERSHIP' ||
      request.method !== 'TRANSFER' ||
      !request.depositorName ||
      !request.planMonths ||
      request.pgTxId ||
      request.status !== 'PENDING'
    ) {
      throw new ConflictException(
        '처리할 수 없는 송금 요청입니다. 결제 내역을 새로고침해주세요.',
      );
    }
    const userId = request.userId ?? request.consultation?.userId;
    if (userId) {
      if (!input.startDate)
        throw new BadRequestException('시작일을 입력해주세요.');
      return this.recordManualPayment(
        adminId,
        {
          userId,
          requestId: id,
          planMonths: request.planMonths,
          expectedAmount: request.amount,
          depositorName: request.depositorName,
          paidAt: input.paidAt,
          startDate: input.startDate,
          discountAmount: request.discountAmount,
          discountReason: request.discountReason ?? undefined,
        },
        id,
      );
    }
    // A guest's fixed period is linked by the existing preregistration transaction.
    const paidAt = parseMembershipDateOnly(input.paidAt, '결제일');
    if (paidAt > startOfSeoulDay())
      throw new BadRequestException('결제일을 확인해주세요.');
    return runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const actor = await tx.user.findFirst({
          where: { id: adminId, role: 'ADMIN', isActive: true },
        });
        if (!actor) throw new ForbiddenException();
        const current = await tx.payment.findUnique({
          where: { id },
          include: { consultation: true },
        });
        if (
          !current?.consultation ||
          current.consultation.userId ||
          current.userId ||
          current.status !== 'PENDING' ||
          current.updatedAt.getTime() !== request.updatedAt.getTime() ||
          current.consultation.status === 'CANCELLED' ||
          (await tx.payment.findFirst({
            where: {
              consultationId: current.consultationId,
              status: 'PAID',
              kind: 'MEMBERSHIP',
            },
          }))
        )
          throw new ConflictException('상담 결제 내역을 다시 확인해주세요.');
        if (
          !current.periodStart &&
          (!input.startDate || current.consultation.consultType !== 'IMMEDIATE')
        )
          throw new BadRequestException('이용 시작일을 확인해주세요.');
        const periodStart =
          current.periodStart && current.periodStart >= startOfSeoulDay()
            ? current.periodStart
            : parseMembershipDateOnly(input.startDate);
        if (periodStart < startOfSeoulDay())
          throw new BadRequestException('시작일은 오늘 이후로 선택해주세요.');
        const periodEnd =
          periodStart === current.periodStart && current.periodEnd
            ? current.periodEnd
            : addSeoulMonths(periodStart, current.planMonths);
        return tx.payment.update({
          where: { id, status: 'PENDING' },
          data: {
            status: 'PAID',
            confirmedById: adminId,
            paidAt,
            periodStart,
            periodEnd,
            originalPeriodStart: periodStart,
            originalPeriodEnd: periodEnd,
            originalPeriodCapturedAt: new Date(),
          },
        });
      },
      '상담 결제 상태를 다시 확인해주세요.',
    );
  }

  public async recordManualPayment(
    confirmedById: string,
    input: ManualPaymentInput,
    transferId?: string,
  ) {
    // Snapshot primitives before awaits/retries; never rebuild an uncertain request.
    input = { ...input };
    if (typeof confirmedById !== 'string' || !isUUID(confirmedById)) {
      throw new ForbiddenException('관리자 권한을 확인해주세요.');
    }
    if (typeof input.requestId !== 'string' || !isUUID(input.requestId, '4')) {
      throw new BadRequestException('올바른 결제 요청 ID를 입력해주세요.');
    }
    if (typeof input.userId !== 'string' || !isUUID(input.userId)) {
      throw new BadRequestException('올바른 회원 ID를 입력해주세요.');
    }
    confirmedById = confirmedById.toLowerCase();
    input.userId = input.userId.toLowerCase();
    const manualRequestId = input.requestId.trim().toLowerCase();
    const plan = PLANS[input.planMonths];
    if (!plan) {
      throw new BadRequestException('유효하지 않은 플랜입니다.');
    }
    const rawDepositorName = input.depositorName;
    if (
      rawDepositorName !== undefined &&
      (typeof rawDepositorName !== 'string' ||
        !rawDepositorName.trim() ||
        !maxLength(rawDepositorName, 30))
    ) {
      throw new BadRequestException(
        '입금자명은 공백이 아닌 30자 이하의 문자열로 입력해주세요.',
      );
    }
    const depositorName =
      rawDepositorName === undefined ? null : rawDepositorName.trim();
    const discount = normalizePaymentDiscount(input, confirmedById, {
      requireReason: false,
    });
    const extraAmount = normalizeManualPaymentExtraAmount(input.extraAmount);
    const selectedStart = parseMembershipDateOnly(input.startDate);
    const paidAt = parseMembershipDateOnly(input.paidAt, '결제일');
    if (paidAt > startOfSeoulDay()) {
      throw new BadRequestException('결제일은 오늘 이후로 입력할 수 없습니다.');
    }
    const adminMemo = this.optionalText(input.adminMemo);
    const expected = {
      userId: input.userId,
      planMonths: plan.months,
      depositorName,
      paidAt,
      selectedStart,
      discountAmount: discount.discountAmount,
      discountReason: discount.discountReason,
      extraAmount,
      adminMemo,
    };
    // Exclude mutable receipts, effective dates and current catalog prices. The
    // saved actor binds the audit without prohibiting another ADMIN's retry.
    const fingerprint = (actorId: string | null) =>
      hashMembershipPeriodPreviewValue({
        policyVersion: 1,
        source: 'MANUAL_PAYMENT',
        actorId,
        manualRequestId,
        ...expected,
      });
    const replay = async (tx: Prisma.TransactionClient) => {
      const existing = await tx.payment.findUnique({
        where: { manualRequestId },
      });
      if (!existing) return null;
      if (existing.kind !== PaymentKind.MEMBERSHIP) {
        throw new ConflictException(
          '동일한 요청 ID가 다른 종류의 결제에 사용되었습니다.',
        );
      }
      const replayPeriod = await resolvePaymentReplayPeriod(tx, existing);
      this.assertManualPaymentReplayMatches(
        existing,
        expected,
        replayPeriod.periodStart,
      );
      assertPaymentPriceConfirmation(existing.amount, input.expectedAmount);
      const audit = await tx.membershipGrantReflow.findUnique({
        where: { requestId: manualRequestId },
      });
      if (
        audit &&
        (audit.triggerPaymentId !== existing.id ||
          audit.userId !== existing.userId ||
          audit.actorUserId !== existing.confirmedById ||
          audit.actorRole !== Role.ADMIN ||
          audit.source !== 'MANUAL_PAYMENT' ||
          audit.policyVersion !== 1 ||
          audit.requestFingerprint !== fingerprint(existing.confirmedById))
      )
        throw paidFirstWriteConflict();
      return existing;
    };
    const assertAdmin = async (tx: Prisma.TransactionClient) => {
      const actor = await tx.user.findUnique({
        where: { id: confirmedById },
        select: { role: true, isActive: true },
      });
      if (!actor || actor.role !== Role.ADMIN || !actor.isActive) {
        throw new ForbiddenException('관리자 권한을 확인해주세요.');
      }
    };
    // A settled request needs no fence, new scheduling checks or database writes.
    const saved = await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await assertAdmin(tx);
        return await replay(tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const payment =
      saved ??
      (await runSerializableTransaction(
        this.prisma,
        async (tx) => {
          // FIRST data statement: serialize with study/camera activity and writers.
          // A blocked attempt rolls this no-value fence back with everything else.
          await fenceMemberActivity(tx, input.userId);
          await assertAdmin(tx);
          const existing = await replay(tx);
          if (existing) return existing;

          if (
            typeof input.startDate !== 'string' ||
            !/^\d{4}-\d{2}-\d{2}$/.test(input.startDate)
          ) {
            throw new BadRequestException(
              '시작일은 YYYY-MM-DD 형식이어야 합니다.',
            );
          }

          const pending = await tx.payment.findFirst({
            where: {
              kind: 'MEMBERSHIP',
              method: 'TRANSFER',
              status: 'PENDING',
              depositorName: { not: null },
              ...(transferId
                ? { id: transferId }
                : { userId: input.userId, consultationId: null }),
            },
            include: { consultation: { select: { userId: true } } },
          });
          if (
            transferId &&
            (!pending ||
              (pending.userId ?? pending.consultation?.userId) !==
                input.userId ||
              pending.depositorName !== depositorName ||
              pending.planMonths !== plan.months ||
              pending.amount !== input.expectedAmount ||
              pending.pgTxId ||
              (pending.consultationId &&
                (await tx.payment.findFirst({
                  where: {
                    consultationId: pending.consultationId,
                    status: 'PAID',
                    kind: 'MEMBERSHIP',
                  },
                }))))
          ) {
            throw new ConflictException('송금 요청 상태를 다시 확인해주세요.');
          }
          if (!transferId && pending)
            throw new ConflictException(
              '결제대기 내역에서 송금 요청을 확인하고 승인해주세요.',
            );
          const pricing = pending
            ? { amount: pending.amount }
            : createManualPaymentPricing(plan, input, confirmedById);
          assertPaymentPriceConfirmation(pricing.amount, input.expectedAmount);
          const proposal = await this.paidFirst.evaluateInTransaction(
            tx,
            input.userId,
            {
              planMonths: plan.months,
              startDate: seoulDateOnly(selectedStart)
                .toISOString()
                .slice(0, 10),
            },
            new Date(),
            transferId,
          );
          if (proposal.status === 'BLOCKED') {
            throw new ConflictException({
              code: 'MEMBERSHIP_SCHEDULE_BLOCKED',
              message:
                proposal.blockers[0]?.message ?? '이용기간을 확인해주세요.',
              blockers: proposal.blockers,
            });
          }
          const occurredAt = new Date();
          assertPaidFirstWriteFresh(proposal, occurredAt);
          if (!proposal.newPaidPeriod || !proposal.accessWindow)
            throw paidFirstWriteConflict();
          const periodStart = new Date(proposal.newPaidPeriod.startAt);
          const periodEnd = new Date(proposal.newPaidPeriod.endAtExclusive);
          const data: Prisma.PaymentUncheckedCreateInput = {
            userId: input.userId,
            manualRequestId,
            kind: PaymentKind.MEMBERSHIP,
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
            originalPeriodCapturedAt: occurredAt,
          };
          const payment = transferId
            ? await tx.payment.update({
                where: {
                  id: transferId,
                  status: 'PENDING',
                  method: 'TRANSFER',
                },
                data,
              })
            : await tx.payment.create({
                data: { ...data, createdAt: occurredAt },
              });

          await writeManualPaymentGrantReflow(
            tx,
            payment,
            proposal,
            fingerprint(confirmedById),
            occurredAt,
          );
          const window = await rebuildMembershipWindow(
            tx,
            input.userId,
            occurredAt,
          );
          if (
            !window.startDate ||
            !window.membershipEnd ||
            window.startDate.toISOString() !== proposal.accessWindow.startAt ||
            window.membershipEnd.toISOString() !==
              proposal.accessWindow.endAtExclusive
          )
            throw paidFirstWriteConflict();
          await setMembershipWindow(
            tx,
            input.userId,
            window.startDate,
            window.membershipEnd,
          );
          const completedAt = new Date();
          if (completedAt < occurredAt) throw paidFirstWriteConflict();
          assertPaidFirstWriteFresh(proposal, completedAt);

          return payment;
        },
        '수동 결제 처리 중 이용기간이 변경되었습니다. 다시 시도해 주세요.',
        ['P2002', 'P2034'],
      ));

    const refreshes = await Promise.allSettled([
      Promise.resolve().then(() =>
        this.eventsGateway.refreshUserSockets(payment.userId),
      ),
      ...(selectedStart > new Date()
        ? [
            Promise.resolve().then(() =>
              this.camSessions.reconcileUserPreviewAccess(payment.userId),
            ),
          ]
        : []),
    ]);
    if (refreshes.some((refresh) => refresh.status === 'rejected')) {
      this.logger.warn(
        `Manual payment saved; access reconciliation needs retry. paymentId=${payment.id}`,
      );
    }
    return payment;
  }

  public async recordManualAmountPayment(
    confirmedById: string,
    input: ManualAmountPaymentInput,
  ) {
    if (typeof confirmedById !== 'string' || !isUUID(confirmedById)) {
      throw new ForbiddenException('관리자 권한을 확인해주세요.');
    }
    if (typeof input.requestId !== 'string' || !isUUID(input.requestId, '4')) {
      throw new BadRequestException('올바른 결제 요청 ID를 입력해주세요.');
    }
    if (typeof input.userId !== 'string' || !isUUID(input.userId)) {
      throw new BadRequestException('올바른 회원 ID를 입력해주세요.');
    }
    if (
      !Number.isInteger(input.amount) ||
      input.amount < 1 ||
      input.amount > 2147483647
    ) {
      throw new BadRequestException(
        '결제 금액은 1원 이상 2147483647원 이하의 정수로 입력해주세요.',
      );
    }
    // The shared parser also supports timestamp inputs elsewhere. This endpoint
    // accepts only an exact calendar date and stores midnight in Asia/Seoul.
    if (
      typeof input.paidAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.paidAt)
    ) {
      throw new BadRequestException('결제일은 YYYY-MM-DD 형식이어야 합니다.');
    }
    const paidAt = parseMembershipDateOnly(input.paidAt, '결제일');
    if (paidAt > startOfSeoulDay()) {
      throw new BadRequestException('결제일은 오늘 이후로 입력할 수 없습니다.');
    }
    const manualRequestId = input.requestId.toLowerCase();
    const userId = input.userId.toLowerCase();
    const actorId = confirmedById.toLowerCase();

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const actor = await tx.user.findUnique({
          where: { id: actorId },
          select: { role: true, isActive: true },
        });
        if (!actor || actor.role !== Role.ADMIN || !actor.isActive) {
          throw new ForbiddenException('관리자 권한을 확인해주세요.');
        }
        const existing = await tx.payment.findUnique({
          where: { manualRequestId },
        });
        if (existing) {
          if (existing.kind !== PaymentKind.AMOUNT_ONLY) {
            throw new ConflictException(
              '동일한 요청 ID가 다른 종류의 결제에 사용되었습니다.',
            );
          }
          if (
            existing.userId !== userId ||
            existing.amount !== input.amount ||
            existing.paidAt?.getTime() !== paidAt.getTime() ||
            existing.method !== 'TRANSFER' ||
            existing.planMonths !== null ||
            existing.baseAmount !== null ||
            existing.extraAmount !== null ||
            existing.discountAmount !== 0 ||
            existing.periodStart !== null ||
            existing.periodEnd !== null ||
            existing.originalPeriodStart !== null ||
            existing.originalPeriodEnd !== null ||
            existing.originalPeriodCapturedAt !== null
          ) {
            throw new ConflictException(
              '동일한 요청 ID가 다른 기타 결제에 사용되었습니다.',
            );
          }
          // Return current history without rewriting it. In particular, receipt,
          // status and original confirming actor may not be reset by a retry.
          return existing;
        }

        const member = await tx.user.findUnique({
          where: { id: userId },
          select: { role: true },
        });
        if (!member || member.role !== Role.MEMBER) {
          throw new NotFoundException('회원을 찾을 수 없습니다.');
        }
        // Financial record only: do not rebuild/fence/update User, grant days,
        // capture service dates, or trigger socket/camera access reconciliation.
        return await tx.payment.create({
          data: {
            manualRequestId,
            userId,
            kind: PaymentKind.AMOUNT_ONLY,
            planMonths: null,
            amount: input.amount,
            baseAmount: null,
            extraAmount: null,
            discountAmount: 0,
            discountReason: null,
            discountedById: null,
            refundMonthlyBase: 0,
            method: 'TRANSFER',
            status: 'PAID',
            paidAt,
            confirmedById: actorId,
            receiptUrl: null,
            periodStart: null,
            periodEnd: null,
            originalPeriodStart: null,
            originalPeriodEnd: null,
            originalPeriodCapturedAt: null,
          },
        });
      },
      '기타 결제 처리 중 충돌이 발생했습니다. 같은 요청 ID로 다시 확인해주세요.',
      ['P2002', 'P2034'],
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

  // Compatibility endpoints for older clients. Never inspect or mutate payment
  // data here; historical refund facts remain available through the read APIs.
  public previewRefund(_paymentId: string): Promise<never> {
    return this.rejectRetiredRefund();
  }

  public recordManualRefund(
    _refundedById: string,
    _paymentId: string,
    _input: ManualRefundInput,
  ): Promise<never> {
    return this.rejectRetiredRefund();
  }

  private rejectRetiredRefund(): Promise<never> {
    return Promise.reject(
      new GoneException({
        statusCode: 410,
        code: 'MEMBERSHIP_REFUND_RETIRED',
        message:
          '환불 계산 및 환불 등록 기능은 종료되었습니다. 기존 결제·환불 내역은 계속 확인할 수 있습니다.',
      }),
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

  private assertManualPaymentReplayMatches(
    payment: Payment,
    expected: Readonly<{
      userId: string;
      planMonths: number;
      depositorName: string | null;
      paidAt: Date;
      selectedStart: Date;
      discountAmount: number;
      discountReason: string | null;
      extraAmount: number;
      adminMemo: string | null;
    }>,
    replayStart: Date,
  ): void {
    const paidAtMatches =
      payment.paidAt?.getTime() === expected.paidAt.getTime();
    const selectedStartIsCompatible = Boolean(
      replayStart && expected.selectedStart.getTime() <= replayStart.getTime(),
    );
    // Legacy requests had no extra field; do not fill their uncaptured snapshots.
    const extraAmountMatches =
      payment.extraAmount === null
        ? expected.extraAmount === 0
        : payment.extraAmount === expected.extraAmount;
    const matches =
      payment.kind === PaymentKind.MEMBERSHIP &&
      payment.method === 'TRANSFER' &&
      payment.userId === expected.userId &&
      payment.planMonths === expected.planMonths &&
      payment.depositorName === expected.depositorName &&
      paidAtMatches &&
      selectedStartIsCompatible &&
      payment.discountAmount === expected.discountAmount &&
      payment.discountReason === expected.discountReason &&
      extraAmountMatches &&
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
