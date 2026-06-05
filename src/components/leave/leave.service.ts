import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { Prisma, LeaveStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateLeaveInput,
  GetLeavesInput,
} from '../../libs/dto/leave/leave.input';
import { LeaveDto } from '../../libs/dto/leave/leave';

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

    // "주 1회" — a student may have at most ONE leave per week.
    // Rejected requests don't count, so a student can re-request after a rejection.
    const { weekStart, weekEnd } = this.getWeekRange(target);
    const alreadyThisWeek = await this.prisma.leaveRequest.findFirst({
      where: {
        userId,
        date: { gte: weekStart, lt: weekEnd },
        status: { not: LeaveStatus.REJECTED },
      },
    });
    if (alreadyThisWeek) {
      throw new BadRequestException('휴가는 주 1회만 신청할 수 있습니다');
    }

    return this.prisma.leaveRequest.create({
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
    return this.prisma.leaveRequest.findMany({
      where: { userId },
      orderBy: { date: 'desc' },
    });
  }

  // ════════════ ADMIN / STAFF ════════════
  public async getLeaves(input: GetLeavesInput): Promise<LeaveDto[]> {
    const { status, branchId, date } = input;

    const where: Prisma.LeaveRequestWhereInput = {};
    if (status) where.status = status;
    if (date) where.date = new Date(date);
    if (branchId) where.user = { branchId };

    return this.prisma.leaveRequest.findMany({
      where,
      include: { user: { select: { id: true, name: true, branchId: true } } },
      orderBy: { date: 'desc' },
    });
  }

  public async approveLeave(id: string): Promise<LeaveDto> {
    await this.ensureExists(id);
    return this.prisma.leaveRequest.update({
      where: { id },
      data: { status: LeaveStatus.APPROVED },
    });
  }

  public async rejectLeave(id: string): Promise<LeaveDto> {
    await this.ensureExists(id);
    return this.prisma.leaveRequest.update({
      where: { id },
      data: { status: LeaveStatus.REJECTED },
    });
  }

  private async ensureExists(id: string): Promise<void> {
    const leave = await this.prisma.leaveRequest.findUnique({ where: { id } });
    if (!leave) {
      throw new NotFoundException('휴가 신청을 찾을 수 없습니다');
    }
  }
}
