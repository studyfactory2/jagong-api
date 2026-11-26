import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, StudyIntervalState } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import {
  addSeoulDays,
  addSeoulMonths,
  startOfSeoulDay,
  startOfSeoulMonth,
  startOfSeoulWeek,
} from '../../../libs/seoul-time';

export type StudyDurationWindow = Readonly<{
  startsAt: Date;
  endsAtExclusive: Date;
}>;

export type UserStudyDuration = Readonly<{
  userId: string;
  studySeconds: number;
}>;

export type StudyDurationBucket = Readonly<{
  startsAt: Date;
  endsAtExclusive: Date;
  studySeconds: number;
}>;

type StudyIntervalClient = Pick<Prisma.TransactionClient, 'studyInterval'>;

type CameraStudyTotals = {
  userId: string;
  todayStudySeconds: number;
  currentWeekStudySeconds: number;
  previousWeekStudySeconds: number;
};

@Injectable()
export class StudyDurationAggregationService {
  constructor(private readonly prisma: PrismaService) {}

  public todayWindow(referenceAt: Date = new Date()): StudyDurationWindow {
    const startsAt = startOfSeoulDay(this.validDate(referenceAt));
    return {
      startsAt,
      endsAtExclusive: addSeoulDays(startsAt, 1),
    };
  }

  public currentWeekWindow(
    referenceAt: Date = new Date(),
  ): StudyDurationWindow {
    const startsAt = startOfSeoulWeek(this.validDate(referenceAt));
    return {
      startsAt,
      endsAtExclusive: addSeoulDays(startsAt, 7),
    };
  }

  public currentMonthWindow(
    referenceAt: Date = new Date(),
  ): StudyDurationWindow {
    const startsAt = startOfSeoulMonth(this.validDate(referenceAt));
    return {
      startsAt,
      endsAtExclusive: addSeoulMonths(startsAt, 1),
    };
  }

  public async aggregateUser(
    userId: string,
    window: StudyDurationWindow,
    now: Date = new Date(),
  ): Promise<UserStudyDuration> {
    return await this.aggregateUserWithClient(this.prisma, userId, window, now);
  }

