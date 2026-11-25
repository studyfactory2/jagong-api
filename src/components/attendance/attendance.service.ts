import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AttendanceStatus, Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { fenceMemberActivity } from '../../database/member-activity-fence';
import { runSerializableTransaction } from '../../database/serializable-transaction';
import {
  MarkAttendanceInput,
  GetAttendanceInput,
  GetMyAttendanceInput,
  UndoPresentAttendanceInput,
} from '../../libs/dto/attendance/attendance.input';
import type {
  AttendanceDto,
  UndoPresentAttendanceResult,
} from '../../libs/dto/attendance/attendance';
import { VerifiedAttendanceService } from './services/verified-attendance.service';
import type { JwtPayload } from '../../libs/dto/user/user';
import {
  assertManagerCanAccessBranch,
  managerBranchScope,
} from '../auth/branch-scope';

@Injectable()
export class AttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly verifiedAttendance: VerifiedAttendanceService,
  ) {}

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
          select: { role: true, branchId: true },
        });
        if (!user) {
          throw new NotFoundException('사용자를 찾을 수 없습니다');
        }
        assertManagerCanAccessBranch(authUser, user.branchId);

        const attendanceDate = this.parseDateOnly(date);
        const markedBy = authUser.userId;
        const where = {
          userId_date_slot: { userId, date: attendanceDate, slot },
        };
        const before = await tx.attendance.findUnique({
          where,
          include: { presentUndo: { select: { id: true } } },
        });
        const canStartUndo =
          authUser.role === Role.ADMIN &&
          user.role === Role.MEMBER &&
          status === AttendanceStatus.PRESENT;

        // /mark is a set, not a toggle: repeating it must never claim an
        // automatic mark, a legacy mark, or another manager's undo.
        if (canStartUndo && before?.status === AttendanceStatus.PRESENT) {
          const { presentUndo, ...record } = before;
          return {
            ...record,
            presentUndoId:
              record.markedBy === markedBy ? (presentUndo?.id ?? null) : null,
          };
        }

        if (before?.presentUndo) {
          await tx.attendancePresentUndo.delete({
            where: { id: before.presentUndo.id },
          });
        }

        // Keep historical manager corrections allowed. This fence coordinates
        // usage evidence; it does not introduce a membership eligibility gate.
        const record = await tx.attendance.upsert({
          where,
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
        if (!canStartUndo) return record;

        const undo = await tx.attendancePresentUndo.create({
          data: {
            attendanceId: record.id,
            previousStatus: before?.status ?? null,
            previousMarkedBy: before?.markedBy ?? null,
            previousReasonType: before?.reasonType ?? null,
            previousReason: before?.reason ?? null,
          },
          select: { id: true },
        });
        return { ...record, presentUndoId: undo.id };
      },
      '출석 상태가 동시에 변경되었습니다. 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );
  }

  public async undoPresent(
    input: UndoPresentAttendanceInput,
    authUser: JwtPayload,
  ): Promise<UndoPresentAttendanceResult> {
    if (authUser.role !== Role.ADMIN) {
      throw new ForbiddenException('관리자만 수동 출석을 취소할 수 있습니다.');
    }
    const { userId, slot, undoId } = input;
    const date = this.parseDateOnly(input.date);
    return runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        const user = await tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: { role: true, branchId: true },
        });
        assertManagerCanAccessBranch(authUser, user.branchId);
        const cell = await tx.attendance.findUnique({
          where: { userId_date_slot: { userId, date, slot } },
          include: { presentUndo: true },
        });
        if (!cell) return { outcome: 'NOT_CURRENT' as const, record: null };
        const { presentUndo, ...record } = cell;
        if (
          user.role !== Role.MEMBER ||
          record.status !== AttendanceStatus.PRESENT ||
          record.markedBy !== authUser.userId ||
          presentUndo?.id !== undoId
        ) {
          return { outcome: 'NOT_CURRENT' as const, record };
        }

        await tx.attendancePresentUndo.delete({ where: { id: undoId } });
        const restored =
          await this.verifiedAttendance.restoreAfterManualPresentInTransaction(
            tx,
            record,
            presentUndo,
          );
        return { outcome: 'UNDONE' as const, record: restored };
      },
      '출석 상태가 동시에 변경되었습니다. 다시 시도해 주세요.',
      ['P2034'],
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

    const query = {
      where,
      include: { user: { select: { id: true, name: true, branchId: true } } },
      orderBy: [{ date: 'desc' }, { slot: 'asc' }],
    } satisfies Prisma.AttendanceFindManyArgs;
    if (authUser.role !== Role.ADMIN)
      return this.prisma.attendance.findMany(query);

    const records = await this.prisma.attendance.findMany({
      ...query,
      include: { ...query.include, presentUndo: { select: { id: true } } },
    });
    return records.map(({ presentUndo, ...record }) => ({
      ...record,
      presentUndoId:
        record.status === AttendanceStatus.PRESENT &&
        record.markedBy === authUser.userId
          ? (presentUndo?.id ?? null)
          : null,
    }));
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
