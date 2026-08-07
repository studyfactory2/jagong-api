import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Role, StudyIntervalState } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import {
  OvernightVoluntaryStudyBlockDto,
  OvernightVoluntaryStudyReportDto,
} from '../../../libs/dto/study-statistics/study-statistics';
import { addSeoulDays, parseSeoulDateOnly } from '../../../libs/seoul-time';
import { StudyDurationAggregationService } from '../../study-time/services/study-duration-aggregation.service';

const HOUR_MS = 60 * 60 * 1000;
const OVERNIGHT_START_HOUR = 22;
const OVERNIGHT_END_HOUR = 9;

type StudyBlock = Readonly<{
  startsAt: Date;
  endsAtExclusive: Date;
}>;

@Injectable()
export class VoluntaryStudyReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly studyDuration: StudyDurationAggregationService,
  ) {}

  public async getOvernightReport(
    userId: string,
    date: string,
    generatedAt: Date = new Date(),
  ): Promise<OvernightVoluntaryStudyReportDto> {
    const reportDate = this.parseReportDate(date);
    const now = this.validDate(generatedAt);
    const startsAt = new Date(
      addSeoulDays(reportDate, -1).getTime() + OVERNIGHT_START_HOUR * HOUR_MS,
    );
    const endsAtExclusive = new Date(
      reportDate.getTime() + OVERNIGHT_END_HOUR * HOUR_MS,
    );
    const countedThroughAt = new Date(
      Math.max(
        startsAt.getTime(),
        Math.min(now.getTime(), endsAtExclusive.getTime()),
      ),
    );
    const window = { startsAt, endsAtExclusive };

    return await this.prisma.$transaction(async (tx) => {
      const member = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, role: true },
      });
      if (!member || member.role !== Role.MEMBER) {
        throw new NotFoundException('회원을 찾을 수 없습니다.');
      }

      const duration = await this.studyDuration.aggregateUserInTransaction(
        tx,
        member.id,
        window,
        now,
      );
      const intervals =
        countedThroughAt > startsAt
          ? await tx.studyInterval.findMany({
              where: {
                userId: member.id,
                state: StudyIntervalState.STUDY,
                startedAt: { lt: countedThroughAt },
                OR: [{ endedAt: null }, { endedAt: { gt: startsAt } }],
              },
              select: {
                startedAt: true,
                endedAt: true,
              },
              orderBy: { startedAt: 'asc' },
            })
          : [];
      const blocks = this.mergeBlocks(
        intervals.flatMap((interval) => {
          const clippedStart =
            interval.startedAt > startsAt ? interval.startedAt : startsAt;
          const intervalEnd = interval.endedAt ?? now;
          const clippedEnd =
            intervalEnd < countedThroughAt ? intervalEnd : countedThroughAt;

          return clippedEnd > clippedStart
            ? [{ startsAt: clippedStart, endsAtExclusive: clippedEnd }]
            : [];
        }),
      );
      const blockDtos = blocks.map((block) => this.toBlockDto(block));
      const longestContinuousStudySeconds = blockDtos.reduce(
        (longest, block) => Math.max(longest, block.studySeconds),
        0,
      );

      return {
        generatedAt: now,
        date,
        userId: member.id,
        name: member.name,
        window,
        countedThroughAt,
        studySeconds: duration.studySeconds,
        studyBlockCount: blockDtos.length,
        longestContinuousStudySeconds,
        firstStudyStartedAt: blockDtos[0]?.startsAt ?? null,
        lastStudyEndedAtExclusive:
          blockDtos[blockDtos.length - 1]?.endsAtExclusive ?? null,
        blocks: blockDtos,
      };
    });
  }

  private parseReportDate(value: string): Date {
    const date =
      typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
        ? parseSeoulDateOnly(value)
        : null;
    if (!date) {
      throw new BadRequestException('날짜는 YYYY-MM-DD 형식이어야 합니다.');
    }
    return date;
  }

  private validDate(value: Date): Date {
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new BadRequestException('조회 시간이 올바르지 않습니다.');
    }
    return value;
  }

  private mergeBlocks(blocks: StudyBlock[]): StudyBlock[] {
    const merged: StudyBlock[] = [];

    for (const block of blocks) {
      const previous = merged[merged.length - 1];
      if (!previous || block.startsAt > previous.endsAtExclusive) {
        merged.push(block);
        continue;
      }
      if (block.endsAtExclusive <= previous.endsAtExclusive) continue;

      merged[merged.length - 1] = {
        startsAt: previous.startsAt,
        endsAtExclusive: block.endsAtExclusive,
      };
    }

    return merged;
  }

  private toBlockDto(block: StudyBlock): OvernightVoluntaryStudyBlockDto {
    return {
      ...block,
      studySeconds: Math.floor(
        (block.endsAtExclusive.getTime() - block.startsAt.getTime()) / 1000,
      ),
    };
  }
}
