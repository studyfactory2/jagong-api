import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Role, type MembershipReviewResolution } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { fenceMemberActivity } from '../../../database/member-activity-fence';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { MembershipReviewApplyInput } from '../../../libs/dto/membership/membership-review-apply.input';
import type { MembershipReviewApplyResponse } from '../../../libs/dto/membership/membership-review-apply.response';
import type { MembershipTimelinePeriod } from '../../../libs/dto/membership/membership-timeline.response';
import {
  addSeoulDays,
  addSeoulMonths,
  parseSeoulDateOnly,
  seoulDateOnly,
  startOfSeoulDay,
} from '../../../libs/seoul-time';
import { EventsGateway } from '../../realtime/events.gateway';
import { CamSessionService } from '../../cam-session/cam-session.service';
import { hashMembershipPeriodPreviewValue } from '../domain/membership-period-preview-receipt';
import {
  assertPaidFirstWriteFresh,
  writeReviewResolutionGrantReflow,
} from '../domain/membership-grant-reflow-write';
import {
  membershipReviewPaymentFingerprint,
  membershipReviewRequestFingerprint,
  hasValidReviewResolutionReflowItems,
} from '../domain/membership-review-resolution-evidence';
import {
  rebuildMembershipWindow,
  setMembershipWindow,
} from '../domain/membership-window';
import { MembershipReviewPreviewService } from './membership-review-preview.service';

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const dayMs = 86_400_000;

@Injectable()
export class MembershipReviewApplyService {
  private readonly logger = new Logger(MembershipReviewApplyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly preview: MembershipReviewPreviewService,
    private readonly eventsGateway: EventsGateway,
    private readonly camSessions: CamSessionService,
  ) {}

