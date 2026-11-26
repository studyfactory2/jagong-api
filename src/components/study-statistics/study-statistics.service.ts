import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MemberStatus, Prisma, Role, StudyIntervalState } from '@prisma/client';
import { isUUID } from 'class-validator';
import { PrismaService } from '../../database/prisma.service';
import {
  AdminCameraWeeklyStudyDto,
  MonthlyStudyDayDto,
  MonthlyStudyReportDto,
  MonthlyStudyWeekDto,
  StudyDurationTotalDto,
  StudyLeaderboardDto,
  StudyLeaderboardMemberDto,
  StudyStatisticsDto,
  WeeklyStudyHistoryDto,
} from '../../libs/dto/study-statistics/study-statistics';
import { GetWeeklyStudyHistoryInput } from '../../libs/dto/study-statistics/study-statistics.input';
import type { JwtPayload } from '../../libs/dto/user/user';
import {
  addSeoulMonths,
  addSeoulDays,
  parseSeoulDateOnly,
  seoulDateOnly,
  startOfSeoulWeek,
} from '../../libs/seoul-time';
import {
  assertManagerCanAccessBranch,
  managerBranchScope,
} from '../auth/branch-scope';
import {
  StudyDurationAggregationService,
  StudyDurationWindow,
  UserStudyDuration,
} from '../study-time/services/study-duration-aggregation.service';

export type BatchStudyDuration = Readonly<{
  window: StudyDurationWindow;
  totals: UserStudyDuration[];
}>;