  public async aggregateUserInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    window: StudyDurationWindow,
    now: Date = new Date(),
  ): Promise<UserStudyDuration> {
    return await this.aggregateUserWithClient(tx, userId, window, now);
  }

  public async aggregateUsers(
    userIds: string[],
    window: StudyDurationWindow,
    now: Date = new Date(),
  ): Promise<UserStudyDuration[]> {
    return await this.aggregateUsersWithClient(
      this.prisma,
      userIds,
      window,
      now,
    );
  }

  public async aggregateUsersInTransaction(
    tx: Prisma.TransactionClient,
    userIds: string[],
    window: StudyDurationWindow,
    now: Date = new Date(),
  ): Promise<UserStudyDuration[]> {
    return await this.aggregateUsersWithClient(tx, userIds, window, now);
  }

  public async aggregateCameraWindowsInTransaction(
    tx: Prisma.TransactionClient,
    userIds: string[],
    windows: {
      today: StudyDurationWindow;
      currentWeek: StudyDurationWindow;
      previousWeek: StudyDurationWindow;
    },
    now: Date,
  ): Promise<CameraStudyTotals[]> {
    if (!userIds.length) return [];

    // Prisma DateTime columns store UTC clock values as timestamp without time zone.
    const utc = (date: Date) =>
      Prisma.sql`(${date.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
    const secondsIn = (window: StudyDurationWindow) => {
      const start = utc(window.startsAt);
      const end = utc(
        window.endsAtExclusive < now ? window.endsAtExclusive : now,
      );
      return Prisma.sql`FLOOR(SUM(EXTRACT(EPOCH FROM GREATEST(
        interval '0 seconds',
        LEAST(COALESCE("endedAt", ${end}), ${end}) - GREATEST("startedAt", ${start})
      ))))::double precision`;
    };

    // One grouped read per camera poll; do not transfer individual study intervals.
    return tx.$queryRaw<CameraStudyTotals[]>`
      SELECT "userId",
             ${secondsIn(windows.today)} AS "todayStudySeconds",
             ${secondsIn(windows.currentWeek)} AS "currentWeekStudySeconds",
             ${secondsIn(windows.previousWeek)} AS "previousWeekStudySeconds"
      FROM "StudyInterval"
      WHERE "userId" IN (${Prisma.join(userIds)})
        AND "state" = 'STUDY'
        AND "startedAt" < ${utc(now)}
        AND ("endedAt" IS NULL OR "endedAt" > ${utc(windows.previousWeek.startsAt)})
      GROUP BY "userId"
    `;
  }

  private async aggregateUserWithClient(
    client: StudyIntervalClient,
    userId: string,
    window: StudyDurationWindow,
    now: Date,
  ): Promise<UserStudyDuration> {
    const normalizedUserId = this.validUserId(userId);
    const [duration] = await this.aggregateUsersWithClient(
      client,
      [normalizedUserId],
      window,
      now,
    );
    return duration;
  }

  private async aggregateUsersWithClient(
    client: StudyIntervalClient,
    userIds: string[],
    window: StudyDurationWindow,
    now: Date,
  ): Promise<UserStudyDuration[]> {
    const normalizedUserIds = this.uniqueUserIds(userIds);
    const validatedWindow = this.validWindow(window);
    const validatedNow = this.validDate(now);
    const totalsByUserId = new Map(
      normalizedUserIds.map((userId) => [userId, 0]),
    );

    if (normalizedUserIds.length === 0) return [];

    const effectiveEnd =
      validatedWindow.endsAtExclusive < validatedNow
        ? validatedWindow.endsAtExclusive
        : validatedNow;
    if (effectiveEnd <= validatedWindow.startsAt) {
      return this.toDurations(normalizedUserIds, totalsByUserId);
    }

    const intervals = await client.studyInterval.findMany({
      where: {
        userId: { in: normalizedUserIds },
        state: StudyIntervalState.STUDY,
        startedAt: { lt: effectiveEnd },
        OR: [{ endedAt: null }, { endedAt: { gt: validatedWindow.startsAt } }],
      },
      select: {
        userId: true,
        startedAt: true,
        endedAt: true,
      },
    });

    for (const interval of intervals) {
      const clippedStart =
        interval.startedAt > validatedWindow.startsAt
          ? interval.startedAt
          : validatedWindow.startsAt;
      const intervalEnd = interval.endedAt ?? validatedNow;
      const clippedEnd =
        intervalEnd < effectiveEnd ? intervalEnd : effectiveEnd;
      const durationMilliseconds =
        clippedEnd.getTime() - clippedStart.getTime();

      if (durationMilliseconds <= 0) continue;
      totalsByUserId.set(
        interval.userId,
        (totalsByUserId.get(interval.userId) ?? 0) + durationMilliseconds,
      );
    }

    return this.toDurations(normalizedUserIds, totalsByUserId);
  }

  public async aggregateUserBySeoulDay(
    userId: string,
    window: StudyDurationWindow,
    now: Date = new Date(),
  ): Promise<StudyDurationBucket[]> {
    const normalizedUserId = this.validUserId(userId);
    const validatedWindow = this.validWindow(window);
    const validatedNow = this.validDate(now);
    const buckets = this.seoulDayBuckets(validatedWindow);
    const millisecondsByBucket = buckets.map(() => 0);
    const effectiveEnd =
      validatedWindow.endsAtExclusive < validatedNow
        ? validatedWindow.endsAtExclusive
        : validatedNow;

    if (effectiveEnd > validatedWindow.startsAt) {
      const intervals = await this.prisma.studyInterval.findMany({
        where: {
          userId: normalizedUserId,
          state: StudyIntervalState.STUDY,
          startedAt: { lt: effectiveEnd },
          OR: [
            { endedAt: null },
            { endedAt: { gt: validatedWindow.startsAt } },
          ],
        },
        select: {
          startedAt: true,
          endedAt: true,
        },
      });

      for (const interval of intervals) {
        const intervalEnd = interval.endedAt ?? validatedNow;
        for (let index = 0; index < buckets.length; index += 1) {
          const bucket = buckets[index];
          const clippedStart =
            interval.startedAt > bucket.startsAt
              ? interval.startedAt
              : bucket.startsAt;
          const boundedIntervalEnd =
            intervalEnd < effectiveEnd ? intervalEnd : effectiveEnd;
          const clippedEnd =
            boundedIntervalEnd < bucket.endsAtExclusive
              ? boundedIntervalEnd
              : bucket.endsAtExclusive;
          const durationMilliseconds =
            clippedEnd.getTime() - clippedStart.getTime();
          if (durationMilliseconds <= 0) continue;
          millisecondsByBucket[index] += durationMilliseconds;
        }
      }
    }

    return buckets.map((bucket, index) => {
      return {
        ...bucket,
        studySeconds: Math.floor(millisecondsByBucket[index] / 1000),
      };
    });
  }

  public async aggregateUserBySeoulWeekInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
    window: StudyDurationWindow,
    now: Date = new Date(),
  ): Promise<StudyDurationBucket[]> {
    const normalizedUserId = this.validUserId(userId);
    const { startsAt, endsAtExclusive } = this.validWindow(window);
    const validatedNow = this.validDate(now);
    const weekCount =
      (endsAtExclusive.getTime() - startsAt.getTime()) /
      (7 * 24 * 60 * 60 * 1000);
    if (
      startOfSeoulWeek(startsAt).getTime() !== startsAt.getTime() ||
      !Number.isInteger(weekCount) ||
      weekCount < 1 ||
      weekCount > 52
    ) {
      throw new BadRequestException(
        '공부 시간 조회 기간은 월요일 기준 1~52주여야 합니다.',
      );
    }

    const buckets = Array.from({ length: weekCount }, (_, index) => ({
      startsAt: addSeoulDays(startsAt, index * 7),
      endsAtExclusive: addSeoulDays(startsAt, (index + 1) * 7),
    }));
    const millisecondsByBucket = buckets.map(() => 0);
    const effectiveEnd =
      endsAtExclusive < validatedNow ? endsAtExclusive : validatedNow;
    if (effectiveEnd > startsAt) {
      const intervals = await tx.studyInterval.findMany({
        where: {
          userId: normalizedUserId,
          state: StudyIntervalState.STUDY,
          startedAt: { lt: effectiveEnd },
          OR: [{ endedAt: null }, { endedAt: { gt: startsAt } }],
        },
        select: { startedAt: true, endedAt: true },
      });

      for (const interval of intervals) {
        const intervalEnd = interval.endedAt ?? validatedNow;
        for (let index = 0; index < buckets.length; index += 1) {
          const bucket = buckets[index];
          const clippedStart = Math.max(
            interval.startedAt.getTime(),
            bucket.startsAt.getTime(),
          );
          const clippedEnd = Math.min(
            intervalEnd.getTime(),
            bucket.endsAtExclusive.getTime(),
            effectiveEnd.getTime(),
          );
          if (clippedEnd > clippedStart) {
            millisecondsByBucket[index] += clippedEnd - clippedStart;
          }
        }
      }
    }

    // Match whole-window totals: floor once per week, not once per day/interval.
    return buckets.map((bucket, index) => ({
      ...bucket,
      studySeconds: Math.floor(millisecondsByBucket[index] / 1000),
    }));
  }

  private validWindow(window: StudyDurationWindow): StudyDurationWindow {
    if (!window) {
      throw new BadRequestException('공부 시간 조회 기간이 올바르지 않습니다.');
    }

    const startsAt = this.validDate(window.startsAt);
    const endsAtExclusive = this.validDate(window.endsAtExclusive);
    if (startsAt >= endsAtExclusive) {
      throw new BadRequestException('공부 시간 조회 기간이 올바르지 않습니다.');
    }

    return { startsAt, endsAtExclusive };
  }

  private seoulDayBuckets(
    window: StudyDurationWindow,
  ): Array<Pick<StudyDurationBucket, 'startsAt' | 'endsAtExclusive'>> {
    const buckets: Array<
      Pick<StudyDurationBucket, 'startsAt' | 'endsAtExclusive'>
    > = [];
    let startsAt = window.startsAt;

    while (startsAt < window.endsAtExclusive) {
      const nextDay = addSeoulDays(startsAt, 1);
      const endsAtExclusive =
        nextDay < window.endsAtExclusive ? nextDay : window.endsAtExclusive;
      buckets.push({ startsAt, endsAtExclusive });
      startsAt = endsAtExclusive;
    }

    return buckets;
  }

  private validDate(value: Date): Date {
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new BadRequestException('공부 시간 조회 기간이 올바르지 않습니다.');
    }
    return value;
  }

  private validUserId(userId: string): string {
    const normalized = userId?.trim();
    if (!normalized) {
      throw new BadRequestException('회원 정보가 필요합니다.');
    }
    return normalized;
  }

  private uniqueUserIds(userIds: string[]): string[] {
    if (!Array.isArray(userIds)) {
      throw new BadRequestException('회원 정보가 필요합니다.');
    }
    return [...new Set(userIds.map((userId) => this.validUserId(userId)))];
  }

  private toDurations(
    userIds: string[],
    totalsByUserId: Map<string, number>,
  ): UserStudyDuration[] {
    return userIds.map((userId) => ({
      userId,
      studySeconds: Math.floor((totalsByUserId.get(userId) ?? 0) / 1000),
    }));
  }
}
