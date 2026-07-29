import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { firstSeoulMondayOnOrAfter } from '../../libs/seoul-time';

const CHALLENGE_WEEK_COUNT = 4;
const WEEKLY_TARGET_HOURS = 60;
const SECONDS_PER_HOUR = 60 * 60;
const WEEKLY_TARGET_SECONDS = WEEKLY_TARGET_HOURS * SECONDS_PER_HOUR;
const DAYS_PER_WEEK = 7;
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const SERIALIZABLE_ATTEMPTS = 3;

type StudyChallengeWithWeeks = Prisma.StudyChallengeGetPayload<{
  include: { weeks: true };
}>;

@Injectable()
export class StudyChallengeService {
  constructor(private readonly prisma: PrismaService) {}

  public async ensureFourWeekChallenge(
    userId: string,
    referenceAt: Date,
  ): Promise<StudyChallengeWithWeeks> {
    if (!userId.trim()) {
      throw new BadRequestException('회원 정보가 필요합니다.');
    }
    if (
      !(referenceAt instanceof Date) ||
      !Number.isFinite(referenceAt.getTime())
    ) {
      throw new BadRequestException('도전 시작 기준일이 올바르지 않습니다.');
    }

    const startsAt = firstSeoulMondayOnOrAfter(referenceAt);
    const endsAtExclusive = this.addDays(
      startsAt,
      CHALLENGE_WEEK_COUNT * DAYS_PER_WEEK,
    );
    const weeks = Array.from({ length: CHALLENGE_WEEK_COUNT }, (_, index) => {
      const weekStartsAt = this.addDays(startsAt, index * DAYS_PER_WEEK);
      return {
        weekNumber: index + 1,
        startsAt: weekStartsAt,
        endsAtExclusive: this.addDays(weekStartsAt, DAYS_PER_WEEK),
      };
    });

    return await this.runSerializable(async (tx) => {
      const member = await tx.user.findUnique({
        where: { id: userId },
        select: { role: true },
      });
      if (!member) {
        throw new NotFoundException('회원을 찾을 수 없습니다.');
      }
      if (member.role !== Role.MEMBER) {
        throw new BadRequestException('회원만 공부 도전에 참여할 수 있습니다.');
      }

      const existing = await tx.studyChallenge.findUnique({
        where: { userId_startsAt: { userId, startsAt } },
        include: { weeks: { orderBy: { weekNumber: 'asc' } } },
      });
      if (existing) {
        this.assertCompleteChallenge(existing, weeks);
        return existing;
      }

      return await tx.studyChallenge.create({
        data: {
          userId,
          startsAt,
          endsAtExclusive,
          requiredWeeks: CHALLENGE_WEEK_COUNT,
          weeklyTargetSeconds: WEEKLY_TARGET_SECONDS,
          weeks: { create: weeks },
        },
        include: { weeks: { orderBy: { weekNumber: 'asc' } } },
      });
    });
  }

  private assertCompleteChallenge(
    challenge: StudyChallengeWithWeeks,
    expectedWeeks: Array<{
      weekNumber: number;
      startsAt: Date;
      endsAtExclusive: Date;
    }>,
  ): void {
    const expectedEnd =
      expectedWeeks[expectedWeeks.length - 1]?.endsAtExclusive;
    const complete =
      expectedEnd !== undefined &&
      challenge.requiredWeeks === CHALLENGE_WEEK_COUNT &&
      challenge.weeklyTargetSeconds === WEEKLY_TARGET_SECONDS &&
      challenge.endsAtExclusive.getTime() === expectedEnd.getTime() &&
      challenge.weeks.length === CHALLENGE_WEEK_COUNT &&
      challenge.weeks.every((week, index) => {
        const expected = expectedWeeks[index];
        return (
          week.weekNumber === expected.weekNumber &&
          week.startsAt.getTime() === expected.startsAt.getTime() &&
          week.endsAtExclusive.getTime() === expected.endsAtExclusive.getTime()
        );
      });

    if (!complete) {
      throw new ConflictException(
        '기존 공부 도전의 주차 정보가 완전하지 않습니다.',
      );
    }
  }

  private addDays(date: Date, days: number): Date {
    return new Date(date.getTime() + days * MILLISECONDS_PER_DAY);
  }

  private async runSerializable<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < SERIALIZABLE_ATTEMPTS; attempt += 1) {
      try {
        return await this.prisma.$transaction(operation, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
      } catch (error) {
        const retryable =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          (error.code === 'P2002' || error.code === 'P2034');
        if (!retryable || attempt === SERIALIZABLE_ATTEMPTS - 1) {
          if (retryable) {
            throw new ConflictException(
              '공부 도전이 동시에 생성되었습니다. 다시 시도해 주세요.',
            );
          }
          throw error;
        }
      }
    }

    throw new ConflictException('공부 도전 생성을 다시 시도해 주세요.');
  }
}
