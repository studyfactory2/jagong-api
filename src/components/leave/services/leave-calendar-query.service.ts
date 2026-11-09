import { Injectable } from '@nestjs/common';
import { LeaveStatus } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { expandFixedLeaves } from '../domain/fixed-leave';
import { assertLeaveMonth, leaveMonthRange } from '../domain/leave-date';

@Injectable()
export class LeaveCalendarQueryService {
  constructor(private readonly prisma: PrismaService) {}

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
            OR: [
              { isActive: true, cancelledFromDate: null },
              { cancelledFromDate: { gt: start } },
            ],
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
}
