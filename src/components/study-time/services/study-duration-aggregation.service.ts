import { BadRequestException, Injectable } from '@nestjs/common';
import { StudyIntervalState } from '@prisma/client';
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
    const normalizedUserId = this.validUserId(userId);
    const [duration] = await this.aggregateUsers(
      [normalizedUserId],
      window,
      now,
    );
    return duration;
  }

  public async aggregateUsers(
    userIds: string[],
    window: StudyDurationWindow,
    now: Date = new Date(),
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

    const intervals = await this.prisma.studyInterval.findMany({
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
