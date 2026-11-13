import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, StudyChallengeStatus } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import {
  STUDY_CHALLENGE_RETIREMENT_MESSAGE,
  studyChallengeRetirementResponse,
} from '../domain/study-challenge-retirement';
import {
  studyChallengeResponse,
  studyChallengeRulesResponse,
} from '../domain/study-challenge-response';
import { nextStudyChallengeWindow } from '../domain/study-challenge-window';

@Injectable()
export class StudyChallengeMemberQueryService {
  constructor(private readonly prisma: PrismaService) {}

  public async getStatus(userId: string) {
    return await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        const generatedAt = new Date();
        const [member, currentChallenge, latestResult] = await Promise.all([
          tx.user.findUnique({
            where: { id: userId },
            select: { id: true },
          }),
          tx.studyChallenge.findFirst({
            where: {
              userId,
              confirmedAt: { not: null },
              status: {
                in: [
                  StudyChallengeStatus.SCHEDULED,
                  StudyChallengeStatus.ACTIVE,
                ],
              },
            },
            orderBy: { startsAt: 'asc' },
            include: { weeks: { orderBy: { weekNumber: 'asc' } } },
          }),
          tx.studyChallenge.findFirst({
            where: {
              userId,
              confirmedAt: { not: null },
              status: {
                in: [
                  StudyChallengeStatus.PASSED,
                  StudyChallengeStatus.FAILED,
                  StudyChallengeStatus.CANCELLED,
                  StudyChallengeStatus.WITHDRAWN,
                ],
              },
            },
            orderBy: { startsAt: 'desc' },
            include: { weeks: { orderBy: { weekNumber: 'asc' } } },
          }),
        ]);

        if (!member) {
          throw new NotFoundException('회원을 찾을 수 없습니다.');
        }

        return {
          ...studyChallengeRetirementResponse(),
          generatedAt,
          // Legacy response shape only, not an available enrollment offer.
          joinContractVersion: 2,
          joinRules: studyChallengeRulesResponse(),
          acceptedRules:
            currentChallenge?.confirmedAt && currentChallenge.rulesVersion
              ? studyChallengeRulesResponse(currentChallenge)
              : null,
          nextChallenge: nextStudyChallengeWindow(generatedAt),
          // Reflect the stored enrollment; do not invent a terminal result.
          isParticipating: Boolean(currentChallenge?.confirmedAt),
          canJoin: false,
          unavailableReason: STUDY_CHALLENGE_RETIREMENT_MESSAGE,
          currentChallenge: currentChallenge
            ? studyChallengeResponse(currentChallenge)
            : null,
          latestResult: latestResult
            ? studyChallengeResponse(latestResult)
            : null,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}
