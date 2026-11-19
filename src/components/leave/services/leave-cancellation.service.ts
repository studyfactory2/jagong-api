import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  LeaveCancellationKind,
  LeaveStatus,
  LeaveType,
  Prisma,
  Role,
  type LeaveCancellationOperation,
} from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../../../database/prisma.service';
import { fenceMemberActivity } from '../../../database/member-activity-fence';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import type {
  CancelLeaveDatesInput,
  CancelLeaveSlotInput,
} from '../../../libs/dto/leave/leave-cancellation.input';
import type { JwtPayload } from '../../../libs/dto/user/user';
import { VerifiedAttendanceService } from '../../attendance/services/verified-attendance.service';
import { EventsGateway } from '../../realtime/events.gateway';
import type { TimetableWindow } from '../../timetable/domain/timetable-window';
import { fixedLeaveAppliesOn } from '../domain/fixed-leave';
import {
  ordinaryLeaveSlots,
  remainingLeaveSlots,
} from '../domain/leave-coverage';
import {
  leaveDateKey,
  parseLeaveDate,
  todayInSeoul,
} from '../domain/leave-date';

type CancellationSource = 'LEAVE_REQUEST' | 'FIXED' | 'SPECIAL';
type SlotRequest = {
  requestId: string;
  source: CancellationSource;
  sourceId: string;
  date: string;
  slot: number;
};
type DatesRequest = { requestId: string; dates: string[] };
type CancellationTarget = {
  source: CancellationSource;
  sourceId: string;
  date: Date;
  originalSlots: number[];
  remainingSlots: number[];
  active: boolean;
};
type CancellationChange = {
  source: CancellationSource;
  sourceId: string;
  date: string;
  cancelledSlots: number[];
  wholeOccurrence: boolean;
};
type StoredCancellationResult = {
  operationId: string;
  requestId: string;
  userId: string;
  kind: LeaveCancellationKind;
  occurredAt: string;
  changed: boolean;
  changes: CancellationChange[];
};
export type LeaveCancellationResult = StoredCancellationResult & {
  replayed: boolean;
};

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SOURCES: readonly string[] = ['LEAVE_REQUEST', 'FIXED', 'SPECIAL'];

@Injectable()
export class LeaveCancellationService {
  private readonly logger = new Logger(LeaveCancellationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
    private readonly verifiedAttendance: VerifiedAttendanceService,
  ) {}

  public async cancelSlot(
    userId: string,
    input: CancelLeaveSlotInput,
    authUser: JwtPayload,
  ): Promise<LeaveCancellationResult> {
    const request = this.normalizeSlotRequest(input);
    return await this.cancel(
      userId,
      request,
      LeaveCancellationKind.SLOT,
      authUser,
    );
  }

  public async cancelDates(
    userId: string,
    input: CancelLeaveDatesInput,
    authUser: JwtPayload,
  ): Promise<LeaveCancellationResult> {
    const request = this.normalizeDatesRequest(input);
    return await this.cancel(
      userId,
      request,
      LeaveCancellationKind.DATES,
      authUser,
    );
  }

  private async cancel(
    rawUserId: string,
    request: SlotRequest | DatesRequest,
    kind: LeaveCancellationKind,
    authUser: JwtPayload,
  ): Promise<LeaveCancellationResult> {
    const userId = this.uuid(rawUserId, '회원');
    if (
      !authUser ||
      authUser.role !== Role.ADMIN ||
      typeof authUser.userId !== 'string' ||
      !UUID_V4.test(authUser.userId)
    ) {
      throw new ForbiddenException('관리자만 휴무를 취소할 수 있습니다.');
    }
    const actorUserId = authUser.userId.toLowerCase();
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({ version: 1, userId, actorUserId, kind, request }),
      )
      .digest('hex');

    // Resolve an uncertain saved attempt without locking the member, reading a
    // new timetable, or selecting leave created after that attempt committed.
    const replay = await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await this.assertAdmin(tx, actorUserId);
        const existing = await tx.leaveCancellationOperation.findUnique({
          where: { requestId: request.requestId },
        });
        return existing
          ? this.replay(existing, userId, actorUserId, kind, fingerprint)
          : null;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    if (replay) return replay;

