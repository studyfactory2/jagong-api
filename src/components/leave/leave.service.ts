import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { Prisma, LeaveStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateLeaveInput,
  CreateSpecialLeaveInput,
  GetSpecialLeavesInput,
  GetLeavesInput,
} from '../../libs/dto/leave/leave.input';
import { LeaveDto } from '../../libs/dto/leave/leave';
import { paginated, pagination } from '../../libs/dto/common/pagination';

@Injectable()
export class LeaveService {
  constructor(private readonly prisma: PrismaService) {}

  // ════════════ USER ════════════
  public async requestLeave(
    userId: string,
    input: CreateLeaveInput,
  ): Promise<LeaveDto> {
    const { date, leaveType, reason } = input;
    const target = new Date(date);

    // 주간 한도: 월차=2칸, 오전/오후 반차=1칸, 월-일 기준 총 3칸까지.
    // Rejected requests don't count, so a student can re-request after a rejection.
    const { weekStart, weekEnd } = this.getWeekRange(target);
    const existingThisWeek = await this.prisma.leaveRequest.findMany({
      where: {
        userId,
        date: { gte: weekStart, lt: weekEnd },
        status: { notIn: [LeaveStatus.REJECTED, LeaveStatus.CANCELLED] },
      },
    });

    this.assertNoSameDayConflict(existingThisWeek, target, leaveType);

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

    return await this.prisma.leaveRequest.create({
      data: { userId, date: target, leaveType, reason },
    });
  }

  // Monday 00:00 (inclusive) → next Monday 00:00 (exclusive) for the given date.
  // Change `diffToMonday` if the business wants weeks to start on Sunday.
  private getWeekRange(date: Date): { weekStart: Date; weekEnd: Date } {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    const day = d.getDay(); // 0 = Sun … 6 = Sat
    const diffToMonday = (day + 6) % 7; // days since Monday
    const weekStart = new Date(d);
    weekStart.setDate(d.getDate() - diffToMonday);
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekStart.getDate() + 7);
    return { weekStart, weekEnd };
  }

  public async getMyLeaves(userId: string): Promise<LeaveDto[]> {
    return await this.prisma.leaveRequest.findMany({
      where: { userId },
      orderBy: { date: 'desc' },
    });
  }

  public async getCalendar(userId: string, month: string) {
    this.assertMonth(month);
    const { start, end } = this.getMonthRange(month);

    const [leaves, specialLeaves] = await this.prisma.$transaction([
      this.prisma.leaveRequest.findMany({
        where: {
          userId,
          date: { gte: start, lt: end },
          status: { not: LeaveStatus.CANCELLED },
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
    ]);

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

    const today = this.startOfDay(new Date());
    if (leave.date < today) {
      throw new BadRequestException('지난 휴가는 취소할 수 없습니다.');
    }

    return await this.prisma.leaveRequest.update({
      where: { id },
      data: { status: LeaveStatus.CANCELLED },
    });
  }

  // ════════════ ADMIN / STAFF ════════════
  public async getLeaves(input: GetLeavesInput) {
    const { status, branchId, date, text } = input;
    const { page, limit, skip } = pagination(input);

    const where: Prisma.LeaveRequestWhereInput = {};
    if (status) where.status = status;
    if (date) where.date = new Date(date);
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

  public async approveLeave(id: string): Promise<LeaveDto> {
    await this.ensureExists(id);
    return await this.prisma.leaveRequest.update({
      where: { id },
      data: { status: LeaveStatus.APPROVED },
    });
  }

  public async rejectLeave(id: string): Promise<LeaveDto> {
    await this.ensureExists(id);
    return await this.prisma.leaveRequest.update({
      where: { id },
      data: { status: LeaveStatus.REJECTED },
    });
  }

  public async createSpecialLeave(
    adminId: string,
    input: CreateSpecialLeaveInput,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: input.userId },
      select: { id: true, branchId: true },
    });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다');

    return await this.prisma.specialLeave.create({
      data: {
        userId: input.userId,
        date: this.startOfDay(new Date(input.date)),
        slots: input.slots ?? [],
        reason: input.reason,
        type: input.type,
        isRecurring: input.isRecurring ?? false,
        createdBy: adminId,
        branchId: user.branchId,
      },
    });
  }

  public async getSpecialLeaves(input: GetSpecialLeavesInput) {
    const where: Prisma.SpecialLeaveWhereInput = { isActive: true };

    if (input.userId) where.userId = input.userId;
    if (input.branchId) where.branchId = input.branchId;
    if (input.month) {
      this.assertMonth(input.month);
      const { start, end } = this.getMonthRange(input.month);
      where.date = { gte: start, lt: end };
    }

    return await this.prisma.specialLeave.findMany({
      where,
      include: { user: { select: { id: true, name: true, branchId: true } } },
      orderBy: { date: 'asc' },
    });
  }

  public async cancelSpecialLeave(id: string) {
    const leave = await this.prisma.specialLeave.findUnique({ where: { id } });
    if (!leave) {
      throw new NotFoundException('특별 일정을 찾을 수 없습니다');
    }

    return await this.prisma.specialLeave.update({
      where: { id },
      data: { isActive: false },
    });
  }

  private async ensureExists(id: string): Promise<void> {
    const leave = await this.prisma.leaveRequest.findUnique({ where: { id } });
    if (!leave) {
      throw new NotFoundException('휴가 신청을 찾을 수 없습니다');
    }
  }

  private assertMonth(month: string): void {
    if (!/^\d{4}-\d{2}$/.test(month)) {
      throw new BadRequestException('월은 YYYY-MM 형식이어야 합니다.');
    }
  }

  private getMonthRange(month: string): { start: Date; end: Date } {
    const [year, monthNumber] = month.split('-').map(Number);
    return {
      start: new Date(Date.UTC(year, monthNumber - 1, 1)),
      end: new Date(Date.UTC(year, monthNumber, 1)),
    };
  }

  private startOfDay(date: Date): Date {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  private leaveUnits(leaveType: string): number {
    return leaveType === 'FULL' ? 2 : 1;
  }

  private assertNoSameDayConflict(
    existingLeaves: { date: Date; leaveType: string }[],
    target: Date,
    nextType: string,
  ): void {
    const sameDayLeaves = existingLeaves.filter(
      (leave) => leave.date.getTime() === target.getTime(),
    );

    if (sameDayLeaves.length === 0) return;

    const hasFullDay = sameDayLeaves.some(
      (leave) => leave.leaveType === 'FULL',
    );
    if (hasFullDay || nextType === 'FULL') {
      throw new BadRequestException('이미 해당 날짜에 휴가 신청이 있습니다.');
    }

    const duplicatedHalfDay = sameDayLeaves.some(
      (leave) => leave.leaveType === nextType,
    );
    if (duplicatedHalfDay) {
      throw new BadRequestException('이미 같은 반차 신청이 있습니다.');
    }
  }
}
