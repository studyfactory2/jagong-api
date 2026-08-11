import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AttendanceStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  MarkAttendanceInput,
  GetAttendanceInput,
} from '../../libs/dto/attendance/attendance.input';
import { AttendanceDto } from '../../libs/dto/attendance/attendance';
import type { JwtPayload } from '../../libs/dto/user/user';
import {
  assertManagerCanAccessBranch,
  managerBranchScope,
} from '../auth/branch-scope';

@Injectable()
export class AttendanceService {
  constructor(private readonly prisma: PrismaService) {}

  public async getMyAttendance(
    userId: string,
    date?: string,
  ): Promise<AttendanceDto[]> {
    const where: Prisma.AttendanceWhereInput = { userId };
    if (date) where.date = this.parseDateOnly(date);

    return this.prisma.attendance.findMany({
      where,
      orderBy: [{ date: 'desc' }, { slot: 'asc' }],
    });
  }

  // ════════════════════════════════════════════
  // ADMIN / STAFF
  // ════════════════════════════════════════════

  // Mark or correct a student's attendance for a given date + slot.
  // This is the "필요시 관리자가 수정" path. Verified camera activity
  // auto-records PRESENT/LATE, while markedBy keeps this correction authoritative.
  public async markAttendance(
    input: MarkAttendanceInput,
    authUser: JwtPayload,
  ): Promise<AttendanceDto> {
    const { userId, date, slot, status } = input;
    const reasonType =
      status === AttendanceStatus.EXCUSED
        ? input.reasonType?.trim() || null
        : null;
    const reason =
      status === AttendanceStatus.EXCUSED ? input.reason?.trim() || null : null;

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, branchId: true },
    });
    if (!user) {
      throw new NotFoundException('사용자를 찾을 수 없습니다');
    }
    assertManagerCanAccessBranch(authUser, user.branchId);

    const attendanceDate = this.parseDateOnly(date);
    const markedBy = authUser.userId;

    // Upsert on the @@unique([userId, date, slot]) constraint, so re-marking
    // the same slot updates instead of creating a duplicate.
    return this.prisma.attendance.upsert({
      where: {
        userId_date_slot: { userId, date: attendanceDate, slot },
      },
      update: { status, markedBy, reasonType, reason },
      create: {
        userId,
        date: attendanceDate,
        slot,
        status,
        markedBy,
        reasonType,
        reason,
      },
    });
  }

  // View attendance, optionally filtered by date / branch / a single user.
  public async getAttendance(
    input: GetAttendanceInput,
    authUser: JwtPayload,
  ): Promise<AttendanceDto[]> {
    const { date, userId } = input;
    const branchId = managerBranchScope(authUser, input.branchId);

    const where: Prisma.AttendanceWhereInput = {};
    if (date) where.date = this.parseDateOnly(date);
    if (userId) where.userId = userId;
    if (branchId) where.user = { branchId };

    return this.prisma.attendance.findMany({
      where,
      include: {
        // Select only safe user fields — never the password hash.
        user: { select: { id: true, name: true, branchId: true } },
      },
      orderBy: [{ date: 'desc' }, { slot: 'asc' }],
    });
  }

  private parseDateOnly(value: string): Date {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) {
      throw new BadRequestException('날짜는 YYYY-MM-DD 형식이어야 합니다.');
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));

    if (
      Number.isNaN(date.getTime()) ||
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      throw new BadRequestException('날짜가 올바르지 않습니다.');
    }

    return date;
  }
}
