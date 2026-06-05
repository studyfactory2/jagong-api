import { Injectable, NotFoundException } from '@nestjs/common';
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

    // NOTE: business rule "주 1회" (once per week) is NOT enforced yet —
    // add a weekly-count check here when ready.
    return this.prisma.leaveRequest.create({
      data: { userId, date: new Date(date), leaveType, reason },
    });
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
