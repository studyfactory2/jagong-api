import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PaymentStatus, Prisma, Role } from '@prisma/client';
import { fenceMemberActivity } from '../../../database/member-activity-fence';
import { PrismaService } from '../../../database/prisma.service';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { MembershipPeriodApplyInput } from '../../../libs/dto/membership/membership-period-apply.input';
import type { MembershipPeriodApplyResponse } from '../../../libs/dto/membership/membership-period-apply.response';
import type { MembershipPeriodPreviewChange } from '../../../libs/dto/membership/membership-period-preview.response';
import type { MembershipTimelinePeriod } from '../../../libs/dto/membership/membership-timeline.response';
import {
  addSeoulDays,
  seoulDateOnly,
  startOfSeoulDay,
} from '../../../libs/seoul-time';
import { CamSessionService } from '../../cam-session/cam-session.service';
import { EventsGateway } from '../../realtime/events.gateway';
import { hashMembershipPeriodPreviewValue } from '../domain/membership-period-preview-receipt';
import { rebuildMembershipWindow } from '../domain/membership-window';
import { resolvePaymentReplayPeriod } from '../domain/payment-period-replay';
import { MembershipPeriodPreviewService } from './membership-period-preview.service';

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;
const adjustmentSelect = {
  id: true,
  requestId: true,
  requestFingerprint: true,
  userId: true,
  targetPaymentId: true,
  actorUserId: true,
  actorRole: true,
  reason: true,
  occurredAt: true,
  items: {
    select: {
      paymentId: true,
      kind: true,
      beforeStartAt: true,
      beforeEndAtExclusive: true,
      afterStartAt: true,
      afterEndAtExclusive: true,
    },
  },
} satisfies Prisma.MembershipPeriodAdjustmentSelect;
type SavedAdjustment = Prisma.MembershipPeriodAdjustmentGetPayload<{
  select: typeof adjustmentSelect;
}>;

@Injectable()
export class MembershipPeriodApplyService {
  private readonly logger = new Logger(MembershipPeriodApplyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly preview: MembershipPeriodPreviewService,
    private readonly eventsGateway: EventsGateway,
    private readonly camSessions: CamSessionService,
  ) {}

