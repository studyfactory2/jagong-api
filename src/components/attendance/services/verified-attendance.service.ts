import {
  ConflictException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  type Attendance,
  AttendanceStatus,
  DayOfWeek,
  LeaveStatus,
  LeaveType,
  MemberStatus,
  Prisma,
  Role,
  SpecialLeaveType,
  StudyIntervalState,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { fenceMemberActivity } from '../../../database/member-activity-fence';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import {
  addSeoulDays,
  minuteInSeoul,
  seoulDateOnly,
  startOfSeoulDay,
} from '../../../libs/seoul-time';
import { isMemberEligibleAt } from '../../membership/domain/member-eligibility';
import { isOvernightAccountingWindow } from '../../study-time/domain/study-schedule-policy';
import {
  isStudyTimetableWindow,
  resolveCurrentTimetableWindow,
  timetableTimeToMinute,
  type TimetableWindow,
} from '../../timetable/domain/timetable-window';
import { classifyVerifiedAttendanceArrival } from '../domain/attendance-arrival-policy';

// This is a background safety net; leave pool headroom for camera webhooks and
// the authoritative study-state reconciliation running elsewhere.
const ACTIVE_ATTENDANCE_SYNC_CONCURRENCY = 2;
const ATTENDANCE_FINALIZATION_CURSOR_KEY = 'regular-attendance-v1';
const ATTENDANCE_FINALIZATION_SETTLE_MS = 2 * 60_000;
const ATTENDANCE_FINALIZATION_GROUPS_PER_TICK = 2;

type TimetableWindowBounds = Readonly<{
  startedAt: Date;
  endsAt: Date;
}>;

type FinalizedStudyPeriod = Readonly<{
  window: TimetableWindow;
  bounds: TimetableWindowBounds;
}>;

type ApprovedLeaveCoverage = Readonly<{
  reasonType: string;
  reason: string | null;
}>;

type AttendanceFinalizationCursorState = Readonly<{
  enabledFrom: Date;
  completedThrough: Date;
}>;

type BeforeManualPresent = Readonly<{
  previousStatus: AttendanceStatus | null;
  previousMarkedBy: string | null;
  previousReasonType: string | null;
  previousReason: string | null;
}>;

@Injectable()
export class VerifiedAttendanceService implements OnApplicationBootstrap {
  private readonly logger = new Logger(VerifiedAttendanceService.name);
  private activeSyncRunning = false;

  constructor(private readonly prisma: PrismaService) {}

  // The caller has authorized and fenced this precise manual mark in its transaction.
  public async restoreAfterManualPresentInTransaction(
    tx: Prisma.TransactionClient,
    current: Attendance,
    before: BeforeManualPresent,
    referenceAt: Date = new Date(),
  ): Promise<Attendance | null> {
    const { id, userId, date, slot, firstStudyAt, lateSeconds } = current;
    const unsafe = () =>
      new ConflictException(
        '기존 출석 근거를 확인할 수 없어 취소하지 않았습니다.',
      );
    if (
      !current.markedBy ||
      current.status !== AttendanceStatus.PRESENT ||
      Number.isNaN(referenceAt.getTime())
    )
      throw unsafe();

    const restoreBefore = () => {
      if (!before.previousStatus) throw unsafe();
      return tx.attendance.update({
        where: { id },
        data: {
          status: before.previousStatus,
          reasonType: before.previousReasonType,
          reason: before.previousReason,
          markedBy: before.previousMarkedBy,
        },
      });
    };
    if (before.previousMarkedBy) return restoreBefore();
    if (
      (firstStudyAt === null) !== (lateSeconds === null) ||
      (lateSeconds !== null && lateSeconds < 0)
    )
      throw unsafe();

    const timetable = await tx.timetable.findMany({ orderBy: { slot: 'asc' } });
    const periods = this.studyPeriodsForSeoulDate(timetable, date);
    const period = periods.find((item) => item.window.slot === slot);
    const removeFreshMark = async () => {
      if (before.previousStatus || firstStudyAt || lateSeconds !== null)
        throw unsafe();
      await tx.attendance.delete({ where: { id } });
      return null;
    };
    // Timetable has no historical versions. Edited work windows may change
    // the interval boundaries or which periods a half-day leave covered.
    if (
      !period ||
      (period.bounds.endsAt <= referenceAt &&
        timetable.some(
          (row) =>
            isStudyTimetableWindow(row) &&
            row.updatedAt > period.bounds.startedAt,
        ))
    ) {
      if (!firstStudyAt && before.previousStatus) return restoreBefore();
      if (!firstStudyAt && date > seoulDateOnly(referenceAt))
        return removeFreshMark();
      throw unsafe();
    }

    const { startedAt, endsAt } = period.bounds;
    const cursor = await tx.attendanceFinalizationCursor.findUnique({
      where: { key: ATTENDANCE_FINALIZATION_CURSOR_KEY },
      select: { enabledFrom: true, completedThrough: true },
    });
    const endedInFinalizationEra =
      !!cursor && startedAt >= cursor.enabledFrom && endsAt <= referenceAt;
    const inCurrentPeriod =
      startedAt <= referenceAt &&
      referenceAt < endsAt &&
      !isOvernightAccountingWindow(referenceAt) &&
      resolveCurrentTimetableWindow(timetable, referenceAt)?.slot === slot;

    const verifiedAt =
      inCurrentPeriod || endedInFinalizationEra
        ? await this.firstVerifiedStudyAt(
            tx,
            userId,
            period.bounds,
            referenceAt,
          )
        : null;
    // Do not reinterpret an existing schedule-relative fact using a changed
    // timetable, or remove it because an old interval is no longer queryable.
    if (
      firstStudyAt &&
      (firstStudyAt < startedAt ||
        firstStudyAt >= endsAt ||
        (verifiedAt && verifiedAt.getTime() !== firstStudyAt.getTime()))
    )
      throw unsafe();
    const arrival = firstStudyAt ?? verifiedAt;
    const coverage = () =>
      this.approvedLeaveCoverageInTransaction(
        tx,
        userId,
        date,
        slot,
        periods.map((item) => item.window),
      );
    if (arrival) {
      const seconds =
        lateSeconds ??
        Math.max(
          0,
          Math.floor((arrival.getTime() - startedAt.getTime()) / 1000),
        );
      const classified = classifyVerifiedAttendanceArrival(seconds);
      const leave =
        classified === AttendanceStatus.ABSENT ? await coverage() : null;
      return tx.attendance.update({
        where: { id },
        data: {
          status: leave ? AttendanceStatus.EXCUSED : classified,
          markedBy: null,
          reasonType: leave?.reasonType ?? null,
          reason: leave?.reason ?? null,
          firstStudyAt: arrival,
          lateSeconds: seconds,
        },
      });
    }
    // Old positive rows can predate stored arrival facts. Do not turn those
    // historical records into absences just because their proof is unavailable.
    if (
      before.previousStatus === AttendanceStatus.PRESENT ||
      before.previousStatus === AttendanceStatus.LATE
    )
      return restoreBefore();
    // Leave reconciliation can have finalized this one cell before the batch
    // cursor advanced. Its previous automatic non-arrival is evidence of that.
    const hadAutomaticNonArrival =
      before.previousStatus === AttendanceStatus.ABSENT ||
      before.previousStatus === AttendanceStatus.EXCUSED;
    if (
      endedInFinalizationEra &&
      cursor &&
      (endsAt <= cursor.completedThrough || hadAutomaticNonArrival)
    ) {
      const member = await tx.user.findUnique({
        where: { id: userId },
        select: {
          role: true,
          isActive: true,
          memberStatus: true,
          branchId: true,
          startDate: true,
          membershipEnd: true,
        },
      });
      if (member?.branchId && isMemberEligibleAt(member, startedAt)) {
        const leave = await coverage();
        return tx.attendance.update({
          where: { id },
          data: {
            status: leave ? AttendanceStatus.EXCUSED : AttendanceStatus.ABSENT,
            markedBy: null,
            reasonType: leave?.reasonType ?? null,
            reason: leave?.reason ?? null,
          },
        });
      }
    }
    return before.previousStatus ? restoreBefore() : removeFreshMark();
  }

  public async onApplicationBootstrap(): Promise<void> {
    const referenceAt = new Date();
    const result = await this.initializeFinalizationCursor(referenceAt);
    if (result.initialized) {
      this.logger.log(
        `Attendance finalization enabled from ${result.cursor.enabledFrom.toISOString()}.`,
      );
    }
  }

  @Cron('15 * * * * *', {
    name: 'verified-attendance-reconciliation',
    waitForCompletion: true,
  })
  public async reconcileActiveAttendance(): Promise<void> {
    const referenceAt = new Date();
    const timetable = await this.prisma.timetable.findMany({
      orderBy: { slot: 'asc' },
    });

    await this.syncActiveCurrentStudyPeriod(timetable, referenceAt);
    await this.finalizeEndedStudyPeriods(timetable, referenceAt);
  }

  public async syncCurrentStudyPeriod(
    userId: string,
    requestedSlot?: number,
    referenceAt: Date = new Date(),
  ): Promise<void> {
    await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        await this.syncCurrentStudyPeriodInTransaction(
          tx,
          userId,
          requestedSlot,
          referenceAt,
        );
      },
      '출석 상태가 동시에 변경되었습니다. 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );
  }

  private async syncCurrentStudyPeriodFromSnapshot(
    userId: string,
    referenceAt: Date,
    timetable: readonly TimetableWindow[],
  ): Promise<void> {
    await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        await this.syncCurrentStudyPeriodInTransaction(
          tx,
          userId,
          undefined,
          referenceAt,
          timetable,
        );
      },
      '출석 상태가 동시에 변경되었습니다. 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );
  }

  public async syncActiveCurrentStudyPeriod(
    timetable: readonly TimetableWindow[],
    referenceAt: Date = new Date(),
  ): Promise<void> {
    if (Number.isNaN(referenceAt.getTime())) {
      return;
    }

    const window = resolveCurrentTimetableWindow(timetable, referenceAt);
    if (
      isOvernightAccountingWindow(referenceAt) ||
      !isStudyTimetableWindow(window)
    ) {
      return;
    }
    const bounds = this.timetableWindowBounds(window, referenceAt);
    if (!bounds) {
      return;
    }
    if (this.activeSyncRunning) {
      this.logger.warn('Skipping overlapping active attendance sync.');
      return;
    }

    this.activeSyncRunning = true;
    try {
      const date = seoulDateOnly(bounds.startedAt);
      const [verifiedUsers, recordedUsers] = await Promise.all([
        this.prisma.studyInterval.findMany({
          where: {
            state: StudyIntervalState.STUDY,
            startedAt: { lt: bounds.endsAt, lte: referenceAt },
            OR: [{ endedAt: null }, { endedAt: { gt: bounds.startedAt } }],
          },
          select: { userId: true },
          distinct: ['userId'],
        }),
        this.prisma.attendance.findMany({
          where: {
            date,
            slot: window.slot,
            firstStudyAt: { not: null },
          },
          select: { userId: true },
        }),
      ]);
      const candidateUserIds = [
        ...new Set(
          [...verifiedUsers, ...recordedUsers].map((user) => user.userId),
        ),
      ];

      for (
        let offset = 0;
        offset < candidateUserIds.length;
        offset += ACTIVE_ATTENDANCE_SYNC_CONCURRENCY
      ) {
        const batch = candidateUserIds.slice(
          offset,
          offset + ACTIVE_ATTENDANCE_SYNC_CONCURRENCY,
        );
        const results = await Promise.allSettled(
          batch.map((userId) =>
            this.syncCurrentStudyPeriodFromSnapshot(
              userId,
              referenceAt,
              timetable,
            ),
          ),
        );
        results.forEach((result, index) => {
          if (result.status === 'rejected') {
            this.logger.error(
              `Failed to sync verified attendance for ${batch[index]}`,
              result.reason,
            );
          }
        });
      }
    } finally {
      this.activeSyncRunning = false;
    }
  }

  public async finalizeEndedStudyPeriods(
    timetable: readonly TimetableWindow[],
    referenceAt: Date = new Date(),
  ): Promise<void> {
    if (Number.isNaN(referenceAt.getTime())) return;

    const cursor = await this.prisma.attendanceFinalizationCursor.findUnique({
      where: { key: ATTENDANCE_FINALIZATION_CURSOR_KEY },
      select: { enabledFrom: true, completedThrough: true },
    });
    if (!cursor) {
      throw new Error(
        'Attendance finalization cursor is missing after application startup.',
      );
    }
    const settledThrough = new Date(
      referenceAt.getTime() - ATTENDANCE_FINALIZATION_SETTLE_MS,
    );
    if (settledThrough <= cursor.completedThrough) return;

    const firstDate = seoulDateOnly(cursor.completedThrough);
    const lastDate = seoulDateOnly(settledThrough);
    const dayCount =
      Math.floor((lastDate.getTime() - firstDate.getTime()) / 86_400_000) + 1;
    if (dayCount <= 0) return;

    const pendingPeriods = Array.from({ length: dayCount }, (_, index) => {
      const date = new Date(firstDate.getTime() + index * 86_400_000);
      const allPeriods = this.studyPeriodsForSeoulDate(timetable, date);
      return allPeriods
        .filter(
          ({ bounds }) =>
            bounds.startedAt >= cursor.enabledFrom &&
            bounds.endsAt > cursor.completedThrough &&
            bounds.endsAt <= settledThrough,
        )
        .map((period) => ({ allPeriods, period }));
    })
      .flat()
      .sort(
        (left, right) =>
          left.period.bounds.endsAt.getTime() -
            right.period.bounds.endsAt.getTime() ||
          left.period.bounds.startedAt.getTime() -
            right.period.bounds.startedAt.getTime() ||
          left.period.window.slot - right.period.window.slot,
      );
    if (pendingPeriods.length === 0) return;

    const periodGroups = new Map<
      number,
      Array<(typeof pendingPeriods)[number]>
    >();
    for (const pending of pendingPeriods) {
      const endsAt = pending.period.bounds.endsAt.getTime();
      const group = periodGroups.get(endsAt) ?? [];
      group.push(pending);
      periodGroups.set(endsAt, group);
    }
    const groupsToProcess = [...periodGroups.entries()].slice(
      0,
      ATTENDANCE_FINALIZATION_GROUPS_PER_TICK,
    );
    let completedThrough = cursor.completedThrough;

    const candidates = await this.prisma.user.findMany({
      where: {
        role: Role.MEMBER,
        isActive: true,
        memberStatus: MemberStatus.ACTIVE,
        branchId: { not: null },
        startDate: { not: null },
        membershipEnd: { not: null },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });

    for (const [groupEndsAt, group] of groupsToProcess) {
      let failed = false;
      for (const { allPeriods, period } of group) {
        for (
          let offset = 0;
          offset < candidates.length;
          offset += ACTIVE_ATTENDANCE_SYNC_CONCURRENCY
        ) {
          const batch = candidates.slice(
            offset,
            offset + ACTIVE_ATTENDANCE_SYNC_CONCURRENCY,
          );
          const results = await Promise.allSettled(
            batch.map(({ id }) =>
              this.finalizeMemberStudyPeriod(
                id,
                period,
                allPeriods.map(({ window }) => window),
              ),
            ),
          );
          results.forEach((result, index) => {
            if (result.status === 'rejected') {
              failed = true;
              this.logger.error(
                `Failed to finalize attendance for ${batch[index].id} slot ${period.window.slot}`,
                result.reason,
              );
            }
          });
        }
      }
      if (failed) {
        this.logger.error(
          `Attendance finalization cursor remains at ${completedThrough.toISOString()} after group ${new Date(groupEndsAt).toISOString()} failed. Later periods will wait for a successful retry.`,
        );
        break;
      }

      await this.prisma.attendanceFinalizationCursor.updateMany({
        where: {
          key: ATTENDANCE_FINALIZATION_CURSOR_KEY,
          completedThrough: { lt: new Date(groupEndsAt) },
        },
        data: { completedThrough: new Date(groupEndsAt) },
      });
      completedThrough = new Date(groupEndsAt);
    }
  }

  private async initializeFinalizationCursor(referenceAt: Date): Promise<{
    cursor: AttendanceFinalizationCursorState;
    initialized: boolean;
  }> {
    return await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const existing = await tx.attendanceFinalizationCursor.findUnique({
          where: { key: ATTENDANCE_FINALIZATION_CURSOR_KEY },
          select: { enabledFrom: true, completedThrough: true },
        });
        if (existing) return { cursor: existing, initialized: false };

        const created = await tx.attendanceFinalizationCursor.create({
          data: {
            key: ATTENDANCE_FINALIZATION_CURSOR_KEY,
            enabledFrom: referenceAt,
            completedThrough: referenceAt,
          },
          select: { enabledFrom: true, completedThrough: true },
        });
        return { cursor: created, initialized: true };
      },
      '출석 마감 기준이 동시에 변경되었습니다. 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );
  }

  public async reconcileEndedMemberDate(
    userId: string,
    date: Date,
    referenceAt: Date = new Date(),
  ): Promise<void> {
    if (Number.isNaN(date.getTime()) || Number.isNaN(referenceAt.getTime())) {
      return;
    }
    await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        await this.reconcileEndedMemberDateInTransaction(
          tx,
          userId,
          date,
          referenceAt,
        );
      },
      '휴가 출석 상태가 동시에 변경되었습니다. 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );
  }

  // Leave transactions also call this after their own writes. Attendance is
  // derived from existing STUDY evidence; this path never admits new room use.
  public async reconcileEndedMemberDateInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    date: Date,
    referenceAt: Date = new Date(),
    affectedPeriods?: LeaveType | readonly number[],
  ): Promise<void> {
    if (Number.isNaN(date.getTime()) || Number.isNaN(referenceAt.getTime())) {
      return;
    }
    const timetable = await tx.timetable.findMany({ orderBy: { slot: 'asc' } });
    const allPeriods = this.studyPeriodsForSeoulDate(timetable, date);
    const workWindows = allPeriods.map(({ window }) => window);
    const cursor = await tx.attendanceFinalizationCursor.findUnique({
      where: { key: ATTENDANCE_FINALIZATION_CURSOR_KEY },
      select: { enabledFrom: true },
    });
    if (!cursor) return;
    const affectedSlots = Array.isArray(affectedPeriods)
      ? new Set(affectedPeriods)
      : affectedPeriods === LeaveType.MORNING
        ? new Set(workWindows.slice(0, 2).map((window) => window.slot))
        : affectedPeriods === LeaveType.AFTERNOON
          ? new Set(workWindows.slice(2).map((window) => window.slot))
          : null;

    for (const period of allPeriods) {
      if (period.bounds.startedAt < cursor.enabledFrom) continue;
      if (period.bounds.endsAt > referenceAt) continue;
      if (affectedSlots && !affectedSlots.has(period.window.slot)) continue;
      await this.finalizeMemberStudyPeriodInTransaction(
        tx,
        userId,
        period,
        workWindows,
      );
    }
  }

  private async finalizeMemberStudyPeriod(
    userId: string,
    period: FinalizedStudyPeriod,
    workWindows: readonly TimetableWindow[],
  ): Promise<void> {
    await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        await this.finalizeMemberStudyPeriodInTransaction(
          tx,
          userId,
          period,
          workWindows,
        );
      },
      '출석 마감 상태가 동시에 변경되었습니다. 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );
  }

  private async finalizeMemberStudyPeriodInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    period: FinalizedStudyPeriod,
    workWindows: readonly TimetableWindow[],
  ): Promise<void> {
    const member = await tx.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        isActive: true,
        memberStatus: true,
        branchId: true,
        startDate: true,
        membershipEnd: true,
      },
    });
    if (
      !member?.branchId ||
      !isMemberEligibleAt(member, period.bounds.startedAt)
    ) {
      return;
    }

    const date = seoulDateOnly(period.bounds.startedAt);
    const existing = await tx.attendance.findUnique({
      where: {
        userId_date_slot: { userId, date, slot: period.window.slot },
      },
      select: {
        id: true,
        status: true,
        firstStudyAt: true,
        lateSeconds: true,
        markedBy: true,
        reasonType: true,
        reason: true,
      },
    });
    const verifiedAt = await this.firstVerifiedStudyAt(
      tx,
      userId,
      period.bounds,
      period.bounds.endsAt,
    );

    if (verifiedAt) {
      const lateSeconds = Math.max(
        0,
        Math.floor(
          (verifiedAt.getTime() - period.bounds.startedAt.getTime()) / 1000,
        ),
      );
      const classifiedStatus = classifyVerifiedAttendanceArrival(lateSeconds);

      if (existing?.markedBy) {
        if (
          existing.firstStudyAt?.getTime() !== verifiedAt.getTime() ||
          existing.lateSeconds !== lateSeconds
        ) {
          await tx.attendance.update({
            where: { id: existing.id },
            data: { firstStudyAt: verifiedAt, lateSeconds },
          });
        }
        return;
      }

      const coverage =
        classifiedStatus === AttendanceStatus.ABSENT
          ? await this.approvedLeaveCoverageInTransaction(
              tx,
              userId,
              date,
              period.window.slot,
              workWindows,
            )
          : null;
      const status = coverage ? AttendanceStatus.EXCUSED : classifiedStatus;
      const reasonType = coverage?.reasonType ?? null;
      const reason = coverage?.reason ?? null;

      if (!existing) {
        const created = await tx.attendance.createMany({
          data: [
            {
              userId,
              date,
              slot: period.window.slot,
              status,
              firstStudyAt: verifiedAt,
              lateSeconds,
              reasonType,
              reason,
            },
          ],
          skipDuplicates: true,
        });
        if (created.count > 0) return;
      }

      await tx.attendance.updateMany({
        where: { userId, date, slot: period.window.slot, markedBy: null },
        data: {
          status,
          firstStudyAt: verifiedAt,
          lateSeconds,
          reasonType,
          reason,
        },
      });
      return;
    }

    if (existing?.markedBy) return;

    const coverage = await this.approvedLeaveCoverageInTransaction(
      tx,
      userId,
      date,
      period.window.slot,
      workWindows,
    );
    const status = coverage
      ? AttendanceStatus.EXCUSED
      : AttendanceStatus.ABSENT;
    const data = {
      status,
      firstStudyAt: null,
      lateSeconds: null,
      reasonType: coverage?.reasonType ?? null,
      reason: coverage?.reason ?? null,
    };

    if (!existing) {
      const created = await tx.attendance.createMany({
        data: [{ userId, date, slot: period.window.slot, ...data }],
        skipDuplicates: true,
      });
      if (created.count > 0) return;
    }

    await tx.attendance.updateMany({
      where: { userId, date, slot: period.window.slot, markedBy: null },
      data,
    });
  }

  // Camera callers hold the member fence; standalone wrappers acquire it first.
  public async syncCurrentStudyPeriodInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    requestedSlot: number | undefined,
    referenceAt: Date,
    timetableSnapshot?: readonly TimetableWindow[],
  ): Promise<void> {
    if (
      Number.isNaN(referenceAt.getTime()) ||
      isOvernightAccountingWindow(referenceAt)
    ) {
      return;
    }

    const timetable =
      timetableSnapshot ??
      (await tx.timetable.findMany({
        select: {
          slot: true,
          startTime: true,
          endTime: true,
          isBreak: true,
        },
      }));
    const window = resolveCurrentTimetableWindow(timetable, referenceAt);
    if (
      !isStudyTimetableWindow(window) ||
      (requestedSlot !== undefined && requestedSlot !== window.slot)
    ) {
      return;
    }

    const bounds = this.timetableWindowBounds(window, referenceAt);
    if (!bounds) return;

    const verifiedAt = await this.firstVerifiedStudyAt(
      tx,
      userId,
      bounds,
      referenceAt,
    );
    const date = seoulDateOnly(bounds.startedAt);
    const existing = await tx.attendance.findUnique({
      where: { userId_date_slot: { userId, date, slot: window.slot } },
      select: {
        id: true,
        status: true,
        firstStudyAt: true,
        lateSeconds: true,
        markedBy: true,
        reasonType: true,
        reason: true,
      },
    });

    if (!verifiedAt) {
      if (!existing?.firstStudyAt) return;

      if (existing.markedBy) {
        await tx.attendance.update({
          where: { id: existing.id },
          data: { firstStudyAt: null, lateSeconds: null },
        });
      } else {
        // This slice does not create ABSENT. If a provisional automatic fact
        // loses its STUDY proof, retract that auto row instead.
        await tx.attendance.deleteMany({
          where: {
            id: existing.id,
            markedBy: null,
            firstStudyAt: { not: null },
          },
        });
      }
      return;
    }

    // The current ledger is canonical. Camera reconciliation may backdate an
    // interval after an earlier provisional sync, so never preserve a stale
    // stored minimum when the verified ledger now says otherwise.
    const firstStudyAt = verifiedAt;
    const sameVerifiedFact =
      existing?.firstStudyAt?.getTime() === firstStudyAt.getTime();
    // Preserve the schedule-relative snapshot while its underlying fact stays
    // the same. If reconciliation changes that fact, recalculate it.
    const lateSeconds =
      sameVerifiedFact && existing.lateSeconds !== null
        ? existing.lateSeconds
        : Math.max(
            0,
            Math.floor(
              (firstStudyAt.getTime() - bounds.startedAt.getTime()) / 1000,
            ),
          );
    const classifiedStatus = classifyVerifiedAttendanceArrival(lateSeconds);

    if (existing?.markedBy) {
      if (!sameVerifiedFact || existing.lateSeconds !== lateSeconds) {
        // Arrival facts remain useful for audit after a manager correction,
        // but markedBy keeps the official status authoritative.
        await tx.attendance.update({
          where: { id: existing.id },
          data: { firstStudyAt, lateSeconds },
        });
      }
      return;
    }

    const coverage =
      classifiedStatus === AttendanceStatus.ABSENT
        ? await this.approvedLeaveCoverageInTransaction(
            tx,
            userId,
            date,
            window.slot,
            timetable.filter(isStudyTimetableWindow),
          )
        : null;
    const status = coverage ? AttendanceStatus.EXCUSED : classifiedStatus;
    const reasonType = coverage?.reasonType ?? null;
    const reason = coverage?.reason ?? null;

    if (!existing) {
      // createMany(skipDuplicates) prevents an attendance-key race from being
      // mistaken for the camera track P2002 handled by the outer transaction.
      const created = await tx.attendance.createMany({
        data: [
          {
            userId,
            date,
            slot: window.slot,
            status,
            firstStudyAt,
            lateSeconds,
            reasonType,
            reason,
          },
        ],
        skipDuplicates: true,
      });
      if (created.count > 0) return;
    }

    if (
      !existing ||
      !sameVerifiedFact ||
      existing.lateSeconds !== lateSeconds ||
      existing.status !== status ||
      existing.reasonType !== reasonType ||
      existing.reason !== reason
    ) {
      // The markedBy predicate also protects a manager correction racing this
      // automatic sync inside another serializable transaction.
      await tx.attendance.updateMany({
        where: { userId, date, slot: window.slot, markedBy: null },
        data: {
          status,
          firstStudyAt,
          lateSeconds,
          reasonType,
          reason,
        },
      });
    }
  }

  private async approvedLeaveCoverageInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    date: Date,
    slot: number,
    workWindows: readonly TimetableWindow[],
  ): Promise<ApprovedLeaveCoverage | null> {
    const orderedSlots = [...workWindows]
      .sort((left, right) => {
        const leftMinute = timetableTimeToMinute(left.startTime);
        const rightMinute = timetableTimeToMinute(right.startTime);
        return leftMinute - rightMinute || left.slot - right.slot;
      })
      .map((window) => window.slot);
    const periodIndex = orderedSlots.indexOf(slot);
    if (periodIndex < 0) return null;

    const [specialLeave, leaveRequest, fixedLeave] = await Promise.all([
      tx.specialLeave.findFirst({
        where: {
          userId,
          date,
          isActive: true,
          slots: { has: slot },
          slotCancellations: { none: { date, slot } },
        },
        select: { type: true, reason: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      tx.leaveRequest.findFirst({
        where: {
          userId,
          date,
          status: LeaveStatus.APPROVED,
          leaveType: {
            in: [
              LeaveType.FULL,
              periodIndex < 2 ? LeaveType.MORNING : LeaveType.AFTERNOON,
            ],
          },
          slotCancellations: { none: { date, slot } },
        },
        select: { leaveType: true, reason: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      tx.fixedLeave.findFirst({
        where: {
          userId,
          OR: [
            { isActive: true, cancelledFromDate: null },
            { cancelledFromDate: { gt: date } },
          ],
          dayOfWeek: this.dayOfWeekForDate(date),
          slots: { has: slot },
          AND: [
            { OR: [{ startDate: null }, { startDate: { lte: date } }] },
            { OR: [{ endDate: null }, { endDate: { gte: date } }] },
          ],
          exceptions: { none: { date } },
          slotCancellations: { none: { date, slot } },
        },
        select: { reason: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    ]);

    if (specialLeave) {
      return {
        reasonType: this.specialLeaveLabel(specialLeave.type),
        reason: specialLeave.reason?.trim() || null,
      };
    }

    if (leaveRequest) {
      return {
        reasonType: this.leaveRequestLabel(leaveRequest.leaveType),
        reason: leaveRequest.reason?.trim() || null,
      };
    }

    if (fixedLeave) {
      return {
        reasonType: '고정 휴무',
        reason: fixedLeave.reason?.trim() || null,
      };
    }

    return null;
  }

  private studyPeriodsForSeoulDate(
    timetable: readonly TimetableWindow[],
    date: Date,
  ): FinalizedStudyPeriod[] {
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth();
    const day = date.getUTCDate();
    const dayStart = new Date(Date.UTC(year, month, day) - 9 * 60 * 60 * 1000);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    const midday = new Date(dayStart.getTime() + 12 * 60 * 60 * 1000);

    return timetable
      .filter(isStudyTimetableWindow)
      .map((window) => ({
        window,
        bounds: this.timetableWindowBounds(window, midday),
      }))
      .filter(
        (
          period,
        ): period is Readonly<{
          window: TimetableWindow;
          bounds: TimetableWindowBounds;
        }> =>
          Boolean(
            period.bounds &&
            period.bounds.startedAt >= dayStart &&
            period.bounds.startedAt < dayEnd &&
            resolveCurrentTimetableWindow(
              timetable,
              period.bounds.startedAt,
            ) === period.window,
          ),
      )
      .sort(
        (left, right) =>
          left.bounds.startedAt.getTime() - right.bounds.startedAt.getTime(),
      );
  }

  private dayOfWeekForDate(date: Date): DayOfWeek {
    const values = [
      DayOfWeek.SUN,
      DayOfWeek.MON,
      DayOfWeek.TUE,
      DayOfWeek.WED,
      DayOfWeek.THU,
      DayOfWeek.FRI,
      DayOfWeek.SAT,
    ] as const;
    return values[date.getUTCDay()];
  }

  private leaveRequestLabel(type: LeaveType): string {
    if (type === LeaveType.MORNING) return '오전 반차';
    if (type === LeaveType.AFTERNOON) return '오후 반차';
    return '월차';
  }

  private specialLeaveLabel(type: SpecialLeaveType): string {
    if (type === SpecialLeaveType.GENERIC) return '휴무';
    if (type === SpecialLeaveType.OUTING) return '외출';
    if (type === SpecialLeaveType.MOCK_EXAM) return '모의시험';
    return '스터디';
  }

  private async firstVerifiedStudyAt(
    tx: Prisma.TransactionClient,
    userId: string,
    bounds: TimetableWindowBounds,
    referenceAt: Date,
  ): Promise<Date | null> {
    const intervals = await tx.studyInterval.findMany({
      where: {
        userId,
        state: StudyIntervalState.STUDY,
        startedAt: { lt: bounds.endsAt, lte: referenceAt },
        OR: [{ endedAt: null }, { endedAt: { gt: bounds.startedAt } }],
      },
      select: { startedAt: true, endedAt: true },
      orderBy: { startedAt: 'asc' },
    });

    for (const interval of intervals) {
      const candidate =
        interval.startedAt > bounds.startedAt
          ? interval.startedAt
          : bounds.startedAt;
      if (
        candidate <= referenceAt &&
        (!interval.endedAt || interval.endedAt > candidate)
      ) {
        return candidate;
      }
    }

    return null;
  }

  private timetableWindowBounds(
    window: TimetableWindow,
    referenceAt: Date,
  ): TimetableWindowBounds | null {
    const startMinute = timetableTimeToMinute(window.startTime);
    const endMinute = timetableTimeToMinute(window.endTime);
    if (!Number.isFinite(startMinute) || !Number.isFinite(endMinute)) {
      return null;
    }

    const today = startOfSeoulDay(referenceAt);
    if (startMinute <= endMinute) {
      return {
        startedAt: new Date(today.getTime() + startMinute * 60_000),
        endsAt: new Date(today.getTime() + endMinute * 60_000),
      };
    }

    if (minuteInSeoul(referenceAt) >= startMinute) {
      return {
        startedAt: new Date(today.getTime() + startMinute * 60_000),
        endsAt: new Date(addSeoulDays(today, 1).getTime() + endMinute * 60_000),
      };
    }

    return {
      startedAt: new Date(
        addSeoulDays(today, -1).getTime() + startMinute * 60_000,
      ),
      endsAt: new Date(today.getTime() + endMinute * 60_000),
    };
  }
}
