import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

@Injectable()
export class StudyTimeSessionClosureService {
  public async closeIntervals(
    tx: Prisma.TransactionClient,
    intervalIds: string[],
    referenceAt: Date,
  ): Promise<void> {
    if (intervalIds.length === 0) return;

    const intervals = await tx.studyInterval.findMany({
      where: { id: { in: intervalIds } },
      select: { id: true, startedAt: true },
    });
    for (const interval of intervals) {
      await tx.studyInterval.updateMany({
        where: { id: interval.id, endedAt: null },
        data: {
          endedAt:
            interval.startedAt > referenceAt ? interval.startedAt : referenceAt,
          openSessionKey: null,
        },
      });
    }
    await tx.studyInterval.updateMany({
      where: {
        id: { in: intervalIds },
        openSessionKey: { not: null },
      },
      data: { openSessionKey: null },
    });
  }

  public async closeOpenIntervalsForSession(
    tx: Prisma.TransactionClient,
    sessionId: string,
    referenceAt: Date,
  ): Promise<void> {
    const intervals = await tx.studyInterval.findMany({
      where: {
        sessionId,
        OR: [{ endedAt: null }, { openSessionKey: { not: null } }],
      },
      select: { id: true },
    });
    await this.closeIntervals(
      tx,
      intervals.map((interval) => interval.id),
      referenceAt,
    );
  }
}
