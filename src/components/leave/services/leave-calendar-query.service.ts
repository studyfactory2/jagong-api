import { Injectable } from '@nestjs/common';
import { LeaveStatus } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { expandFixedLeaves } from '../domain/fixed-leave';
import { assertLeaveMonth, leaveMonthRange } from '../domain/leave-date';
import {
  leaveSlotCoverage,
  ordinaryLeaveSlots,
} from '../domain/leave-coverage';

@Injectable()
export class LeaveCalendarQueryService {
  constructor(private readonly prisma: PrismaService) {}

  public async getCalendar(userId: string, month: string) {
    assertLeaveMonth(month);
    const { start, end } = leaveMonthRange(month);

    const [leaves, specialLeaves, fixedLeaves, timetable] =
      await this.prisma.$transaction([
        this.prisma.leaveRequest.findMany({
          where: {
            userId,
            date: { gte: start, lt: end },
            status: { notIn: [LeaveStatus.REJECTED, LeaveStatus.CANCELLED] },
          },
          include: {
            slotCancellations: { select: { date: true, slot: true } },
          },
          orderBy: { date: 'asc' },
        }),
        this.prisma.specialLeave.findMany({
          where: {
            userId,
            date: { gte: start, lt: end },
            isActive: true,
          },
          include: {
            slotCancellations: { select: { date: true, slot: true } },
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
            slotCancellations: {
              where: { date: { gte: start, lt: end } },
              select: { date: true, slot: true },
            },
          },
        }),
        this.prisma.timetable.findMany(),
      ]);
    const fixedItems = expandFixedLeaves(fixedLeaves, start, end);
    const effectiveLeaves = leaves.map(({ slotCancellations, ...leave }) => ({
      ...leave,
      ...leaveSlotCoverage(
        ordinaryLeaveSlots(leave.leaveType, timetable),
        slotCancellations,
        leave.date,
      ),
    }));
    const effectiveSpecialLeaves = specialLeaves.map(
      ({ slotCancellations, ...leave }) => ({
        ...leave,
        ...leaveSlotCoverage(leave.slots, slotCancellations, leave.date),
      }),
    );

    return {
      month,
      // Legacy source fields remain unchanged. Compatible consumers use the
      // explicit effectiveSlots metadata; unified items already carry it in slots.
      leaves: effectiveLeaves,
      specialLeaves: effectiveSpecialLeaves,
      items: [
        ...effectiveLeaves
          .filter((leave) => leave.effectiveSlots.length > 0)
          .map((leave) => ({
            source: 'LEAVE',
            id: leave.id,
            date: leave.date,
            type: leave.leaveType,
            status: leave.status,
            reason: leave.reason,
            slots: leave.effectiveSlots,
            originalSlots: leave.originalSlots,
            effectiveSlots: leave.effectiveSlots,
            cancelledSlots: leave.cancelledSlots,
          })),
        ...effectiveSpecialLeaves
          .filter(
            (leave) =>
              // An old empty-slot special event stays visible as an event, but
              // empty never means full-day attendance coverage.
              leave.slots.length === 0 || leave.effectiveSlots.length > 0,
          )
          .map((leave) => ({
            source: 'SPECIAL',
            id: leave.id,
            date: leave.date,
            type: leave.type,
            status: leave.isActive ? 'ACTIVE' : 'CANCELLED',
            reason: leave.reason,
            slots: leave.effectiveSlots,
            originalSlots: leave.originalSlots,
            effectiveSlots: leave.effectiveSlots,
            cancelledSlots: leave.cancelledSlots,
          })),
        ...fixedItems,
      ].sort((a, b) => a.date.getTime() - b.date.getTime()),
    };
  }
}
