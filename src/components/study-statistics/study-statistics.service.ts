import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MemberStatus, Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  StudyDurationTotalDto,
  StudyLeaderboardDto,
  StudyLeaderboardMemberDto,
  StudyStatisticsDto,
} from '../../libs/dto/study-statistics/study-statistics';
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
}
