import { Injectable } from '@nestjs/common';
import {
  Prisma,
  StudyIntervalState,
  StudyTransitionSource,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { StudyTimeStatusDto } from '../../../libs/dto/study-time/study-time';

type ActiveStudySession = Prisma.StudySessionGetPayload<{
  include: {
    intervals: true;
  };
}>;

@Injectable()
export class StudyTimeStatusService {
  constructor(private readonly prisma: PrismaService) {}

  public async getStatus(userId: string): Promise<StudyTimeStatusDto> {
    const session = await this.prisma.studySession.findUnique({
      where: { openUserKey: userId },
      include: {
        intervals: {
          where: {
            endedAt: null,
            openSessionKey: { not: null },
          },
          orderBy: { startedAt: 'desc' },
        },
      },
    });

    return session && !session.endedAt
      ? this.toStatus(session)
      : this.inactiveStatus();
  }

  public async getStatusInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<StudyTimeStatusDto> {
    const current = await this.findCurrentSessionInTransaction(tx, userId);
    return current ? this.toStatus(current) : this.inactiveStatus();
  }

  public toStatus(
    session:
      | Pick<ActiveStudySession, 'id' | 'startedAt' | 'intervals'>
      | { id: string; startedAt: Date },
    interval?: {
      state: StudyIntervalState;
      source: StudyTransitionSource;
      startedAt: Date;
    },
  ): StudyTimeStatusDto {
    const currentInterval =
      interval ??
      ('intervals' in session
        ? session.intervals.find(
            (candidate) =>
              !candidate.endedAt && candidate.openSessionKey === session.id,
          )
        : undefined);
    return {
      active: true,
      sessionId: session.id,
      state: currentInterval?.state ?? null,
      source: currentInterval?.source ?? null,
      sessionStartedAt: session.startedAt,
      stateStartedAt: currentInterval?.startedAt ?? null,
    };
  }

  public inactiveStatus(): StudyTimeStatusDto {
    return {
      active: false,
      sessionId: null,
      state: null,
      source: null,
      sessionStartedAt: null,
      stateStartedAt: null,
    };
  }

  private async findCurrentSessionInTransaction(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<ActiveStudySession | null> {
    const session = await tx.studySession.findUnique({
      where: { openUserKey: userId },
      include: {
        intervals: {
          where: {
            endedAt: null,
            openSessionKey: { not: null },
          },
          orderBy: { startedAt: 'desc' },
        },
      },
    });

    return session && !session.endedAt ? session : null;
  }
}
