import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  LeaveStatus,
  LeaveType,
  Prisma,
  Role,
  SpecialLeaveType,
  type LeaveApplicationOperation,
} from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../../../database/prisma.service';
import { fenceMemberActivity } from '../../../database/member-activity-fence';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import type { ApplyMemberLeaveInput } from '../../../libs/dto/leave/leave-application.input';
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

type ApplicationRequest = {
  requestId: string;
  dates: string[];
  slots: number[];
  reason: string;
};
type StoredApplicationResult = {
  operationId: string;
  requestId: string;
  userId: string;
  occurredAt: string;
  created: Array<{
    source: 'SPECIAL';
    sourceId: string;
    date: string;
    slots: number[];
    reason: string;
    type: 'GENERIC';
  }>;
};
export type LeaveApplicationResult = StoredApplicationResult & {
  replayed: boolean;
};

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class LeaveApplicationService {
  private readonly logger = new Logger(LeaveApplicationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
    private readonly verifiedAttendance: VerifiedAttendanceService,
  ) {}

  public async apply(
    rawUserId: string,
    input: ApplyMemberLeaveInput,
    authUser: JwtPayload,
  ): Promise<LeaveApplicationResult> {
    // Detach every caller-owned value before the first await, including actor.
    const request = this.normalize(input);
    const userId = this.uuid(rawUserId, '회원');
    if (
      !authUser ||
      authUser.role !== Role.ADMIN ||
      typeof authUser.userId !== 'string' ||
      !UUID_V4.test(authUser.userId)
    ) {
      throw new ForbiddenException('관리자만 휴무를 신청할 수 있습니다.');
    }
    const actorUserId = authUser.userId.toLowerCase();
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          version: 1,
          userId,
          actorUserId,
          type: SpecialLeaveType.GENERIC,
          request,
        }),
      )
      .digest('hex');

    // Saved attempts are read-only: never re-evaluate today's date, timetable,
    // cancellations or later applications, and never resurrect their sources.
    const replay = await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await this.assertAdmin(tx, actorUserId);
        const existing = await tx.leaveApplicationOperation.findUnique({
          where: { requestId: request.requestId },
        });
        return existing
          ? this.replay(existing, userId, actorUserId, fingerprint, request)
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
        const existing = await tx.leaveApplicationOperation.findUnique({
          where: { requestId: request.requestId },
        });
        if (existing)
          return {
            result: this.replay(
              existing,
              userId,
              actorUserId,
              fingerprint,
              request,
            ),
            branchId: member.branchId,
          };

        const occurredAt = new Date();
        const today = todayInSeoul(occurredAt);
        const dates = request.dates.map(parseLeaveDate);
        if (dates.some((date) => date < today)) {
          throw new BadRequestException('오늘 이후 날짜만 신청할 수 있습니다.');
        }
        const timetable = await tx.timetable.findMany({
          orderBy: { slot: 'asc' },
        });
        const studySlots = new Set(
          ordinaryLeaveSlots(LeaveType.FULL, timetable),
        );
        if (request.slots.some((slot) => !studySlots.has(slot))) {
          throw new BadRequestException(
            '현재 시간표의 공부 교시를 선택해 주세요.',
          );
        }
        await this.assertUncovered(tx, userId, dates, request.slots, timetable);

        const result: StoredApplicationResult = {
          operationId: randomUUID(),
          requestId: request.requestId,
          userId,
          occurredAt: occurredAt.toISOString(),
          created: request.dates.map((date) => ({
            source: 'SPECIAL',
            sourceId: randomUUID(),
            date,
            slots: [...request.slots],
            reason: request.reason,
            type: 'GENERIC',
          })),
        };
        await tx.leaveApplicationOperation.create({
          data: {
            id: result.operationId,
            requestId: request.requestId,
            userId,
            actorUserId,
            actorRole: Role.ADMIN,
            requestFingerprint: fingerprint,
            requested: request,
            result,
            occurredAt,
          },
        });
        await tx.specialLeave.createMany({
          data: result.created.map((leave) => ({
            id: leave.sourceId,
            userId,
            date: parseLeaveDate(leave.date),
            slots: leave.slots,
            reason: leave.reason,
            type: SpecialLeaveType.GENERIC,
            isRecurring: false,
            isActive: true,
            createdBy: actorUserId,
            branchId: member.branchId,
            applicationOperationId: result.operationId,
          })),
        });

        if (request.dates.includes(leaveDateKey(today))) {
          await this.verifiedAttendance.reconcileEndedMemberDateInTransaction(
            tx,
            userId,
            today,
            occurredAt,
            request.slots,
          );
        }
        // Crossing Seoul midnight must not silently create a historical leave.
        if (todayInSeoul().getTime() !== today.getTime()) {
          throw new ConflictException(
            '날짜가 변경되었습니다. 신청 날짜를 확인하고 다시 시도해 주세요.',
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

    if (!committed.result.replayed)
      this.emitUpdated(committed.result, committed.branchId);
    return committed.result;
  }

  private async assertUncovered(
    tx: Prisma.TransactionClient,
    userId: string,
    dates: Date[],
    slots: number[],
    timetable: readonly TimetableWindow[],
  ): Promise<void> {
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
    const requested = new Set(slots);
    const assertNoOverlap = (date: Date, effective: number[]) => {
      if (effective.some((slot) => requested.has(slot))) {
        throw new ConflictException(
          `${leaveDateKey(date)}에 이미 적용된 휴무가 있습니다. 날짜와 교시를 확인해 주세요.`,
        );
      }
    };
    for (const leave of ordinary)
      assertNoOverlap(
        leave.date,
        remainingLeaveSlots(
          ordinaryLeaveSlots(leave.leaveType, timetable),
          leave.slotCancellations,
          leave.date,
        ),
      );
    for (const leave of special)
      assertNoOverlap(
        leave.date,
        remainingLeaveSlots(leave.slots, leave.slotCancellations, leave.date),
      );
    for (const leave of fixed)
      for (const date of dates) {
        if (
          fixedLeaveAppliesOn(leave, date) &&
          !leave.exceptions.some(
            (exception) => exception.date.getTime() === date.getTime(),
          )
        ) {
          assertNoOverlap(
            date,
            remainingLeaveSlots(leave.slots, leave.slotCancellations, date),
          );
        }
      }
  }

  private replay(
    operation: LeaveApplicationOperation,
    userId: string,
    actorUserId: string,
    fingerprint: string,
    request: ApplicationRequest,
  ): LeaveApplicationResult {
    if (
      operation.userId !== userId ||
      operation.actorUserId !== actorUserId ||
      operation.actorRole !== Role.ADMIN ||
      operation.requestFingerprint !== fingerprint
    ) {
      throw new ConflictException(
        '이미 사용된 요청 번호입니다. 원래 신청 요청을 확인해 주세요.',
      );
    }
    const result = operation.result as unknown as StoredApplicationResult;
    if (
      !result ||
      result.operationId !== operation.id ||
      result.requestId !== operation.requestId ||
      result.userId !== userId ||
      result.occurredAt !== operation.occurredAt.toISOString() ||
      !Array.isArray(result.created) ||
      result.created.length !== request.dates.length ||
      new Set(result.created.map((item) => item?.sourceId)).size !==
        request.dates.length ||
      result.created.some(
        (item, index) =>
          !item ||
          item.source !== 'SPECIAL' ||
          item.type !== 'GENERIC' ||
          typeof item.sourceId !== 'string' ||
          !UUID_V4.test(item.sourceId) ||
          item.date !== request.dates[index] ||
          item.reason !== request.reason ||
          JSON.stringify(item.slots) !== JSON.stringify(request.slots),
      )
    ) {
      throw new ConflictException(
        '저장된 신청 결과를 확인할 수 없습니다. 관리자에게 문의해 주세요.',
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
      throw new ForbiddenException('관리자만 휴무를 신청할 수 있습니다.');
    }
  }

  private normalize(input: unknown): ApplicationRequest {
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some(
        (key) => !['requestId', 'dates', 'slots', 'reason'].includes(key),
      )
    ) {
      throw new BadRequestException('휴무 신청 항목을 확인해 주세요.');
    }
    const value = input as Record<string, unknown>;
    if (
      !Array.isArray(value.dates) ||
      value.dates.length < 1 ||
      value.dates.length > 42 ||
      value.dates.some((date) => typeof date !== 'string') ||
      new Set(value.dates).size !== value.dates.length
    ) {
      throw new BadRequestException(
        '중복 없이 1개 이상 42개 이하의 날짜를 선택해 주세요.',
      );
    }
    const dates = (value.dates as string[])
      .map((date) => leaveDateKey(parseLeaveDate(date)))
      .sort();
    if (
      !Array.isArray(value.slots) ||
      value.slots.length < 1 ||
      value.slots.length > 100 ||
      value.slots.some(
        (slot) =>
          typeof slot !== 'number' ||
          !Number.isInteger(slot) ||
          slot < 1 ||
          slot > 2147483647,
      ) ||
      new Set(value.slots).size !== value.slots.length
    ) {
      throw new BadRequestException('중복 없이 공부 교시를 선택해 주세요.');
    }
    if (
      typeof value.reason !== 'string' ||
      !value.reason.trim() ||
      value.reason.length > 500
    ) {
      throw new BadRequestException(
        '휴무 사유를 1자 이상 500자 이하로 입력해 주세요.',
      );
    }
    return {
      requestId: this.uuid(value.requestId, '요청'),
      dates,
      slots: [...(value.slots as number[])].sort((a, b) => a - b),
      reason: value.reason.trim(),
    };
  }

  private uuid(value: unknown, label: string): string {
    if (typeof value !== 'string' || !UUID_V4.test(value)) {
      throw new BadRequestException(`${label} 번호가 올바르지 않습니다.`);
    }
    return value.toLowerCase();
  }

  private emitUpdated(
    result: LeaveApplicationResult,
    branchId: string | null,
  ): void {
    const event = {
      userId: result.userId,
      action: 'LEAVE_APPLIED',
      operationId: result.operationId,
      dates: result.created.map((leave) => leave.date),
    };
    try {
      this.events.emitToManagers('leave:updated', event, branchId);
    } catch {
      this.logger.warn('Committed leave application manager refresh failed.');
    }
    try {
      this.events.emitToUser(result.userId, 'leave:updated', event);
    } catch {
      this.logger.warn('Committed leave application member refresh failed.');
    }
  }
}
