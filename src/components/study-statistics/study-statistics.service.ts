import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MemberStatus, Prisma, Role } from '@prisma/client';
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
} from '../../libs/dto/study-statistics/study-statistics';
import type { JwtPayload } from '../../libs/dto/user/user';
import {
  addSeoulMonths,
  parseSeoulDateOnly,
  seoulDateOnly,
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

    return await this.prisma.$transaction(async (tx) => {
      const members = await tx.user.findMany({
        where: {
          role: Role.MEMBER,
          ...(branchId ? { branchId } : {}),
        },
        select: { id: true },
        orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
        take: 1000,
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

      return {
        generatedAt,
        window,
        members: members.map((member) => ({
          userId: member.id,
          studySeconds: totalsByUserId.get(member.id) ?? 0,
        })),
      };
    });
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