  public async apply(
    adminId: string,
    paymentId: string,
    input: MembershipReviewApplyInput,
  ): Promise<MembershipReviewApplyResponse> {
    if (
      typeof adminId !== 'string' ||
      !uuid.test(adminId) ||
      typeof paymentId !== 'string' ||
      !uuid.test(paymentId) ||
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some(
        (key) =>
          !['startDate', 'reason', 'previewToken', 'requestId'].includes(key),
      ) ||
      typeof input.requestId !== 'string' ||
      !uuid.test(input.requestId) ||
      typeof input.previewToken !== 'string' ||
      input.previewToken.length > 4096 ||
      !/^mrp1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(input.previewToken) ||
      typeof input.startDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.startDate) ||
      !parseSeoulDateOnly(input.startDate) ||
      typeof input.reason !== 'string' ||
      !input.reason.trim() ||
      input.reason.length > 500
    ) {
      throw new BadRequestException(
        '시작일, 사유, 미리보기와 요청 ID를 확인해주세요.',
      );
    }
    // An uncertain retry keeps these exact primitives, including the original
    // receipt. Neither form edits nor an expired receipt create a new attempt.
    const actorId = adminId.toLowerCase();
    const targetPaymentId = paymentId.toLowerCase();
    const request = {
      requestId: input.requestId.toLowerCase(),
      startDate: input.startDate,
      reason: input.reason.trim(),
      previewToken: input.previewToken,
    };
    const previewReceiptHash = hashMembershipPeriodPreviewValue(
      request.previewToken,
    );
    const fingerprint = (userId: string) =>
      membershipReviewRequestFingerprint({
        actorUserId: actorId,
        userId,
        paymentId: targetPaymentId,
        startDate: request.startDate,
        reason: request.reason,
        previewReceiptHash,
      });
    const replay = async (
      tx: Prisma.TransactionClient,
    ): Promise<MembershipReviewApplyResponse | null> => {
      const saved = await tx.membershipReviewResolution.findUnique({
        where: { requestId: request.requestId },
      });
      if (!saved) return null;
      if (
        saved.paymentId !== targetPaymentId ||
        saved.actorUserId !== actorId ||
        saved.actorRole !== Role.ADMIN ||
        saved.requestFingerprint !== fingerprint(saved.userId) ||
        saved.previewReceiptHash !== previewReceiptHash
      ) {
        throw this.changed(
          '이미 다른 배정 요청에 사용된 요청 ID입니다. 원래 요청을 확인해주세요.',
        );
      }
      return await this.toResponse(tx, saved, true);
    };
    // Historical replay is genuinely read-only: do not fence or replan it.
    const initial = await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await this.assertAdmin(tx, actorId);
        const saved = await replay(tx);
        if (saved) return { saved, userId: saved.userId };
        const hint = await tx.payment.findUnique({
          where: { id: targetPaymentId },
          select: { userId: true },
        });
        if (!hint) throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
        if (!hint.userId)
          throw new BadRequestException(
            '회원에 연결된 결제만 이용기간을 배정할 수 있습니다.',
          );
        return { saved: null, userId: hint.userId };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const response =
      initial.saved ??
      (await runSerializableTransaction(
        this.prisma,
        async (tx) => {
          // The first data statement must fence the member, before any reads.
          await fenceMemberActivity(tx, initial.userId);
          await this.assertAdmin(tx, actorId);
          const saved = await replay(tx);
          if (saved) return saved;
          const requestCollision = await tx.membershipGrantReflow.findUnique({
            where: { requestId: request.requestId },
            select: { id: true },
          });
          if (requestCollision) throw this.changed();
          const prepared = await this.preview.prepareApply(
            tx,
            actorId,
            targetPaymentId,
            { startDate: request.startDate, reason: request.reason },
            request.previewToken,
          );
          const target = prepared.target;
          const proposal = prepared.response.proposal;
          if (
            target.userId !== initial.userId ||
            target.id !== targetPaymentId ||
            !proposal ||
            proposal.userId !== initial.userId ||
            !proposal.newPaidPeriod ||
            !proposal.accessWindow
          )
            throw this.changed();
          const occurredAt = new Date();
          assertPaidFirstWriteFresh(proposal, occurredAt);
          prepared.assertFresh();
          const afterStartAt = new Date(proposal.newPaidPeriod.startAt);
          const afterEndAtExclusive = new Date(
            proposal.newPaidPeriod.endAtExclusive,
          );
          this.display(afterStartAt, afterEndAtExclusive);
          if (
            addSeoulMonths(afterStartAt, target.planMonths).getTime() !==
            afterEndAtExclusive.getTime()
          )
            throw this.changed();
          const paymentFingerprint = membershipReviewPaymentFingerprint(target);
          const changed = await tx.payment.updateMany({
            where: {
              id: targetPaymentId,
              userId: initial.userId,
              kind: 'MEMBERSHIP',
              status: 'PAID',
              consultationId: null,
              manualRequestId: null,
              confirmedById: null,
              periodStart: null,
              periodEnd: null,
              originalPeriodStart: null,
              originalPeriodEnd: null,
              originalPeriodCapturedAt: null,
              reviewRequiredAt: target.reviewRequiredAt,
              updatedAt: target.updatedAt,
            },
            // Financial facts and the unknown original period are deliberately absent.
            data: {
              periodStart: afterStartAt,
              periodEnd: afterEndAtExclusive,
              reviewRequiredAt: null,
            },
          });
          if (changed.count !== 1) throw this.changed();
          const resolution = await tx.membershipReviewResolution.create({
            data: {
              paymentId: targetPaymentId,
              userId: initial.userId,
              actorUserId: actorId,
              actorRole: Role.ADMIN,
              reason: request.reason,
              occurredAt,
              requestId: request.requestId,
              requestFingerprint: fingerprint(initial.userId),
              previewReceiptHash,
              paymentFingerprint,
              requestedStartAt: parseSeoulDateOnly(request.startDate),
              beforeReviewRequiredAt: target.reviewRequiredAt,
              beforeStartAt: null,
              beforeEndAtExclusive: null,
              afterStartAt,
              afterEndAtExclusive,
              planMonths: target.planMonths,
              grantMovementCount: proposal.grantMovements.length,
            },
          });
          const payment = await tx.payment.findUniqueOrThrow({
            where: { id: targetPaymentId },
          });
          if (
            membershipReviewPaymentFingerprint(payment) !== paymentFingerprint
          )
            throw this.changed();
          await writeReviewResolutionGrantReflow(
            tx,
            payment,
            resolution,
            proposal,
            occurredAt,
          );
          const window = await rebuildMembershipWindow(
            tx,
            initial.userId,
            occurredAt,
          );
          if (
            !window.startDate ||
            !window.membershipEnd ||
            window.startDate.toISOString() !== proposal.accessWindow.startAt ||
            window.membershipEnd.toISOString() !==
              proposal.accessWindow.endAtExclusive
          )
            throw this.changed();
          await setMembershipWindow(
            tx,
            initial.userId,
            window.startDate,
            window.membershipEnd,
          );
          const result = await this.toResponse(tx, resolution, false);
          const completedAt = new Date();
          if (completedAt < occurredAt) throw this.changed();
          assertPaidFirstWriteFresh(proposal, completedAt);
          prepared.assertFresh();
          return result;
        },
        '이용기간 또는 이용 기록이 동시에 변경되었습니다. 다시 미리보기를 확인해주세요.',
        ['P2002', 'P2034'],
      ));

