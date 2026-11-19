import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  DayOfWeek,
  Prisma,
  Role,
  type FixedLeaveApplicationOperation,
} from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../../../database/prisma.service';
import { fenceMemberActivity } from '../../../database/member-activity-fence';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import type { CreateFixedLeaveInput } from '../../../libs/dto/leave/leave.input';
import type { JwtPayload } from '../../../libs/dto/user/user';
import { assertManagerCanAccessBranch } from '../../auth/branch-scope';
import { VerifiedAttendanceService } from '../../attendance/services/verified-attendance.service';
import { EventsGateway } from '../../realtime/events.gateway';
import { fixedLeaveAppliesOn } from '../domain/fixed-leave';
import {
  leaveDateKey,
  parseLeaveDate,
  todayInSeoul,
} from '../domain/leave-date';

type FixedApplicationRequest = {
  requestId: string;
  userId: string;
  dayOfWeek: DayOfWeek;
  slots: number[];
  reason: string;
  startDate: string | null;
  endDate: string | null;
};
type Actor = { userId: string; role: Role };
type StoredFixedApplicationResult = {
  operationId: string;
  requestId: string;
  userId: string;
  occurredAt: string;
  created: {
    source: 'FIXED';
    sourceId: string;
    branchId: string | null;
    dayOfWeek: DayOfWeek;
    slots: number[];
    reason: string;
    startDate: string | null;
    endDate: string | null;
  };
};
export type FixedLeaveApplicationResult = StoredFixedApplicationResult & {
  replayed: boolean;
};

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class FixedLeaveApplicationService {
  private readonly logger = new Logger(FixedLeaveApplicationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
    private readonly verifiedAttendance: VerifiedAttendanceService,
  ) {}

  public async apply(
    authUser: JwtPayload,
    input: CreateFixedLeaveInput,
  ): Promise<FixedLeaveApplicationResult> {
    // Snapshot before the first await. Retried transactions never reread a form
    // or derive different start/end dates from the current clock.
    const request = this.normalize(input);
    if (
      !authUser ||
      (authUser.role !== Role.ADMIN && authUser.role !== Role.STAFF)
    ) {
      throw new ForbiddenException('관리자 권한이 필요합니다.');
    }
    const actor: Actor = {
      userId: this.uuid(authUser.userId),
      role: authUser.role,
    };
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ version: 1, actor, request }))
      .digest('hex');

    const saved = await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await this.assertScope(tx, actor, request.userId);
        const operation = await tx.fixedLeaveApplicationOperation.findUnique({
          where: { requestId: request.requestId },
        });
        return operation
          ? this.replay(operation, actor, request, fingerprint)
          : null;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    if (saved) return saved;

    const committed = await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        // Match the shared member/attendance serialization order.
        await fenceMemberActivity(tx, request.userId);
        const branchId = await this.assertScope(tx, actor, request.userId);
        const operation = await tx.fixedLeaveApplicationOperation.findUnique({
          where: { requestId: request.requestId },
        });
        if (operation)
          return this.replay(operation, actor, request, fingerprint);

        const occurredAt = new Date();
        const today = todayInSeoul(occurredAt);
        const rule = await tx.fixedLeave.create({
          data: {
            userId: request.userId,
            branchId,
            dayOfWeek: request.dayOfWeek,
            slots: request.slots,
            reason: request.reason,
            startDate: request.startDate
              ? parseLeaveDate(request.startDate)
              : null,
            endDate: request.endDate ? parseLeaveDate(request.endDate) : null,
          },
        });
        const result: StoredFixedApplicationResult = {
          operationId: randomUUID(),
          requestId: request.requestId,
          userId: request.userId,
          occurredAt: occurredAt.toISOString(),
          created: {
            source: 'FIXED',
            sourceId: rule.id,
            branchId,
            dayOfWeek: request.dayOfWeek,
            slots: [...request.slots],
            reason: request.reason,
            startDate: request.startDate,
            endDate: request.endDate,
          },
        };
        await tx.fixedLeaveApplicationOperation.create({
          data: {
            id: result.operationId,
            requestId: request.requestId,
            fixedLeaveId: rule.id,
            userId: request.userId,
            actorUserId: actor.userId,
            actorRole: actor.role,
            requestFingerprint: fingerprint,
            requested: request,
            result,
            occurredAt,
          },
        });
        if (fixedLeaveAppliesOn(rule, today)) {
          await this.verifiedAttendance.reconcileEndedMemberDateInTransaction(
            tx,
            request.userId,
            today,
            occurredAt,
            request.slots,
          );
        }
        // Do not commit today's attendance effects on a different Seoul day.
        if (todayInSeoul().getTime() !== today.getTime()) {
          throw new ConflictException(
            '날짜가 변경되었습니다. 같은 요청으로 다시 시도해 주세요.',
          );
        }
        return { ...result, replayed: false };
      },
      '반복 휴무가 동시에 변경되었습니다. 같은 요청으로 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );
    if (!committed.replayed) this.emitUpdated(committed);
    return committed;
  }

  private async assertScope(
    tx: Prisma.TransactionClient,
    actor: Actor,
    userId: string,
  ): Promise<string | null> {
    const currentActor = await tx.user.findUnique({
      where: { id: actor.userId },
      select: { role: true, branchId: true, isActive: true },
    });
    if (
      !currentActor ||
      !currentActor.isActive ||
      currentActor.role !== actor.role
    ) {
      throw new ForbiddenException('현재 관리자 권한을 확인해 주세요.');
    }
    const member = await tx.user.findUnique({
      where: { id: userId },
      select: { branchId: true },
    });
    if (!member) throw new NotFoundException('사용자를 찾을 수 없습니다.');
    assertManagerCanAccessBranch(
      {
        userId: actor.userId,
        name: '',
        role: currentActor.role,
        branchId: currentActor.branchId,
      },
      member.branchId,
    );
    return member.branchId;
  }

  private replay(
    operation: FixedLeaveApplicationOperation,
    actor: Actor,
    request: FixedApplicationRequest,
    fingerprint: string,
  ): FixedLeaveApplicationResult {
    if (
      operation.userId !== request.userId ||
      operation.actorUserId !== actor.userId ||
      operation.actorRole !== actor.role ||
      operation.requestFingerprint !== fingerprint
    ) {
      throw new ConflictException(
        '이미 사용된 요청 번호입니다. 원래 반복 신청 요청을 확인해 주세요.',
      );
    }
    const result = operation.result as unknown as StoredFixedApplicationResult;
    const created = result?.created;
    if (
      !result ||
      result.operationId !== operation.id ||
      result.requestId !== operation.requestId ||
      result.userId !== request.userId ||
      result.occurredAt !== operation.occurredAt.toISOString() ||
      !created ||
      created.source !== 'FIXED' ||
      created.sourceId !== operation.fixedLeaveId ||
      !UUID_V4.test(created.sourceId) ||
      (created.branchId !== null &&
        (typeof created.branchId !== 'string' ||
          !UUID_V4.test(created.branchId))) ||
      created.dayOfWeek !== request.dayOfWeek ||
      created.reason !== request.reason ||
      created.startDate !== request.startDate ||
      created.endDate !== request.endDate ||
      JSON.stringify(created.slots) !== JSON.stringify(request.slots)
    ) {
      throw new ConflictException(
        '저장된 반복 신청 결과를 확인할 수 없습니다. 관리자에게 문의해 주세요.',
      );
    }
    // This proves the original creation, not the rule's current active status.
    // Never fetch/update the source, replay attendance, or emit a second event.
    return { ...result, replayed: true };
  }

  private normalize(input: unknown): FixedApplicationRequest {
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some(
        (key) =>
          ![
            'requestId',
            'userId',
            'dayOfWeek',
            'slots',
            'reason',
            'startDate',
            'endDate',
          ].includes(key),
      )
    ) {
      throw new BadRequestException('반복 휴무 신청 항목을 확인해 주세요.');
    }
    const value = input as Record<string, unknown>;
    if (
      typeof value.dayOfWeek !== 'string' ||
      !Object.values(DayOfWeek).includes(value.dayOfWeek as DayOfWeek)
    ) {
      throw new BadRequestException('반복할 요일을 확인해 주세요.');
    }
    if (
      !Array.isArray(value.slots) ||
      !value.slots.length ||
      value.slots.some(
        (slot) =>
          typeof slot !== 'number' ||
          !Number.isInteger(slot) ||
          slot < 1 ||
          slot > 2147483647,
      )
    ) {
      throw new BadRequestException('교시는 양의 정수로 선택해 주세요.');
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
    const date = (raw: unknown): string | null => {
      if (raw === null || raw === undefined) return null;
      if (typeof raw !== 'string')
        throw new BadRequestException('날짜 형식을 확인해 주세요.');
      return leaveDateKey(parseLeaveDate(raw));
    };
    const startDate = date(value.startDate);
    const endDate = date(value.endDate);
    if (startDate && endDate && endDate < startDate) {
      throw new BadRequestException('종료일은 시작일보다 빠를 수 없습니다.');
    }
    return {
      requestId: this.uuid(value.requestId),
      userId: this.uuid(value.userId),
      dayOfWeek: value.dayOfWeek as DayOfWeek,
      slots: [...new Set(value.slots as number[])].sort((a, b) => a - b),
      reason: value.reason.trim(),
      startDate,
      endDate,
    };
  }

  private uuid(value: unknown): string {
    if (typeof value !== 'string' || !UUID_V4.test(value)) {
      throw new BadRequestException('요청 또는 회원 번호가 올바르지 않습니다.');
    }
    return value.toLowerCase();
  }

  private emitUpdated(result: FixedLeaveApplicationResult): void {
    const event = {
      userId: result.userId,
      action: 'FIXED_LEAVE_CREATED',
      source: 'FIXED_LEAVE',
      sourceId: result.created.sourceId,
      operationId: result.operationId,
    };
    try {
      this.events.emitToManagers(
        'leave:updated',
        event,
        result.created.branchId,
      );
    } catch {
      this.logger.warn('Committed fixed leave manager refresh failed.');
    }
    try {
      this.events.emitToUser(result.userId, 'leave:updated', event);
    } catch {
      this.logger.warn('Committed fixed leave member refresh failed.');
    }
  }
}