    const committed = await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        await this.assertAdmin(tx, actorUserId);
        const member = await tx.user.findUnique({
          where: { id: userId },
          select: { role: true, branchId: true },
        });
        if (!member || member.role !== Role.MEMBER) {
          throw new NotFoundException('회원을 찾을 수 없습니다.');
        }
        const existing = await tx.leaveCancellationOperation.findUnique({
          where: { requestId: request.requestId },
        });
        if (existing) {
          return {
            result: this.replay(
              existing,
              userId,
              actorUserId,
              kind,
              fingerprint,
            ),
            branchId: member.branchId,
          };
        }

        const timetable = await tx.timetable.findMany({
          orderBy: { slot: 'asc' },
        });
        const targets =
          kind === LeaveCancellationKind.SLOT
            ? [
                await this.slotTarget(
                  tx,
                  userId,
                  request as SlotRequest,
                  timetable,
                ),
              ]
            : await this.dateTargets(
                tx,
                userId,
                request as DatesRequest,
                timetable,
              );
        const changes = this.planChanges(targets, request, kind);
        const occurredAt = new Date();
        const result: StoredCancellationResult = {
          operationId: randomUUID(),
          requestId: request.requestId,
          userId,
          kind,
          occurredAt: occurredAt.toISOString(),
          changed: changes.length > 0,
          changes,
        };

        // Persist no-op receipts too. A later new leave must not be swept into
        // a retry of an earlier empty selected-date cancellation.
        await tx.leaveCancellationOperation.create({
          data: {
            id: result.operationId,
            requestId: request.requestId,
            userId,
            actorUserId,
            actorRole: Role.ADMIN,
            kind,
            requestFingerprint: fingerprint,
            requested: request,
            result,
            occurredAt,
          },
        });
        for (const change of changes) {
          await this.applyChange(tx, change, result.operationId, actorUserId);
        }