    const refreshes = await Promise.allSettled([
      Promise.resolve().then(() =>
        this.eventsGateway.refreshUserSockets(response.userId),
      ),
      Promise.resolve().then(() =>
        this.camSessions.revokeMemberAccess(response.userId),
      ),
    ]);
    if (refreshes.some((refresh) => refresh.status === 'rejected'))
      this.logger.warn(
        `Membership review resolved; access reconciliation needs retry. resolutionId=${response.resolutionId}`,
      );
    return response;
  }

  private async assertAdmin(
    tx: Prisma.TransactionClient,
    actorId: string,
  ): Promise<void> {
    const actor = await tx.user.findUnique({
      where: { id: actorId },
      select: { role: true, isActive: true },
    });
    if (actor?.role !== Role.ADMIN || !actor.isActive)
      throw new ForbiddenException(
        '활성 관리자만 이용기간을 배정할 수 있습니다.',
      );
  }

  private async toResponse(
    tx: Prisma.TransactionClient,
    saved: MembershipReviewResolution,
    replayed: boolean,
  ): Promise<MembershipReviewApplyResponse> {
    if (
      saved.actorRole !== Role.ADMIN ||
      !uuid.test(saved.id) ||
      !uuid.test(saved.userId) ||
      !uuid.test(saved.paymentId) ||
      !uuid.test(saved.actorUserId) ||
      !uuid.test(saved.requestId) ||
      !saved.reason.trim() ||
      saved.reason.length > 500 ||
      saved.beforeStartAt !== null ||
      saved.beforeEndAtExclusive !== null ||
      !Number.isFinite(saved.occurredAt.getTime()) ||
      !Number.isFinite(saved.beforeReviewRequiredAt.getTime()) ||
      !Number.isFinite(saved.requestedStartAt.getTime()) ||
      saved.beforeReviewRequiredAt > saved.occurredAt ||
      !Number.isInteger(saved.grantMovementCount) ||
      saved.grantMovementCount < 0 ||
      ![1, 2, 3].includes(saved.planMonths) ||
      !/^[0-9a-f]{64}$/.test(saved.paymentFingerprint) ||
      !/^[0-9a-f]{64}$/.test(saved.previewReceiptHash)
    )
      throw this.changed();
    const after = this.display(saved.afterStartAt, saved.afterEndAtExclusive);
    const requestedStartDate = seoulDateOnly(saved.requestedStartAt)
      .toISOString()
      .slice(0, 10);
    if (
      startOfSeoulDay(saved.requestedStartAt).getTime() !==
        saved.requestedStartAt.getTime() ||
      saved.afterStartAt < saved.requestedStartAt ||
      saved.requestedStartAt < startOfSeoulDay(saved.occurredAt) ||
      addSeoulMonths(saved.afterStartAt, saved.planMonths).getTime() !==
        saved.afterEndAtExclusive.getTime() ||
      saved.requestFingerprint !==
        membershipReviewRequestFingerprint({
          actorUserId: saved.actorUserId,
          userId: saved.userId,
          paymentId: saved.paymentId,
          startDate: requestedStartDate,
          reason: saved.reason,
          previewReceiptHash: saved.previewReceiptHash,
        })
    )
      throw this.changed();
    const audits = await tx.membershipGrantReflow.findMany({
      // Another payment's later UUID collision must not break a saved receipt.
      // New attempts check request collisions separately before writing.
      where: { triggerPaymentId: saved.paymentId },
      include: { items: { orderBy: { grantId: 'asc' } } },
    });
    if (audits.length !== (saved.grantMovementCount ? 1 : 0))
      throw this.changed();
    const audit = audits[0];
    if (
      audit &&
      (audit.source !== 'ADMIN_REVIEW_RESOLUTION' ||
        audit.policyVersion !== 1 ||
        audit.userId !== saved.userId ||
        audit.triggerPaymentId !== saved.paymentId ||
        audit.actorUserId !== saved.actorUserId ||
        audit.actorRole !== Role.ADMIN ||
        audit.reason !== saved.reason ||
        audit.occurredAt.getTime() !== saved.occurredAt.getTime() ||
        audit.requestId !== saved.requestId ||
        audit.requestFingerprint !== saved.requestFingerprint ||
        audit.items.length !== saved.grantMovementCount ||
        !hasValidReviewResolutionReflowItems(audit, audit.items, saved) ||
        new Set(audit.items.map((item) => item.grantId)).size !==
          saved.grantMovementCount)
    )
      throw this.changed();
    const grantMovements = (audit?.items ?? []).map((item) => {
      const before = this.display(
        item.beforeStartAt,
        item.beforeEndAtExclusive,
      );
      const after = this.display(item.afterStartAt, item.afterEndAtExclusive);
      if (
        item.beforeStartAt <= saved.occurredAt ||
        item.afterStartAt <= item.beforeStartAt ||
        item.afterStartAt < saved.afterEndAtExclusive ||
        item.beforeEndAtExclusive.getTime() - item.beforeStartAt.getTime() !==
          item.afterEndAtExclusive.getTime() - item.afterStartAt.getTime()
      )
        throw this.changed();
      return { grantId: item.grantId, before, after };
    });
    return {
      status: 'APPLIED',
      replayed,
      resolutionId: saved.id,
      requestId: saved.requestId,
      targetPaymentId: saved.paymentId,
      userId: saved.userId,
      actorUserId: saved.actorUserId,
      actorRole: 'ADMIN',
      reason: saved.reason,
      occurredAt: saved.occurredAt.toISOString(),
      timeZone: 'Asia/Seoul',
      requestedStartDate,
      previousReviewRequiredAt: saved.beforeReviewRequiredAt.toISOString(),
      before: null,
      after,
      grantMovements,
    };
  }

  private display(start: Date, end: Date): MembershipTimelinePeriod {
    const days = (end.getTime() - start.getTime()) / dayMs;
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

  private changed(
    message = '이용기간 배정 정보가 변경되었거나 안전하게 확인할 수 없습니다. 다시 미리보기를 확인해주세요.',
  ): ConflictException {
    return new ConflictException({
      code: 'MEMBERSHIP_REVIEW_CHANGED',
      message,
    });
  }
}
