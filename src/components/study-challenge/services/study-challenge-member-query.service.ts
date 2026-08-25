import { Injectable, NotFoundException } from '@nestjs/common';
import {
  MemberStatus,
  Role,
  StudyChallengeStatus,
  StudyChallengeWeekStatus,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { startOfSeoulDay } from '../../../libs/seoul-time';
import { StudyDurationAggregationService } from '../../study-time/services/study-duration-aggregation.service';
import {
  studyChallengeResponse,
  studyChallengeRulesResponse,
} from '../domain/study-challenge-response';
import { nextStudyChallengeWindow } from '../domain/study-challenge-window';
import { StudyChallengeEligibilityService } from './study-challenge-eligibility.service';
import { StudyChallengeReconciliationService } from './study-challenge-reconciliation.service';

@Injectable()
export class StudyChallengeMemberQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reconciliation: StudyChallengeReconciliationService,
    private readonly studyDuration: StudyDurationAggregationService,
    private readonly eligibility: StudyChallengeEligibilityService,
  ) {}

  public async getStatus(userId: string) {
    const referenceAt = new Date();
    await this.reconciliation.reconcileForUser(userId, referenceAt);
    const { startsAt, endsAtExclusive } = nextStudyChallengeWindow(referenceAt);

    return await this.prisma.$transaction(async (tx) => {
      const [member, existing, currentChallenge, latestResult, overlapping] =
        await Promise.all([
          tx.user.findUnique({
            where: { id: userId },
            select: {
              role: true,
              isActive: true,
              memberStatus: true,
              startDate: true,
            },
          }),
          tx.studyChallenge.findUnique({
            where: { userId_startsAt: { userId, startsAt } },
            include: { weeks: { orderBy: { weekNumber: 'asc' } } },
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
          tx.studyChallenge.findFirst({
            where: {
              userId,
              confirmedAt: { not: null },
              startsAt: { lt: endsAtExclusive },
              endsAtExclusive: { gt: startsAt },
            },
            select: { id: true, status: true },
          }),
        ]);

      if (!member) {
        throw new NotFoundException('회원을 찾을 수 없습니다.');
      }

      const currentWeek =
        currentChallenge?.confirmedAt &&
        currentChallenge.weeks.find(
          (week) =>
            week.status === StudyChallengeWeekStatus.PENDING &&
            week.startsAt <= referenceAt &&
            referenceAt < week.endsAtExclusive,
        );
      const currentWeekProgress = currentWeek
        ? await this.studyDuration.aggregateUserInTransaction(
            tx,
            userId,
            {
              startsAt: currentWeek.startsAt,
              endsAtExclusive: currentWeek.endsAtExclusive,
            },
            referenceAt,
          )
        : null;

      let unavailableReason: string | null = null;
      if (member.role !== Role.MEMBER) {
        unavailableReason = '회원만 공부 도전에 참여할 수 있습니다.';
      } else if (!member.isActive) {
        unavailableReason = '활성화된 회원만 도전에 참여할 수 있습니다.';
      } else if (member.memberStatus !== MemberStatus.ACTIVE) {
        unavailableReason = '차단된 회원은 도전에 참여할 수 없습니다.';
      } else if (
        !member.startDate ||
        startOfSeoulDay(member.startDate) > startsAt
      ) {
        unavailableReason = '이용 시작일부터 도전에 참여할 수 있습니다.';
      } else if (existing && !existing.confirmedAt) {
        unavailableReason =
          '기존 공부 도전 확인 정보가 올바르지 않습니다. 관리자에게 문의해 주세요.';
      } else if (existing?.status === StudyChallengeStatus.CANCELLED) {
        unavailableReason =
          '취소된 도전의 기존 4주 기간이 끝난 후 다음 도전에 참여할 수 있습니다.';
      } else if (overlapping) {
        unavailableReason =
          overlapping.status === StudyChallengeStatus.SCHEDULED ||
          overlapping.status === StudyChallengeStatus.ACTIVE
            ? '이미 진행 예정이거나 진행 중인 도전이 있습니다.'
            : '이전 도전의 기존 4주 기간이 끝난 후 다음 도전에 참여할 수 있습니다.';
      }

      if (!unavailableReason) {
        const eligibleAccess = await this.eligibility.findEligibleAccess(
          tx,
          userId,
          startsAt,
          existing,
        );
        if (!eligibleAccess) {
          unavailableReason =
            '이번 도전에 사용할 수 있는 유료 이용권 참여 기회 또는 미사용 도전 보상 이용권이 없습니다.';
        }
      }

      return {
        joinContractVersion: 2,
        joinRules: studyChallengeRulesResponse(),
        acceptedRules:
          currentChallenge?.confirmedAt && currentChallenge.rulesVersion
            ? studyChallengeRulesResponse(currentChallenge)
            : null,
        nextChallenge: {
          startsAt,
          endsAtExclusive,
        },
        isParticipating: Boolean(currentChallenge?.confirmedAt),
        canJoin: unavailableReason === null,
        unavailableReason,
        currentChallenge: currentChallenge
          ? studyChallengeResponse(
              currentChallenge,
              currentWeek && currentWeekProgress
                ? {
                    weekId: currentWeek.id,
                    studySeconds: currentWeekProgress.studySeconds,
                  }
                : undefined,
            )
          : null,
        latestResult: latestResult
          ? studyChallengeResponse(latestResult)
          : null,
      };
    });
  }
}