@Injectable()
export class StudyStatisticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly studyDuration: StudyDurationAggregationService,
  ) {}

  public async getMyStatistics(
    userId: string,
    generatedAt: Date = new Date(),
  ): Promise<StudyStatisticsDto> {
    const todayWindow = this.studyDuration.todayWindow(generatedAt);
    const currentWeekWindow = this.studyDuration.currentWeekWindow(generatedAt);
    const currentMonthWindow =
      this.studyDuration.currentMonthWindow(generatedAt);

    return await this.prisma.$transaction(async (tx) => {
      const [today, currentWeek, currentMonth] = await Promise.all([
        this.studyDuration.aggregateUserInTransaction(
          tx,
          userId,
          todayWindow,
          generatedAt,
        ),
        this.studyDuration.aggregateUserInTransaction(
          tx,
          userId,
          currentWeekWindow,
          generatedAt,
        ),
        this.studyDuration.aggregateUserInTransaction(
          tx,
          userId,
          currentMonthWindow,
          generatedAt,
        ),
      ]);

      return {
        generatedAt,
        today: this.durationTotal(todayWindow, today.studySeconds),
        currentWeek: this.durationTotal(
          currentWeekWindow,
          currentWeek.studySeconds,
        ),
        currentMonth: this.durationTotal(
          currentMonthWindow,
          currentMonth.studySeconds,
        ),
      };
    });
  }

  public async getMemberStatistics(
    userId: string,
    authUser: JwtPayload,
    generatedAt: Date = new Date(),
  ): Promise<StudyStatisticsDto> {
    const member = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, branchId: true },
    });
    if (!member || member.role !== Role.MEMBER) {
      throw new NotFoundException('회원을 찾을 수 없습니다.');
    }
    assertManagerCanAccessBranch(authUser, member.branchId);

    return await this.getMyStatistics(member.id, generatedAt);
  }

  public async getAdminCameraWeeklyStudy(
    authUser: JwtPayload,
    generatedAt: Date = new Date(),
  ): Promise<AdminCameraWeeklyStudyDto> {
    const branchId = managerBranchScope(authUser);
    const window = this.studyDuration.currentWeekWindow(generatedAt);
    const windows = {
      today: this.studyDuration.todayWindow(generatedAt),
      currentWeek: window,
      previousWeek: {
        startsAt: addSeoulDays(window.startsAt, -7),
        endsAtExclusive: window.startsAt,
      },
    };

    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        const members = await tx.user.findMany({
          where: {
            role: Role.MEMBER,
            ...(branchId ? { branchId } : {}),
          },
          select: { id: true },
          orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
          take: 1000,
        });
        const totals =
          await this.studyDuration.aggregateCameraWindowsInTransaction(
            tx,
            members.map((member) => member.id),
            windows,
            generatedAt,
          );
        const byId = new Map(totals.map((total) => [total.userId, total]));
        return {
          generatedAt,
          window,
          windows,
          members: members.map(({ id }) => {
            const total = byId.get(id);
            const currentWeekStudySeconds = total?.currentWeekStudySeconds ?? 0;
            return {
              userId: id,
              studySeconds: currentWeekStudySeconds,
              todayStudySeconds: total?.todayStudySeconds ?? 0,
              currentWeekStudySeconds,
              previousWeekStudySeconds: total?.previousWeekStudySeconds ?? 0,
            };
          }),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  public async getWeeklyLeaderboard(
    userId: string,
    generatedAt: Date = new Date(),
  ): Promise<StudyLeaderboardDto> {
    const window = this.studyDuration.currentWeekWindow(generatedAt);

    return await this.prisma.$transaction(async (tx) => {
      const viewer = await tx.user.findUnique({
        where: { id: userId },
        select: { branchId: true },
      });
      if (!viewer) {
        throw new NotFoundException('회원을 찾을 수 없습니다.');
      }
      if (!viewer.branchId) {
        throw new BadRequestException(
          '소속 지점이 없어 주간 순위를 볼 수 없습니다.',
        );
      }

      const members = await tx.user.findMany({
        where: {
          role: Role.MEMBER,
          isActive: true,
          memberStatus: MemberStatus.ACTIVE,
          branchId: viewer.branchId,
          startDate: { lte: generatedAt },
          membershipEnd: { gt: generatedAt },
        },
        select: {
          id: true,
          name: true,
        },
      });
      const totals = await this.studyDuration.aggregateUsersInTransaction(
        tx,
        members.map((member) => member.id),
        window,
        generatedAt,
      );
      const totalsByUserId = new Map(
        totals.map((total) => [total.userId, total.studySeconds]),
      );
      const ordered = members
        .map((member) => ({
          userId: member.id,
          name: member.name,
          studySeconds: totalsByUserId.get(member.id) ?? 0,
        }))
        .sort((left, right) => {
          const durationDifference = right.studySeconds - left.studySeconds;
          if (durationDifference !== 0) return durationDifference;
          const nameDifference = left.name.localeCompare(right.name, 'ko-KR');
          if (nameDifference !== 0) return nameDifference;
          return left.userId.localeCompare(right.userId);
        });

      let previousStudySeconds: number | null = null;
      let previousRank = 0;
      const ranked: StudyLeaderboardMemberDto[] = ordered.map(
        (member, index) => {
          if (member.studySeconds !== previousStudySeconds) {
            previousRank = index + 1;
            previousStudySeconds = member.studySeconds;
          }
          return {
            rank: previousRank,
            ...member,
            isMe: member.userId === userId,
          };
        },
      );

      return {
        generatedAt,
        window,
        members: ranked,
      };
    });
  }

  public async getMyMonthlyReport(
    userId: string,
    month: string,
    generatedAt: Date = new Date(),
  ): Promise<MonthlyStudyReportDto> {
    const window = this.monthWindow(month);
    const buckets = await this.studyDuration.aggregateUserBySeoulDay(
      userId,
      window,
      generatedAt,
    );
    const days: MonthlyStudyDayDto[] = buckets.map((bucket) => ({
      date: seoulDateOnly(bucket.startsAt).toISOString().slice(0, 10),
      studySeconds: bucket.studySeconds,
    }));
    const weeks = this.monthlyWeeks(days);

    return {
      generatedAt,
      countedThroughAt: this.countedThroughAt(window, generatedAt),
      month,
      window,
      days,
      weeks,
      monthStudySeconds: days.reduce(
        (total, day) => total + day.studySeconds,
        0,
      ),
    };
  }

  public async getMyWeeklyHistory(
    userId: string,
    input: GetWeeklyStudyHistoryInput,
    generatedAt: Date = new Date(),
  ): Promise<WeeklyStudyHistoryDto> {
    return await this.getWeeklyHistory(userId, input, generatedAt);
  }

  public async getMemberWeeklyHistory(
    userId: string,
    authUser: JwtPayload,
    input: GetWeeklyStudyHistoryInput,
    generatedAt: Date = new Date(),
  ): Promise<WeeklyStudyHistoryDto> {
    managerBranchScope(authUser);
    return await this.getWeeklyHistory(userId, input, generatedAt, authUser);
  }

  private async getWeeklyHistory(
    userId: string,
    input: GetWeeklyStudyHistoryInput,
    generatedAt: Date,
    authUser?: JwtPayload,
  ): Promise<WeeklyStudyHistoryDto> {
    if (typeof userId !== 'string' || !isUUID(userId, '4')) {
      throw new BadRequestException('회원 ID가 올바르지 않습니다.');
    }
    const currentWeek = this.studyDuration.currentWeekWindow(generatedAt);
    const { limit, window } = this.weeklyHistoryWindow(input, currentWeek);

    return await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        const member = await tx.user.findUnique({
          where: { id: userId },
          select: { id: true, role: true, branchId: true, createdAt: true },
        });
        if (!member || member.role !== Role.MEMBER) {
          throw new NotFoundException('회원을 찾을 수 없습니다.');
        }
        if (authUser) assertManagerCanAccessBranch(authUser, member.branchId);

        const earliestStudy = await tx.studyInterval.findFirst({
          where: {
            userId: member.id,
            state: StudyIntervalState.STUDY,
            startedAt: { lt: generatedAt },
          },
          orderBy: { startedAt: 'asc' },
          select: { startedAt: true },
        });
        // Keep zero-record weeks since account creation, plus any older stored study.
        // This paging floor is not proof of historical recording coverage.
        const historyStartsAt = startOfSeoulWeek(
          new Date(
            Math.min(
              member.createdAt.getTime(),
              earliestStudy?.startedAt.getTime() ?? member.createdAt.getTime(),
              generatedAt.getTime(),
            ),
          ),
        );
        const startsAt =
          window.startsAt > historyStartsAt ? window.startsAt : historyStartsAt;
        const buckets =
          startsAt < window.endsAtExclusive
            ? await this.studyDuration.aggregateUserBySeoulWeekInTransaction(
                tx,
                member.id,
                { startsAt, endsAtExclusive: window.endsAtExclusive },
                generatedAt,
              )
            : [];
        const weeks = buckets.reverse().map((bucket) => ({
          ...bucket,
          startsOn: seoulDateOnly(bucket.startsAt).toISOString().slice(0, 10),
          endsOnInclusive: seoulDateOnly(
            addSeoulDays(bucket.endsAtExclusive, -1),
          )
            .toISOString()
            .slice(0, 10),
          countedThroughAt: this.countedThroughAt(bucket, generatedAt),
          isCurrentWeek:
            bucket.startsAt.getTime() === currentWeek.startsAt.getTime(),
        }));
        const hasMore = weeks.length > 0 && startsAt > historyStartsAt;

        return {
          userId: member.id,
          generatedAt,
          timeZone: 'Asia/Seoul',
          readOnly: true,
          historyStartsOn: seoulDateOnly(historyStartsAt)
            .toISOString()
            .slice(0, 10),
          limit,
          hasMore,
          nextBefore: hasMore ? weeks[weeks.length - 1].startsOn : null,
          weeks,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  private weeklyHistoryWindow(
    input: GetWeeklyStudyHistoryInput,
    currentWeek: StudyDurationWindow,
  ): { limit: number; window: StudyDurationWindow } {
    const limit = input.limit === undefined ? 12 : input.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 52) {
      throw new BadRequestException(
        '조회할 주 수는 1~52 사이의 정수여야 합니다.',
      );
    }
    let endsAtExclusive = currentWeek.endsAtExclusive;
    if (input.before !== undefined) {
      const before =
        typeof input.before === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(input.before)
          ? parseSeoulDateOnly(input.before)
          : null;
      if (
        !before ||
        startOfSeoulWeek(before).getTime() !== before.getTime() ||
        before > currentWeek.endsAtExclusive
      ) {
        throw new BadRequestException(
          '이전 주 기준일은 다음 주 월요일을 넘지 않는 유효한 월요일 날짜여야 합니다.',
        );
      }
      endsAtExclusive = before;
    }
    return {
      limit,
      window: {
        startsAt: addSeoulDays(endsAtExclusive, -7 * limit),
        endsAtExclusive,
      },
    };
  }

  public async getTodayTotalsInTransaction(
    tx: Prisma.TransactionClient,
    userIds: string[],
    generatedAt: Date,
  ): Promise<BatchStudyDuration> {
    const window = this.studyDuration.todayWindow(generatedAt);
    const totals = await this.studyDuration.aggregateUsersInTransaction(
      tx,
      userIds,
      window,
      generatedAt,
    );
    return { window, totals };
  }

  private durationTotal(
    window: StudyDurationWindow,
    studySeconds: number,
  ): StudyDurationTotalDto {
    return {
      startsAt: window.startsAt,
      endsAtExclusive: window.endsAtExclusive,
      studySeconds,
    };
  }

  private monthWindow(month: string): StudyDurationWindow {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      throw new BadRequestException('월은 YYYY-MM 형식이어야 합니다.');
    }
    const startsAt = parseSeoulDateOnly(`${month}-01`);
    if (!startsAt) {
      throw new BadRequestException('월은 YYYY-MM 형식이어야 합니다.');
    }
    return {
      startsAt,
      endsAtExclusive: addSeoulMonths(startsAt, 1),
    };
  }

  private countedThroughAt(
    window: StudyDurationWindow,
    generatedAt: Date,
  ): Date {
    if (generatedAt <= window.startsAt) return window.startsAt;
    if (generatedAt >= window.endsAtExclusive) return window.endsAtExclusive;
    return generatedAt;
  }

  private monthlyWeeks(days: MonthlyStudyDayDto[]): MonthlyStudyWeekDto[] {
    const weeks: MonthlyStudyWeekDto[] = [];
    let current: MonthlyStudyWeekDto | null = null;

    for (const day of days) {
      const calendarDay = new Date(`${day.date}T00:00:00.000Z`);
      const startsNewWeek = calendarDay.getUTCDay() === 1;
      if (current && startsNewWeek) {
        weeks.push(current);
        current = null;
      }

      if (!current) {
        current = {
          startsOn: day.date,
          endsOnInclusive: day.date,
          studySeconds: 0,
        };
      }
      current.endsOnInclusive = day.date;
      current.studySeconds += day.studySeconds;
    }

    if (current) weeks.push(current);
    return weeks;
  }
}
