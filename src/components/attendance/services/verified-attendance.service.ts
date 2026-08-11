import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AttendanceStatus, Prisma, StudyIntervalState } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import {
  addSeoulDays,
  minuteInSeoul,
  seoulDateOnly,
  startOfSeoulDay,
} from '../../../libs/seoul-time';
import { isOvernightAccountingWindow } from '../../study-time/domain/study-schedule-policy';
import {
  isStudyTimetableWindow,
  resolveCurrentTimetableWindow,
  timetableTimeToMinute,
  type TimetableWindow,
} from '../../timetable/domain/timetable-window';

const ON_TIME_GRACE_SECONDS = 60;
// This is a background safety net; leave pool headroom for camera webhooks and
// the authoritative study-state reconciliation running elsewhere.
const ACTIVE_ATTENDANCE_SYNC_CONCURRENCY = 2;

type TimetableWindowBounds = Readonly<{
  startedAt: Date;
  endsAt: Date;
}>;

@Injectable()
export class VerifiedAttendanceService {
  private readonly logger = new Logger(VerifiedAttendanceService.name);
  private activeSyncRunning = false;

  constructor(private readonly prisma: PrismaService) {}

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
  }

  public async syncCurrentStudyPeriod(
    userId: string,
    requestedSlot?: number,
    referenceAt: Date = new Date(),
  ): Promise<void> {
    await runSerializableTransaction(
      this.prisma,
      async (tx) => {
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
    const status =
      lateSeconds < ON_TIME_GRACE_SECONDS
        ? AttendanceStatus.PRESENT
        : AttendanceStatus.LATE;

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
          },
        ],
        skipDuplicates: true,
      });
      if (created.count > 0) return;
    }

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

    if (
      !existing ||
      !sameVerifiedFact ||
      existing.lateSeconds !== lateSeconds ||
      existing.status !== status
    ) {
      // The markedBy predicate also protects a manager correction racing this
      // automatic sync inside another serializable transaction.
      await tx.attendance.updateMany({
        where: { userId, date, slot: window.slot, markedBy: null },
        data: { status, firstStudyAt, lateSeconds },
      });
    }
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