        // Admins may cancel a historical occurrence, but this endpoint does not
        // backfill historical attendance. Existing manual marks and study facts
        // retain their authority in today's ended-period reconciliation.
        const today = todayInSeoul(occurredAt);
        const todayKey = leaveDateKey(today);
        const affectedSlots = [
          ...new Set(
            changes
              .filter((change) => change.date === todayKey)
              .flatMap((change) => change.cancelledSlots),
          ),
        ];
        if (affectedSlots.length > 0) {
          await this.verifiedAttendance.reconcileEndedMemberDateInTransaction(
            tx,
            userId,
            today,
            occurredAt,
            affectedSlots,
          );
        }
        return {
          result: { ...result, replayed: false },
          branchId: member.branchId,
        };
      },
      '휴무가 동시에 변경되었습니다. 같은 요청으로 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );
    if (committed.result.changed && !committed.result.replayed) {
      this.emitUpdated(committed.result, committed.branchId);
    }
    return committed.result;
  }

  private async slotTarget(
    tx: Prisma.TransactionClient,
    userId: string,
    request: SlotRequest,
    timetable: readonly TimetableWindow[],
  ): Promise<CancellationTarget> {
    const date = parseLeaveDate(request.date);
    if (!ordinaryLeaveSlots(LeaveType.FULL, timetable).includes(request.slot)) {
      throw new BadRequestException('현재 시간표의 공부 교시를 선택해 주세요.');
    }
    const include = { slotCancellations: { where: { date } } } as const;
    let target: CancellationTarget;
    if (request.source === 'LEAVE_REQUEST') {
      const leave = await tx.leaveRequest.findUnique({
        where: { id: request.sourceId },
        include,
      });
      if (
        !leave ||
        leave.userId !== userId ||
        leave.date.getTime() !== date.getTime()
      ) {
        throw new NotFoundException(
          '해당 회원과 날짜의 휴가를 찾을 수 없습니다.',
        );
      }
      const originalSlots = ordinaryLeaveSlots(leave.leaveType, timetable);
      target = {
        source: request.source,
        sourceId: leave.id,
        date,
        originalSlots,
        remainingSlots: remainingLeaveSlots(
          originalSlots,
          leave.slotCancellations,
          date,
        ),
        active:
          leave.status === LeaveStatus.APPROVED ||
          leave.status === LeaveStatus.PENDING,
      };
    } else if (request.source === 'SPECIAL') {
      const leave = await tx.specialLeave.findUnique({
        where: { id: request.sourceId },
        include,
      });
      if (
        !leave ||
        leave.userId !== userId ||
        leave.date.getTime() !== date.getTime()
      ) {
        throw new NotFoundException(
          '해당 회원과 날짜의 특별 일정을 찾을 수 없습니다.',
        );
      }
      target = {
        source: request.source,
        sourceId: leave.id,
        date,
        originalSlots: leave.slots,
        remainingSlots: remainingLeaveSlots(
          leave.slots,
          leave.slotCancellations,
          date,
        ),
        active: leave.isActive,
      };
    } else {
      const leave = await tx.fixedLeave.findUnique({
        where: { id: request.sourceId },
        include: { ...include, exceptions: { where: { date } } },
      });
      if (!leave || leave.userId !== userId) {
        throw new NotFoundException(
          '해당 회원의 고정 휴무를 찾을 수 없습니다.',
        );
      }
      if (!fixedLeaveAppliesOn(leave, date)) {
        throw new BadRequestException(
          '해당 날짜에는 적용되는 고정 휴무가 없습니다.',
        );
      }
      target = {
        source: request.source,
        sourceId: leave.id,
        date,
        originalSlots: leave.slots,
        remainingSlots: remainingLeaveSlots(
          leave.slots,
          leave.slotCancellations,
          date,
        ),
        active: leave.exceptions.length === 0,
      };
    }
    if (!target.originalSlots.includes(request.slot)) {
      throw new BadRequestException(
        '선택한 휴무에 포함된 교시만 취소할 수 있습니다.',
      );
    }
    return target;
  }

  private async dateTargets(
    tx: Prisma.TransactionClient,
    userId: string,
    request: DatesRequest,
    timetable: readonly TimetableWindow[],
  ): Promise<CancellationTarget[]> {
    const dates = request.dates.map(parseLeaveDate);
    const include = {
      slotCancellations: { where: { date: { in: dates } } },
    } as const;
    const [ordinary, special, fixed] = await Promise.all([
      tx.leaveRequest.findMany({
        where: {
          userId,
          date: { in: dates },
          status: { in: [LeaveStatus.APPROVED, LeaveStatus.PENDING] },
        },
        include,
      }),
      tx.specialLeave.findMany({
        where: { userId, date: { in: dates }, isActive: true },
        include,
      }),
      tx.fixedLeave.findMany({
        where: {
          userId,
          OR: [
            { isActive: true, cancelledFromDate: null },
            { cancelledFromDate: { gt: dates[0] } },
          ],
        },
        include: { ...include, exceptions: { where: { date: { in: dates } } } },
      }),
    ]);
    const targets: CancellationTarget[] = [
      ...ordinary.map((leave) => {
        const originalSlots = ordinaryLeaveSlots(leave.leaveType, timetable);
        return {
          source: 'LEAVE_REQUEST' as const,
          sourceId: leave.id,
          date: leave.date,
          originalSlots,
          remainingSlots: remainingLeaveSlots(
            originalSlots,
            leave.slotCancellations,
            leave.date,
          ),
          active: true,
        };
      }),
      ...special.map((leave) => ({
        source: 'SPECIAL' as const,
        sourceId: leave.id,
        date: leave.date,
        originalSlots: leave.slots,
        remainingSlots: remainingLeaveSlots(
          leave.slots,
          leave.slotCancellations,
          leave.date,
        ),
        active: true,
      })),
    ];
    for (const leave of fixed) {
      for (const date of dates) {
        if (
          !fixedLeaveAppliesOn(leave, date) ||
          leave.exceptions.some(
            (exception) => exception.date.getTime() === date.getTime(),
          )
        )
          continue;
        targets.push({
          source: 'FIXED',
          sourceId: leave.id,
          date,
          originalSlots: leave.slots,
          remainingSlots: remainingLeaveSlots(
            leave.slots,
            leave.slotCancellations,
            date,
          ),
          active: true,
        });
      }
    }
    return targets.sort(
      (left, right) =>
        left.date.getTime() - right.date.getTime() ||
        left.source.localeCompare(right.source) ||
        left.sourceId.localeCompare(right.sourceId),
    );
  }

  private planChanges(
    targets: CancellationTarget[],
    request: SlotRequest | DatesRequest,
    kind: LeaveCancellationKind,
  ): CancellationChange[] {
    return targets.flatMap((target) => {
      if (!target.active) return [];
      const cancelledSlots =
        kind === LeaveCancellationKind.DATES
          ? [...new Set(target.remainingSlots)].sort(
              (left, right) => left - right,
            )
          : target.remainingSlots.includes((request as SlotRequest).slot)
            ? [(request as SlotRequest).slot]
            : [];
      if (kind === LeaveCancellationKind.SLOT && cancelledSlots.length === 0)
        return [];
      return [
        {
          source: target.source,
          sourceId: target.sourceId,
          date: leaveDateKey(target.date),
          cancelledSlots,
          wholeOccurrence:
            kind === LeaveCancellationKind.DATES ||
            cancelledSlots.length === target.remainingSlots.length,
        },
      ];
    });
  }

  private async applyChange(
    tx: Prisma.TransactionClient,
    change: CancellationChange,
    operationId: string,
    actorUserId: string,
  ): Promise<void> {
    const date = parseLeaveDate(change.date);
    const slots = change.cancelledSlots.map((slot) => ({
      date,
      slot,
      operationId,
    }));
    if (change.source === 'LEAVE_REQUEST') {
      if (slots.length > 0) {
        await tx.leaveRequestSlotCancellation.createMany({
          data: slots.map((item) => ({
            ...item,
            leaveRequestId: change.sourceId,
          })),
        });
      }
      if (change.wholeOccurrence) {
        await tx.leaveRequest.update({
          where: { id: change.sourceId },
          data: { status: LeaveStatus.CANCELLED },
        });
      }
    } else if (change.source === 'SPECIAL') {
      if (slots.length > 0) {
        await tx.specialLeaveSlotCancellation.createMany({
          data: slots.map((item) => ({
            ...item,
            specialLeaveId: change.sourceId,
          })),
        });
      }
      if (change.wholeOccurrence) {
        await tx.specialLeave.update({
          where: { id: change.sourceId },
          data: { isActive: false },
        });
      }
    } else {
      if (slots.length > 0) {
        await tx.fixedLeaveSlotCancellation.createMany({
          data: slots.map((item) => ({
            ...item,
            fixedLeaveId: change.sourceId,
          })),
        });
      }
      if (change.wholeOccurrence) {
        // No upsert update: existing occurrence evidence keeps its first actor.
        await tx.fixedLeaveException.create({
          data: { fixedLeaveId: change.sourceId, date, createdBy: actorUserId },
        });
      }
    }
  }

  private replay(
    operation: LeaveCancellationOperation,
    userId: string,
    actorUserId: string,
    kind: LeaveCancellationKind,
    fingerprint: string,
  ): LeaveCancellationResult {
    if (
      operation.userId !== userId ||
      operation.actorUserId !== actorUserId ||
      operation.actorRole !== Role.ADMIN ||
      operation.kind !== kind ||
      operation.requestFingerprint !== fingerprint
    ) {
      throw new ConflictException(
        '이미 사용된 요청 번호입니다. 원래 취소 요청을 확인해 주세요.',
      );
    }
    const result = operation.result as unknown as StoredCancellationResult;
    if (
      !result ||
      result.operationId !== operation.id ||
      result.requestId !== operation.requestId ||
      result.userId !== userId ||
      result.kind !== kind ||
      result.occurredAt !== operation.occurredAt.toISOString() ||
      typeof result.changed !== 'boolean' ||
      !Array.isArray(result.changes) ||
      result.changed !== result.changes.length > 0
    ) {
      throw new ConflictException(
        '저장된 취소 결과를 확인할 수 없습니다. 관리자에게 문의해 주세요.',
      );
    }
    return { ...result, replayed: true };
  }

  private async assertAdmin(
    tx: Prisma.TransactionClient,
    actorUserId: string,
  ): Promise<void> {
    const actor = await tx.user.findUnique({
      where: { id: actorUserId },
      select: { role: true, isActive: true },
    });
    if (!actor || actor.role !== Role.ADMIN || !actor.isActive) {
      throw new ForbiddenException('관리자만 휴무를 취소할 수 있습니다.');
    }
  }

  private normalizeSlotRequest(input: unknown): SlotRequest {
    const value = this.object(input, [
      'requestId',
      'source',
      'sourceId',
      'date',
      'slot',
    ]);
    if (typeof value.source !== 'string' || !SOURCES.includes(value.source)) {
      throw new BadRequestException('취소할 휴무 종류가 올바르지 않습니다.');
    }
    if (typeof value.date !== 'string')
      throw new BadRequestException('날짜는 YYYY-MM-DD 형식이어야 합니다.');
    parseLeaveDate(value.date);
    if (
      typeof value.slot !== 'number' ||
      !Number.isInteger(value.slot) ||
      value.slot < 1 ||
      value.slot > 2147483647
    ) {
      throw new BadRequestException('취소할 교시가 올바르지 않습니다.');
    }
    return {
      requestId: this.uuid(value.requestId, '요청'),
      source: value.source as CancellationSource,
      sourceId: this.uuid(value.sourceId, '휴무'),
      date: value.date,
      slot: value.slot,
    };
  }

  private normalizeDatesRequest(input: unknown): DatesRequest {
    const value = this.object(input, ['requestId', 'dates']);
    if (
      !Array.isArray(value.dates) ||
      value.dates.length < 1 ||
      value.dates.length > 42 ||
      value.dates.some((date) => typeof date !== 'string')
    ) {
      throw new BadRequestException(
        '취소할 날짜를 1개 이상 42개 이하로 선택해 주세요.',
      );
    }
    const dates = value.dates as string[];
    for (const date of dates) parseLeaveDate(date);
    if (new Set(dates).size !== dates.length)
      throw new BadRequestException('중복된 날짜는 선택할 수 없습니다.');
    return {
      requestId: this.uuid(value.requestId, '요청'),
      dates: [...dates].sort(),
    };
  }

  private object(
    input: unknown,
    keys: readonly string[],
  ): Record<string, unknown> {
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some((key) => !keys.includes(key))
    ) {
      throw new BadRequestException('휴무 취소 요청 항목을 확인해 주세요.');
    }
    return input as Record<string, unknown>;
  }

  private uuid(value: unknown, label: string): string {
    if (typeof value !== 'string' || !UUID_V4.test(value))
      throw new BadRequestException(`${label} 번호가 올바르지 않습니다.`);
    return value.toLowerCase();
  }

  private emitUpdated(
    result: LeaveCancellationResult,
    branchId: string | null,
  ): void {
    const event = {
      userId: result.userId,
      action: 'LEAVE_COVERAGE_CANCELLED',
      operationId: result.operationId,
      dates: [...new Set(result.changes.map((change) => change.date))],
    };
    try {
      this.events.emitToManagers('leave:updated', event, branchId);
    } catch {
      this.logger.warn('Committed leave cancellation manager refresh failed.');
    }
    try {
      this.events.emitToUser(result.userId, 'leave:updated', event);
    } catch {
      this.logger.warn('Committed leave cancellation member refresh failed.');
    }
  }
}
