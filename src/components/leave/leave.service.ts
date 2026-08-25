import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { LeaveStatus, LeaveType, Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateFixedLeaveExceptionInput,
  CreateFixedLeaveInput,
  CreateLeaveInput,
  CreateSpecialLeaveInput,
  GetFixedLeavesInput,
  GetLeaveAttendanceCoverageInput,
  GetSpecialLeavesInput,
  GetLeavesInput,
} from '../../libs/dto/leave/leave.input';
import { LeaveDto } from '../../libs/dto/leave/leave';
import { paginated, pagination } from '../../libs/dto/common/pagination';
import type { JwtPayload } from '../../libs/dto/user/user';
import {
  assertManagerCanAccessBranch,
  managerBranchScope,
} from '../auth/branch-scope';
import { EventsGateway } from '../realtime/events.gateway';
import { VerifiedAttendanceService } from '../attendance/services/verified-attendance.service';
import { expandFixedLeaves, fixedLeaveAppliesOn } from './domain/fixed-leave';
import {
  assertLeaveMonth,
  leaveDateKey,
  leaveDayOfWeek,
  leaveMonthRange,
  leaveWeekRange,
  parseLeaveDate,
  todayInSeoul,
} from './domain/leave-date';

@Injectable()
export class LeaveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
    private readonly verifiedAttendance: VerifiedAttendanceService,
  ) {}

  // ════════════ USER ════════════
  public async requestLeave(
    userId: string,
    input: CreateLeaveInput,
  ): Promise<LeaveDto> {
    const { date, leaveType, reason } = input;
    const target = parseLeaveDate(date);
    if (target < todayInSeoul()) {
      throw new BadRequestException('지난 날짜에는 휴가를 신청할 수 없습니다.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, branchId: true },
    });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다');

    const leave = await this.runSerializable(async (tx) => {
      // The read and write live in one serializable transaction, so two rapid
      // taps cannot both pass the weekly limit or create duplicate leave rows.
      const { weekStart, weekEnd } = leaveWeekRange(target);
      const existingThisWeek = await tx.leaveRequest.findMany({
        where: {
          userId,
          date: { gte: weekStart, lt: weekEnd },
          status: { notIn: [LeaveStatus.REJECTED, LeaveStatus.CANCELLED] },
        },
      });

      this.assertNoSameDayConflict(existingThisWeek, target);

      const usedUnits = existingThisWeek.reduce(
        (sum, leave) => sum + this.leaveUnits(leave.leaveType),
        0,
      );
      const nextUnits = this.leaveUnits(leaveType);
      if (usedUnits + nextUnits > 3) {
        throw new BadRequestException(
          '휴가는 주 3칸까지 신청할 수 있습니다. 월차는 2칸, 반차는 1칸입니다.',
        );
      }

      const created = await tx.leaveRequest.create({
        data: {
          userId,
          date: target,
          leaveType,
          reason,
          status: LeaveStatus.APPROVED,
        },
      });
      await this.reconcileAttendanceForLeaveChangeInTransaction(
        tx,
        userId,
        target,
        leaveType,
      );
      return created;
    });
    this.emitLeaveUpdated(userId, user.branchId, {
      action: 'LEAVE_CREATED',
      source: 'LEAVE_REQUEST',
      sourceId: leave.id,
      date,
    });
    return leave;
  }

  public async getMyLeaves(userId: string): Promise<LeaveDto[]> {
    return await this.prisma.leaveRequest.findMany({
      where: { userId },
      orderBy: { date: 'desc' },
    });
  }

  public async getCalendar(userId: string, month: string) {
    assertLeaveMonth(month);
    const { start, end } = leaveMonthRange(month);

    const [leaves, specialLeaves, fixedLeaves] = await this.prisma.$transaction(
      [
        this.prisma.leaveRequest.findMany({
          where: {
            userId,
            date: { gte: start, lt: end },
            status: { notIn: [LeaveStatus.REJECTED, LeaveStatus.CANCELLED] },
          },
          orderBy: { date: 'asc' },
        }),
        this.prisma.specialLeave.findMany({
          where: {
            userId,
            date: { gte: start, lt: end },
            isActive: true,
          },
          orderBy: { date: 'asc' },
        }),
        this.prisma.fixedLeave.findMany({
          where: {
            userId,
            isActive: true,
            AND: [
              { OR: [{ startDate: null }, { startDate: { lt: end } }] },
              { OR: [{ endDate: null }, { endDate: { gte: start } }] },
            ],
          },
          include: {
            exceptions: { where: { date: { gte: start, lt: end } } },
          },
        }),
      ],
    );
    const fixedItems = expandFixedLeaves(fixedLeaves, start, end);

    return {
      month,
      leaves,
      specialLeaves,
      items: [
        ...leaves.map((leave) => ({
          source: 'LEAVE',
          id: leave.id,
          date: leave.date,
          type: leave.leaveType,
          status: leave.status,
          reason: leave.reason,
          slots: [],
        })),
        ...specialLeaves.map((leave) => ({
          source: 'SPECIAL',
          id: leave.id,
          date: leave.date,
          type: leave.type,
          status: leave.isActive ? 'ACTIVE' : 'CANCELLED',
          reason: leave.reason,
          slots: leave.slots,
        })),
        ...fixedItems,
      ].sort((a, b) => a.date.getTime() - b.date.getTime()),
    };
  }

  public async cancelLeave(userId: string, id: string): Promise<LeaveDto> {
    const leave = await this.prisma.leaveRequest.findFirst({
      where: { id, userId },
    });
    if (!leave) {
      throw new NotFoundException('휴가 신청을 찾을 수 없습니다');
    }
    if (leave.status === LeaveStatus.CANCELLED) return leave;

    const today = todayInSeoul();
    if (leave.date < today) {
      throw new BadRequestException('지난 휴가는 취소할 수 없습니다.');
    }

    const cancelled = await this.runSerializable(async (tx) => {
      const updated = await tx.leaveRequest.update({
        where: { id },
        data: { status: LeaveStatus.CANCELLED },
      });
      await this.reconcileAttendanceForLeaveChangeInTransaction(
        tx,
        userId,
        leave.date,
        leave.leaveType,
      );
      return updated;
    });
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { branchId: true },
    });
    this.emitLeaveUpdated(userId, user?.branchId, {
      action: 'LEAVE_CANCELLED',
      source: 'LEAVE_REQUEST',
      sourceId: id,
      date: leaveDateKey(leave.date),
    });
    return cancelled;
  }

  // ════════════ ADMIN / STAFF ════════════
  public async getLeaves(input: GetLeavesInput, authUser: JwtPayload) {
    const { status, date, text } = input;
    const { page, limit, skip } = pagination(input);
    const branchId = managerBranchScope(authUser, input.branchId);

    const where: Prisma.LeaveRequestWhereInput = {};
    if (status) where.status = status;
    if (date) where.date = parseLeaveDate(date);
    if (branchId) {
      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : []),
        { user: { branchId } },
      ];
    }
    if (text) {
      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : []),
        {
          OR: [
            { reason: { contains: text, mode: 'insensitive' } },
            { user: { name: { contains: text, mode: 'insensitive' } } },
            { user: { phone: { contains: text, mode: 'insensitive' } } },
            { user: { examType: { contains: text, mode: 'insensitive' } } },
          ],
        },
      ];
    }

    const [list, total] = await this.prisma.$transaction([
      this.prisma.leaveRequest.findMany({
        where,
        include: { user: { select: { id: true, name: true, branchId: true } } },
        orderBy: { date: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.leaveRequest.count({ where }),
    ]);

    return paginated(list, total, page, limit);
  }

  public async approveLeave(
    id: string,
    authUser: JwtPayload,
  ): Promise<LeaveDto> {
    return await this.updateLeaveStatus(id, LeaveStatus.APPROVED, authUser);
  }

  public async rejectLeave(
    id: string,
    authUser: JwtPayload,
  ): Promise<LeaveDto> {
    return await this.updateLeaveStatus(id, LeaveStatus.REJECTED, authUser);
  }

  public async cancelLeaveForManager(id: string, authUser: JwtPayload) {
    const leave = await this.prisma.leaveRequest.findUnique({
      where: { id },
      include: { user: { select: { id: true, branchId: true } } },
    });
    if (!leave) throw new NotFoundException('휴가 신청을 찾을 수 없습니다');
    assertManagerCanAccessBranch(authUser, leave.user.branchId);

    const cancelled = await this.runSerializable(async (tx) => {
      const updated = await tx.leaveRequest.update({
        where: { id },
        data: { status: LeaveStatus.CANCELLED },
      });
      await this.reconcileAttendanceForLeaveChangeInTransaction(
        tx,
        leave.userId,
        leave.date,
        leave.leaveType,
      );
      return updated;
    });
    this.emitLeaveUpdated(leave.userId, leave.user.branchId, {
      action: 'LEAVE_CANCELLED',
      source: 'LEAVE_REQUEST',
      sourceId: id,
      date: leaveDateKey(leave.date),
    });
    return cancelled;
  }

  public async createFixedLeave(
    authUser: JwtPayload,
    input: CreateFixedLeaveInput,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: input.userId },
      select: { id: true, branchId: true },
    });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다');
    assertManagerCanAccessBranch(authUser, user.branchId);

    const startDate = input.startDate ? parseLeaveDate(input.startDate) : null;
    const endDate = input.endDate ? parseLeaveDate(input.endDate) : null;
    if (startDate && endDate && endDate < startDate) {
      throw new BadRequestException('종료일은 시작일보다 빠를 수 없습니다.');
    }

    const today = todayInSeoul();
    const fixedLeave = await this.runSerializable(async (tx) => {
      const created = await tx.fixedLeave.create({
        data: {
          userId: user.id,
          branchId: user.branchId,
          dayOfWeek: input.dayOfWeek,
          slots: [...new Set(input.slots)].sort((a, b) => a - b),
          reason: input.reason.trim(),
          startDate,
          endDate,
        },
      });
      if (fixedLeaveAppliesOn(created, today)) {
        await this.reconcileAttendanceForLeaveChangeInTransaction(
          tx,
          user.id,
          today,
          created.slots,
        );
      }
      return created;
    });
    this.emitLeaveUpdated(user.id, user.branchId, {
      action: 'FIXED_LEAVE_CREATED',
      source: 'FIXED_LEAVE',
      sourceId: fixedLeave.id,
    });
    return fixedLeave;
  }

  public async getFixedLeaves(
    input: GetFixedLeavesInput,
    authUser: JwtPayload,
  ) {
    const { page, limit, skip } = pagination(input);
    const branchId = managerBranchScope(authUser, input.branchId);
    const where: Prisma.FixedLeaveWhereInput = { isActive: true };
    if (input.userId) where.userId = input.userId;
    if (branchId) where.user = { branchId };

    const [list, total] = await this.prisma.$transaction([
      this.prisma.fixedLeave.findMany({
        where,
        include: {
          user: { select: { id: true, name: true, branchId: true } },
          exceptions: { orderBy: { date: 'asc' } },
        },
        orderBy: [{ user: { name: 'asc' } }, { createdAt: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.fixedLeave.count({ where }),
    ]);

    return paginated(list, total, page, limit);
  }

  public async cancelFixedLeave(id: string, authUser: JwtPayload) {
    const fixedLeave = await this.prisma.fixedLeave.findUnique({
      where: { id },
      include: { user: { select: { id: true, branchId: true } } },
    });
    if (!fixedLeave)
      throw new NotFoundException('고정 휴무를 찾을 수 없습니다');
    assertManagerCanAccessBranch(authUser, fixedLeave.user.branchId);

    const today = todayInSeoul();
    const cancelled = await this.runSerializable(async (tx) => {
      const updated = await tx.fixedLeave.update({
        where: { id },
        data: { isActive: false },
      });
      if (fixedLeaveAppliesOn(fixedLeave, today)) {
        await this.reconcileAttendanceForLeaveChangeInTransaction(
          tx,
          fixedLeave.userId,
          today,
          fixedLeave.slots,
        );
      }
      return updated;
    });
    this.emitLeaveUpdated(fixedLeave.userId, fixedLeave.user.branchId, {
      action: 'FIXED_LEAVE_CANCELLED',
      source: 'FIXED_LEAVE',
      sourceId: id,
    });
    return cancelled;
  }

  public async cancelFixedLeaveOccurrence(
    id: string,
    input: CreateFixedLeaveExceptionInput,
    authUser: JwtPayload,
  ) {
    const fixedLeave = await this.prisma.fixedLeave.findUnique({
      where: { id },
      include: { user: { select: { id: true, branchId: true } } },
    });
    if (!fixedLeave)
      throw new NotFoundException('고정 휴무를 찾을 수 없습니다');
    assertManagerCanAccessBranch(authUser, fixedLeave.user.branchId);

    const date = parseLeaveDate(input.date);
    if (!fixedLeaveAppliesOn(fixedLeave, date)) {
      throw new BadRequestException(
        '해당 날짜에는 적용되는 고정 휴무가 없습니다.',
      );
    }

    const exception = await this.runSerializable(async (tx) => {
      const updated = await tx.fixedLeaveException.upsert({
        where: { fixedLeaveId_date: { fixedLeaveId: id, date } },
        update: { createdBy: authUser.userId },
        create: { fixedLeaveId: id, date, createdBy: authUser.userId },
      });
      await this.reconcileAttendanceForLeaveChangeInTransaction(
        tx,
        fixedLeave.userId,
        date,
        fixedLeave.slots,
      );
      return updated;
    });
    this.emitLeaveUpdated(fixedLeave.userId, fixedLeave.user.branchId, {
      action: 'FIXED_LEAVE_OCCURRENCE_CANCELLED',
      source: 'FIXED_LEAVE',
      sourceId: id,
      date: input.date,
    });
    return exception;
  }

  public async getAttendanceCoverage(
    input: GetLeaveAttendanceCoverageInput,
    authUser: JwtPayload,
  ) {
    const date = parseLeaveDate(input.date);
    const branchId = managerBranchScope(authUser, input.branchId);
    const userScope: Prisma.UserWhereInput = {};
    if (branchId) userScope.branchId = branchId;

    const [leaveRequests, fixedLeaves] = await this.prisma.$transaction([
      this.prisma.leaveRequest.findMany({
        where: {
          date,
          status: { notIn: [LeaveStatus.REJECTED, LeaveStatus.CANCELLED] },
          user: userScope,
        },
        include: { user: { select: { id: true, name: true, branchId: true } } },
      }),
      this.prisma.fixedLeave.findMany({
        where: {
          isActive: true,
          dayOfWeek: leaveDayOfWeek(date),
          user: userScope,
          AND: [
            { OR: [{ startDate: null }, { startDate: { lte: date } }] },
            { OR: [{ endDate: null }, { endDate: { gte: date } }] },
          ],
        },
        include: {
          user: { select: { id: true, name: true, branchId: true } },
          exceptions: { where: { date } },
        },
      }),
    ]);

    const requestedUserIds = new Set(
      leaveRequests.map((leave) => leave.userId),
    );
    return {
      date: input.date,
      items: [
        ...leaveRequests.map((leave) => ({
          source: 'LEAVE_REQUEST',
          sourceId: leave.id,
          user: leave.user,
          leaveType: leave.leaveType,
          slots: [] as number[],
          reason: leave.reason,
          status: leave.status,
        })),
        ...fixedLeaves
          .filter(
            (leave) =>
              leave.exceptions.length === 0 &&
              !requestedUserIds.has(leave.userId),
          )
          .map((leave) => ({
            source: 'FIXED_LEAVE',
            sourceId: leave.id,
            user: leave.user,
            leaveType: null,
            slots: leave.slots,
            reason: leave.reason,
            status: 'ACTIVE',
          })),
      ],
    };
  }

  public async getMemberCalendar(
    input: { userId: string; month: string },
    authUser: JwtPayload,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: input.userId },
      select: { id: true, branchId: true },
    });
    if (!user) throw new NotFoundException('회원을 찾을 수 없습니다');
    assertManagerCanAccessBranch(authUser, user.branchId);
    return await this.getCalendar(user.id, input.month);
  }

  public async createSpecialLeave(
    authUser: JwtPayload,
    input: CreateSpecialLeaveInput,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: input.userId },
      select: { id: true, branchId: true },
    });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다');
    assertManagerCanAccessBranch(authUser, user.branchId);

    const date = parseLeaveDate(input.date);
    const specialLeave = await this.runSerializable(async (tx) => {
      const created = await tx.specialLeave.create({
        data: {
          userId: input.userId,
          date,
          slots: input.slots ?? [],
          reason: input.reason,
          type: input.type,
          isRecurring: input.isRecurring ?? false,
          createdBy: authUser.userId,
          branchId: user.branchId,
        },
      });
      await this.reconcileAttendanceForLeaveChangeInTransaction(
        tx,
        user.id,
        date,
        created.slots,
      );
      return created;
    });
    this.emitLeaveUpdated(user.id, user.branchId, {
      action: 'SPECIAL_LEAVE_CREATED',
      source: 'SPECIAL_LEAVE',
      sourceId: specialLeave.id,
      date: input.date,
    });
    return specialLeave;
  }

  public async getSpecialLeaves(
    input: GetSpecialLeavesInput,
    authUser: JwtPayload,
  ) {
    const branchId = managerBranchScope(authUser, input.branchId);
    const where: Prisma.SpecialLeaveWhereInput = { isActive: true };

    if (input.userId) where.userId = input.userId;
    if (branchId) where.user = { branchId };
    if (input.month) {
      assertLeaveMonth(input.month);
      const { start, end } = leaveMonthRange(input.month);
      where.date = { gte: start, lt: end };
    }

    return await this.prisma.specialLeave.findMany({
      where,
      include: { user: { select: { id: true, name: true, branchId: true } } },
      orderBy: { date: 'asc' },
    });
  }

  public async cancelSpecialLeave(id: string, authUser: JwtPayload) {
    const leave = await this.prisma.specialLeave.findUnique({
      where: { id },
      include: { user: { select: { branchId: true } } },
    });
    if (!leave) {
      throw new NotFoundException('특별 일정을 찾을 수 없습니다');
    }
    assertManagerCanAccessBranch(authUser, leave.user.branchId);

    const cancelled = await this.runSerializable(async (tx) => {
      const updated = await tx.specialLeave.update({
        where: { id },
        data: { isActive: false },
      });
      await this.reconcileAttendanceForLeaveChangeInTransaction(
        tx,
        leave.userId,
        leave.date,
        leave.slots,
      );
      return updated;
    });
    this.emitLeaveUpdated(leave.userId, leave.user.branchId, {
      action: 'SPECIAL_LEAVE_CANCELLED',
      source: 'SPECIAL_LEAVE',
      sourceId: id,
      date: leaveDateKey(leave.date),
    });
    return cancelled;
  }

  private emitLeaveUpdated(
    userId: string,
    branchId: string | null | undefined,
    payload: Record<string, unknown>,
  ): void {
    const event = { userId, ...payload };
    this.events.emitToManagers('leave:updated', event, branchId);
    this.events.emitToUser(userId, 'leave:updated', event);
  }

  private async updateLeaveStatus(
    id: string,
    status: LeaveStatus,
    authUser: JwtPayload,
  ): Promise<LeaveDto> {
    const leave = await this.prisma.leaveRequest.findUnique({
      where: { id },
      include: { user: { select: { branchId: true } } },
    });
    if (!leave) throw new NotFoundException('휴가 신청을 찾을 수 없습니다');
    assertManagerCanAccessBranch(authUser, leave.user.branchId);

    const updated = await this.runSerializable(async (tx) => {
      const changed = await tx.leaveRequest.update({
        where: { id },
        data: { status },
      });
      await this.reconcileAttendanceForLeaveChangeInTransaction(
        tx,
        leave.userId,
        leave.date,
        leave.leaveType,
      );
      return changed;
    });
    this.emitLeaveUpdated(leave.userId, leave.user.branchId, {
      action:
        status === LeaveStatus.REJECTED ? 'LEAVE_REJECTED' : 'LEAVE_APPROVED',
      source: 'LEAVE_REQUEST',
      sourceId: id,
      date: leaveDateKey(leave.date),
    });
    return updated;
  }

  private async reconcileAttendanceForLeaveChangeInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    date: Date,
    affectedPeriods: LeaveType | readonly number[],
  ): Promise<void> {
    await this.verifiedAttendance.reconcileEndedMemberDateInTransaction(
      tx,
      userId,
      date,
      new Date(),
      affectedPeriods,
    );
  }

  private async runSerializable<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.prisma.$transaction(operation, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
      } catch (error) {
        const isRetryable =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2034';
        if (!isRetryable || attempt === 2) {
          if (isRetryable) {
            throw new ConflictException(
              '휴가 신청이 동시에 처리되었습니다. 다시 시도해 주세요.',
            );
          }
          throw error;
        }
      }
    }

    throw new ConflictException('휴가 신청을 다시 시도해 주세요.');
  }

  private leaveUnits(leaveType: LeaveType): number {
    return leaveType === LeaveType.FULL ? 2 : 1;
  }

  private assertNoSameDayConflict(
    existingLeaves: { date: Date; leaveType: LeaveType }[],
    target: Date,
  ): void {
    const sameDayLeaves = existingLeaves.filter(
      (leave) => leave.date.getTime() === target.getTime(),
    );

    if (sameDayLeaves.length > 0) {
      throw new BadRequestException(
        '하루에는 휴가를 한 번만 신청할 수 있습니다. 하루 전체 휴가는 월차를 선택해 주세요.',
      );
    }
  }
}
