import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import {
  LeaveStatus,
  LeaveType,
  Prisma,
  SpecialLeaveType,
} from '@prisma/client';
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
import { fixedLeaveAppliesOn } from './domain/fixed-leave';
import {
  assertLeaveMonth,
  leaveDateKey,
  leaveDayOfWeek,
  leaveMonthRange,
  leaveWeekRange,
  parseLeaveDate,
  todayInSeoul,
} from './domain/leave-date';
import { LeaveCalendarQueryService } from './services/leave-calendar-query.service';
import {
  leaveSlotCoverage,
  ordinaryLeaveSlots,
  type LeaveSlotCancellation,
} from './domain/leave-coverage';
import type { TimetableWindow } from '../timetable/domain/timetable-window';
import { FixedLeaveApplicationService } from './services/fixed-leave-application.service';

@Injectable()
export class LeaveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly calendarQuery: LeaveCalendarQueryService,
    private readonly events: EventsGateway,
    private readonly verifiedAttendance: VerifiedAttendanceService,
    private readonly fixedApplication: FixedLeaveApplicationService,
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
    const [leaves, timetable] = await this.prisma.$transaction([
      this.prisma.leaveRequest.findMany({
        where: { userId },
        include: { slotCancellations: { select: { date: true, slot: true } } },
        orderBy: { date: 'desc' },
      }),
      this.prisma.timetable.findMany(),
    ]);
    return leaves.map((leave) => this.withOrdinaryCoverage(leave, timetable));
  }

  public async getCalendar(userId: string, month: string) {
    return await this.calendarQuery.getCalendar(userId, month);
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

    const [list, total, timetable] = await this.prisma.$transaction([
      this.prisma.leaveRequest.findMany({
        where,
        include: {
          user: { select: { id: true, name: true, branchId: true } },
          slotCancellations: { select: { date: true, slot: true } },
        },
        orderBy: { date: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.leaveRequest.count({ where }),
      this.prisma.timetable.findMany(),
    ]);

    return paginated(
      list.map((leave) => this.withOrdinaryCoverage(leave, timetable)),
      total,
      page,
      limit,
    );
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
    // Only an absent key uses the legacy contract. Null/malformed keys must
    // never fall through and create an unprotected rule.
    if (input.requestId !== undefined) {
      return this.fixedApplication.apply(authUser, input);
    }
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
    const where: Prisma.FixedLeaveWhereInput = {
      isActive: true,
      cancelledFromDate: null,
    };
    if (input.userId) where.userId = input.userId;
    if (branchId) where.user = { branchId };

    const [list, total] = await this.prisma.$transaction([
      this.prisma.fixedLeave.findMany({
        where,
        include: {
          user: { select: { id: true, name: true, branchId: true } },
          exceptions: { orderBy: { date: 'asc' } },
          slotCancellations: {
            select: { date: true, slot: true },
            orderBy: [{ date: 'asc' }, { slot: 'asc' }],
          },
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
    // One clock snapshot keeps retries crossing Seoul midnight on the same date.
    const cancelledAt = new Date();
    const cancelledFromDate = todayInSeoul(cancelledAt);
    const result = await this.runSerializable(async (tx) => {
      const fixedLeave = await tx.fixedLeave.findUnique({
        where: { id },
        include: { user: { select: { id: true, branchId: true } } },
      });
      if (!fixedLeave)
        throw new NotFoundException('고정 휴무를 찾을 수 없습니다');
      const { user, ...rule } = fixedLeave;
      assertManagerCanAccessBranch(authUser, user.branchId);

      // First cancellation wins, including its actor and date. Do not infer a
      // cutoff for legacy inactive rules or modify them on a later-day retry.
      if (!rule.isActive || rule.cancelledFromDate) {
        return { rule, branchId: user.branchId, changed: false };
      }
      const appliesToday = fixedLeaveAppliesOn(rule, cancelledFromDate);
      const exception = appliesToday
        ? await tx.fixedLeaveException.findUnique({
            where: {
              fixedLeaveId_date: { fixedLeaveId: id, date: cancelledFromDate },
            },
          })
        : null;
      const updated = await tx.fixedLeave.update({
        where: { id },
        data: {
          isActive: false,
          cancelledFromDate,
          cancelledAt,
          cancelledBy: authUser.userId,
        },
      });
      if (appliesToday && !exception) {
        await this.reconcileAttendanceForLeaveChangeInTransaction(
          tx,
          rule.userId,
          cancelledFromDate,
          rule.slots,
          cancelledAt,
        );
      }
      return { rule: updated, branchId: user.branchId, changed: true };
    });
    if (result.changed) {
      this.emitLeaveUpdated(result.rule.userId, result.branchId, {
        action: 'FIXED_LEAVE_CANCELLED',
        source: 'FIXED_LEAVE',
        sourceId: id,
      });
    }
    return result.rule;
  }

  public async cancelFixedLeaveOccurrence(
    id: string,
    input: CreateFixedLeaveExceptionInput,
    authUser: JwtPayload,
  ) {
    const date = parseLeaveDate(input.date);
    const result = await this.runSerializable(async (tx) => {
      // Read the cutoff in this transaction so a concurrent rule cancellation
      // cannot leave an exception on a date the rule no longer covers.
      const fixedLeave = await tx.fixedLeave.findUnique({
        where: { id },
        include: { user: { select: { id: true, branchId: true } } },
      });
      if (!fixedLeave)
        throw new NotFoundException('고정 휴무를 찾을 수 없습니다');
      assertManagerCanAccessBranch(authUser, fixedLeave.user.branchId);
      if (!fixedLeaveAppliesOn(fixedLeave, date)) {
        throw new BadRequestException(
          '해당 날짜에는 적용되는 고정 휴무가 없습니다.',
        );
      }
      const existing = await tx.fixedLeaveException.findUnique({
        where: { fixedLeaveId_date: { fixedLeaveId: id, date } },
      });
      if (existing) {
        return {
          exception: existing,
          userId: fixedLeave.userId,
          branchId: fixedLeave.user.branchId,
          changed: false,
        };
      }
      const updated = await tx.fixedLeaveException.upsert({
        where: { fixedLeaveId_date: { fixedLeaveId: id, date } },
        update: {},
        create: { fixedLeaveId: id, date, createdBy: authUser.userId },
      });
      await this.reconcileAttendanceForLeaveChangeInTransaction(
        tx,
        fixedLeave.userId,
        date,
        fixedLeave.slots,
      );
      return {
        exception: updated,
        userId: fixedLeave.userId,
        branchId: fixedLeave.user.branchId,
        changed: true,
      };
    });
    if (result.changed) {
      this.emitLeaveUpdated(result.userId, result.branchId, {
        action: 'FIXED_LEAVE_OCCURRENCE_CANCELLED',
        source: 'FIXED_LEAVE',
        sourceId: id,
        date: input.date,
      });
    }
    return result.exception;
  }

  public async getAttendanceCoverage(
    input: GetLeaveAttendanceCoverageInput,
    authUser: JwtPayload,
  ) {
    const date = parseLeaveDate(input.date);
    const branchId = managerBranchScope(authUser, input.branchId);
    const userScope: Prisma.UserWhereInput = {};
    if (branchId) userScope.branchId = branchId;

    const [specialLeaves, leaveRequests, fixedLeaves, timetable] =
      await this.prisma.$transaction([
        this.prisma.specialLeave.findMany({
          where: { date, isActive: true, user: userScope },
          include: {
            user: { select: { id: true, name: true, branchId: true } },
            slotCancellations: {
              where: { date },
              select: { date: true, slot: true },
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
        this.prisma.leaveRequest.findMany({
          where: {
            date,
            status: { notIn: [LeaveStatus.REJECTED, LeaveStatus.CANCELLED] },
            user: userScope,
          },
          include: {
            user: { select: { id: true, name: true, branchId: true } },
            slotCancellations: {
              where: { date },
              select: { date: true, slot: true },
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
        this.prisma.fixedLeave.findMany({
          where: {
            OR: [
              { isActive: true, cancelledFromDate: null },
              { cancelledFromDate: { gt: date } },
            ],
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
            slotCancellations: {
              where: { date },
              select: { date: true, slot: true },
            },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
        this.prisma.timetable.findMany(),
      ]);

    const effectiveRequests = leaveRequests.map((leave) =>
      this.withOrdinaryCoverage(leave, timetable),
    );
    const claimedSlotsByUser = new Map<string, Set<number>>();
    function claimPresentationSlots(userId: string, effectiveSlots: number[]) {
      const claimed = claimedSlotsByUser.get(userId) ?? new Set<number>();
      const slots = effectiveSlots.filter((slot) => !claimed.has(slot));
      for (const slot of slots) claimed.add(slot);
      claimedSlotsByUser.set(userId, claimed);
      return slots;
    }
    return {
      date: input.date,
      items: [
        ...specialLeaves
          .map((leave) => {
            const coverage = leaveSlotCoverage(
              leave.slots,
              leave.slotCancellations,
              date,
            );
            return {
              source: 'SPECIAL',
              sourceId: leave.id,
              user: leave.user,
              leaveType: null,
              type: leave.type,
              ...coverage,
              slots: claimPresentationSlots(
                leave.userId,
                coverage.effectiveSlots,
              ),
              reason: leave.reason,
              status: 'ACTIVE',
            };
          })
          .filter((leave) => leave.slots.length > 0),
        ...effectiveRequests
          .filter((leave) => leave.effectiveSlots.length > 0)
          .map((leave) => ({
            source: 'LEAVE_REQUEST',
            sourceId: leave.id,
            user: leave.user,
            leaveType: leave.leaveType,
            slots: claimPresentationSlots(leave.userId, leave.effectiveSlots),
            originalSlots: leave.originalSlots,
            effectiveSlots: leave.effectiveSlots,
            cancelledSlots: leave.cancelledSlots,
            reason: leave.reason,
            status: leave.status,
          }))
          .filter((leave) => leave.slots.length > 0),
        ...fixedLeaves
          .filter((leave) => leave.exceptions.length === 0)
          .map((leave) => {
            const coverage = leaveSlotCoverage(
              leave.slots,
              leave.slotCancellations,
              date,
            );
            // Presentation matches attendance: SPECIAL > ordinary > FIXED.
            // Only `slots` loses precedence; effective/source metadata is intact.
            const slots = claimPresentationSlots(
              leave.userId,
              coverage.effectiveSlots,
            );
            return {
              source: 'FIXED_LEAVE',
              sourceId: leave.id,
              user: leave.user,
              leaveType: null,
              ...coverage,
              slots,
              reason: leave.reason,
              status: 'ACTIVE',
            };
          })
          .filter((leave) => leave.slots.length > 0),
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
    if (
      !input ||
      ![
        SpecialLeaveType.OUTING,
        SpecialLeaveType.MOCK_EXAM,
        SpecialLeaveType.STUDY,
      ].some((type) => type === input.type)
    ) {
      throw new BadRequestException(
        '특별 일정은 외출, 모의시험, 스터디만 등록할 수 있습니다. 일반 휴무는 관리자 신청 기능을 이용해 주세요.',
      );
    }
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

    const leaves = await this.prisma.specialLeave.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, branchId: true } },
        slotCancellations: { select: { date: true, slot: true } },
      },
      orderBy: { date: 'asc' },
    });
    return leaves.map(({ slotCancellations, ...leave }) => ({
      ...leave,
      ...leaveSlotCoverage(leave.slots, slotCancellations, leave.date),
    }));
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

    if (leave.type === SpecialLeaveType.GENERIC) {
      throw new ConflictException(
        '일반 휴무는 관리자 달력의 날짜 취소 또는 교시 삭제 기능을 이용해 주세요.',
      );
    }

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
      const current = await tx.leaveRequest.findUnique({
        where: { id },
        include: { user: { select: { branchId: true } } },
      });
      if (!current) throw new NotFoundException('휴가 신청을 찾을 수 없습니다');
      assertManagerCanAccessBranch(authUser, current.user.branchId);
      if (status === LeaveStatus.APPROVED) {
        const wholeCancellation = await tx.leaveCancellationOperation.findFirst(
          {
            where: {
              userId: current.userId,
              result: {
                path: ['changes'],
                array_contains: [
                  {
                    source: 'LEAVE_REQUEST',
                    sourceId: current.id,
                    date: leaveDateKey(current.date),
                    wholeOccurrence: true,
                  },
                ],
              },
            },
            select: { id: true },
          },
        );
        if (wholeCancellation) {
          throw new ConflictException(
            '이미 전체 취소한 휴가는 다시 승인할 수 없습니다. 새로 신청해 주세요.',
          );
        }
      }
      const changed = await tx.leaveRequest.update({
        where: { id },
        data: { status },
      });
      await this.reconcileAttendanceForLeaveChangeInTransaction(
        tx,
        current.userId,
        current.date,
        current.leaveType,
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
    referenceAt: Date = new Date(),
  ): Promise<void> {
    await this.verifiedAttendance.reconcileEndedMemberDateInTransaction(
      tx,
      userId,
      date,
      referenceAt,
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

  private withOrdinaryCoverage<
    T extends {
      date: Date;
      leaveType: LeaveType;
      status: LeaveStatus;
      slotCancellations: readonly LeaveSlotCancellation[];
    },
  >(leave: T, timetable: readonly TimetableWindow[]) {
    const { slotCancellations, ...record } = leave;
    const coverage = leaveSlotCoverage(
      ordinaryLeaveSlots(leave.leaveType, timetable),
      slotCancellations,
      leave.date,
    );
    if (
      leave.status === LeaveStatus.CANCELLED ||
      leave.status === LeaveStatus.REJECTED
    ) {
      coverage.effectiveSlots = [];
    }
    return { ...record, ...coverage };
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