  public async apply(
    adminId: string,
    paymentId: string,
    input: MembershipPeriodApplyInput,
  ): Promise<MembershipPeriodApplyResponse> {
    this.validateRequest(input);
    const requestId = input.requestId.toLowerCase();
    // Routing hint only. All decisions and ownership checks happen after the fence.
    const hint = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      select: { userId: true },
    });
    if (!hint) throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
    if (!hint.userId) {
      throw new BadRequestException(
        '회원 계정에 연결된 결제만 이용기간을 변경할 수 있습니다.',
      );
    }
    const userId = hint.userId;
    const requestFingerprint = hashMembershipPeriodPreviewValue({
      purpose: 'membership-period-apply.v1',
      actorUserId: adminId,
      actorRole: Role.ADMIN,
      userId,
      targetPaymentId: paymentId,
      startDate: input.startDate,
      endDateInclusive: input.endDateInclusive ?? null,
      preserveDuration: input.endDateInclusive === undefined,
      reason: input.reason.trim(),
      // An identical retry retains its original receipt, even after it expires.
      previewReceiptHash: hashMembershipPeriodPreviewValue(input.previewToken),
    });

    const response = await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        const existing = await tx.membershipPeriodAdjustment.findUnique({
          where: { requestId },
          select: adjustmentSelect,
        });
        if (existing) {
          if (
            existing.requestFingerprint !== requestFingerprint ||
            existing.userId !== userId ||
            existing.targetPaymentId !== paymentId ||
            existing.actorUserId !== adminId ||
            existing.actorRole !== Role.ADMIN
          ) {
            throw new ConflictException(
              '이미 다른 이용기간 변경에 사용된 요청입니다. 새 미리보기와 요청으로 다시 시도해주세요.',
            );
          }
          // Do not compare historical receipts with today's mutable payment state.
          return this.toResponse(existing, true);
        }

        const prepared = await this.preview.prepareApply(
          tx,
          adminId,
          paymentId,
          input,
        );
        if (prepared.response.userId !== userId) throw this.changed();
        const changes = prepared.response.changes;
        this.assertChanges(changes, paymentId);
        const occurredAt = new Date();
        await this.assertReplayEvidence(tx, userId, changes, occurredAt);

        for (const change of changes) {
          const updated = await tx.payment.updateMany({
            where: {
              id: change.paymentId,
              userId,
              kind: 'MEMBERSHIP',
              status: PaymentStatus.PAID,
              periodStart: new Date(change.before.startAt),
              periodEnd: new Date(change.before.endAtExclusive),
            },
            // Financial facts, original snapshots, and all grants remain untouched.
            data: {
              periodStart: new Date(change.after.startAt),
              periodEnd: new Date(change.after.endAtExclusive),
            },
          });
          if (updated.count !== 1) throw this.changed();
        }

        const saved = await tx.membershipPeriodAdjustment.create({
          data: {
            userId,
            targetPaymentId: paymentId,
            actorUserId: adminId,
            actorRole: Role.ADMIN,
            reason: input.reason.trim(),
            occurredAt,
            requestId,
            requestFingerprint,
            items: {
              create: changes.map((change) => ({
                paymentId: change.paymentId,
                kind: change.kind,
                beforeStartAt: new Date(change.before.startAt),
                beforeEndAtExclusive: new Date(change.before.endAtExclusive),
                afterStartAt: new Date(change.after.startAt),
                afterEndAtExclusive: new Date(change.after.endAtExclusive),
              })),
            },
          },
          select: adjustmentSelect,
        });
        const membershipWindow = await rebuildMembershipWindow(
          tx,
          userId,
          occurredAt,
        );
        await tx.user.update({
          where: { id: userId },
          data: membershipWindow,
        });
        const result = this.toResponse(saved, false);
        // Fail/roll back if the original receipt expired or crossed Seoul midnight.
        prepared.assertFresh();
        return result;
      },
      '이용기간 또는 이용 기록이 동시에 변경되었습니다. 다시 미리보기를 확인해주세요.',
      ['P2034', 'P2002'],
    );

    // A committed save must not appear to have failed because a provider is down.
    // Repeat on replay so a lost response can also retry access reconciliation.
    const refreshes = await Promise.allSettled([
      Promise.resolve().then(() =>
        this.eventsGateway.refreshUserSockets(response.userId),
      ),
      Promise.resolve().then(() =>
        this.camSessions.revokeMemberAccess(response.userId),
      ),
    ]);
    for (const refresh of refreshes) {
      if (refresh.status === 'rejected') {
        this.logger.warn(
          `Membership period saved; access reconciliation needs retry. adjustmentId=${response.adjustmentId}`,
        );
      }
    }
    return response;
  }

  private validateRequest(input: MembershipPeriodApplyInput): void {
    if (
      !input ||
      typeof input.requestId !== 'string' ||
      !UUID_V4.test(input.requestId) ||
      typeof input.previewToken !== 'string' ||
      input.previewToken.length > 4096 ||
      !/^mpp1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(input.previewToken) ||
      typeof input.startDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.startDate) ||
      (input.endDateInclusive !== undefined &&
        (typeof input.endDateInclusive !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}$/.test(input.endDateInclusive))) ||
      typeof input.reason !== 'string' ||
      !input.reason.trim() ||
      input.reason.length > 500
    ) {
      throw new BadRequestException(
        '변경 날짜, 사유, 미리보기 확인 정보와 요청 ID를 확인해주세요.',
      );
    }
  }

  private async assertReplayEvidence(
    tx: Prisma.TransactionClient,
    userId: string,
    changes: MembershipPeriodPreviewChange[],
    occurredAt: Date,
  ): Promise<void> {
    for (const change of changes) {
      const payment = await tx.payment.findUnique({
        where: { id: change.paymentId },
        select: {
          id: true,
          kind: true,
          userId: true,
          periodStart: true,
          periodEnd: true,
          originalPeriodStart: true,
          originalPeriodEnd: true,
          originalPeriodCapturedAt: true,
        },
      });
      if (
        !payment ||
        payment.kind !== 'MEMBERSHIP' ||
        payment.userId !== userId
      )
        throw this.changed();
      await resolvePaymentReplayPeriod(tx, payment);
      const latest = await tx.membershipPeriodAdjustmentItem.findFirst({
        where: { paymentId: payment.id },
        orderBy: { adjustment: { occurredAt: 'desc' } },
        select: {
          afterStartAt: true,
          afterEndAtExclusive: true,
          adjustment: { select: { occurredAt: true } },
        },
      });
      if (
        latest &&
        (latest.adjustment.occurredAt >= occurredAt ||
          latest.afterStartAt.getTime() !== payment.periodStart?.getTime() ||
          latest.afterEndAtExclusive.getTime() !== payment.periodEnd?.getTime())
      ) {
        throw new ConflictException(
          '기존 이용기간 변경 이력을 안전하게 연결할 수 없습니다. 잠시 후 결제 내역을 다시 확인해주세요.',
        );
      }
    }
  }

  private toResponse(
    saved: SavedAdjustment,
    replayed: boolean,
  ): MembershipPeriodApplyResponse {
    const changes = saved.items.map((item) => ({
      paymentId: item.paymentId,
      kind: item.kind,
      before: this.displayPeriod(item.beforeStartAt, item.beforeEndAtExclusive),
      after: this.displayPeriod(item.afterStartAt, item.afterEndAtExclusive),
      beforeDays:
        (item.beforeEndAtExclusive.getTime() - item.beforeStartAt.getTime()) /
        DAY_MS,
      afterDays:
        (item.afterEndAtExclusive.getTime() - item.afterStartAt.getTime()) /
        DAY_MS,
    }));
    this.assertChanges(changes, saved.targetPaymentId);
    if (
      saved.actorRole !== Role.ADMIN ||
      !saved.reason.trim() ||
      !Number.isFinite(saved.occurredAt.getTime())
    )
      throw this.changed();
    changes.sort(
      (left, right) =>
        Number(right.kind === 'DIRECT') - Number(left.kind === 'DIRECT') ||
        left.after.startAt.localeCompare(right.after.startAt) ||
        left.paymentId.localeCompare(right.paymentId),
    );
    return {
      status: 'APPLIED',
      replayed,
      adjustmentId: saved.id,
      requestId: saved.requestId,
      userId: saved.userId,
      targetPaymentId: saved.targetPaymentId,
      actorUserId: saved.actorUserId,
      actorRole: 'ADMIN',
      occurredAt: saved.occurredAt.toISOString(),
      reason: saved.reason,
      timeZone: 'Asia/Seoul',
      changes,
    };
  }

  private displayPeriod(start: Date, end: Date): MembershipTimelinePeriod {
    const days = (end.getTime() - start.getTime()) / DAY_MS;
    if (
      !Number.isSafeInteger(days) ||
      days <= 0 ||
      startOfSeoulDay(start).getTime() !== start.getTime() ||
      startOfSeoulDay(end).getTime() !== end.getTime()
    )
      throw this.changed();
    return {
      startAt: start.toISOString(),
      endAtExclusive: end.toISOString(),
      startDate: seoulDateOnly(start).toISOString().slice(0, 10),
      endDateInclusive: seoulDateOnly(addSeoulDays(end, -1))
        .toISOString()
        .slice(0, 10),
    };
  }

  private assertChanges(
    changes: MembershipPeriodPreviewChange[],
    targetPaymentId: string,
  ): void {
    if (
      !changes.length ||
      new Set(changes.map((change) => change.paymentId)).size !==
        changes.length ||
      changes.filter((change) => change.kind === 'DIRECT').length !== 1 ||
      changes.some(
        (change) =>
          (change.kind === 'DIRECT'
            ? change.paymentId !== targetPaymentId
            : change.kind !== 'REFLOW' ||
              change.paymentId === targetPaymentId ||
              change.beforeDays !== change.afterDays) ||
          (change.before.startAt === change.after.startAt &&
            change.before.endAtExclusive === change.after.endAtExclusive),
      )
    )
      throw this.changed();
  }

  private changed(): ConflictException {
    return new ConflictException(
      '이용기간 또는 변경 이력을 다시 확인해야 합니다. 새 미리보기로 다시 시도해주세요.',
    );
  }
}
