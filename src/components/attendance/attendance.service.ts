import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AttendanceStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { fenceMemberActivity } from '../../database/member-activity-fence';
import { runSerializableTransaction } from '../../database/serializable-transaction';
import {
  MarkAttendanceInput,
  GetAttendanceInput,
  GetMyAttendanceInput,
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
    input: GetMyAttendanceInput = {},
  ): Promise<AttendanceDto[]> {
    const { date, from, to } = input;
    if (date && (from || to)) {
      throw new BadRequestException(
        '날짜와 조회 기간은 동시에 사용할 수 없습니다.',
      );
    }
    if (Boolean(from) !== Boolean(to)) {
      throw new BadRequestException('시작일과 종료일을 함께 입력해 주세요.');
    }

    const where: Prisma.AttendanceWhereInput = { userId };
    if (date) where.date = this.parseDateOnly(date);
    if (from && to) {
      const startsAt = this.parseDateOnly(from);
      const endsAtInclusive = this.parseDateOnly(to);
      const daySpan = Math.floor(
        (endsAtInclusive.getTime() - startsAt.getTime()) / 86_400_000,
      );
      if (daySpan < 0) {
        throw new BadRequestException('종료일은 시작일보다 빠를 수 없습니다.');
      }
      if (daySpan >= 42) {
        throw new BadRequestException('출석 조회 기간은 최대 42일입니다.');
      }
      where.date = {
        gte: startsAt,
        lt: new Date(endsAtInclusive.getTime() + 86_400_000),
      };
    }

    return this.prisma.attendance.findMany({
      where,
      orderBy: from
        ? [{ date: 'asc' }, { slot: 'asc' }]
        : [{ date: 'desc' }, { slot: 'asc' }],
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

    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: { id: true, branchId: true },
        });
        if (!user) {
          throw new NotFoundException('사용자를 찾을 수 없습니다');
        }
        assertManagerCanAccessBranch(authUser, user.branchId);

        const attendanceDate = this.parseDateOnly(date);
        const markedBy = authUser.userId;

        // Keep historical manager corrections allowed. This fence coordinates
        // usage evidence; it does not introduce a membership eligibility gate.
        return await tx.attendance.upsert({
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
      },
      '출석 상태가 동시에 변경되었습니다. 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );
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
