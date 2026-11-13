import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  MembershipGrantType,
  Role,
  StudyChallengeLifecycleEventType,
  StudyChallengeLifecycleSource,
  StudyChallengeStatus,
  StudyChallengeTerminationKind,
  StudyChallengeWeekStatus,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { CamSessionService } from '../../cam-session/cam-session.service';
import { rebuildMembershipWindow } from '../../membership/domain/membership-window';
import { EventsGateway } from '../../realtime/events.gateway';
import { assertStudyChallengeWritable } from '../domain/study-challenge-retirement';

const REASON_CODE_MAX_LENGTH = 40;
const REASON_NOTE_MAX_LENGTH = 500;

export type StudyChallengeTerminationCommand = {
  challengeId: string;
  actorUserId: string;
  source: 'MEMBER_SELF' | 'ADMIN_ACTION';
  reasonCode: string;
  reasonNote?: string | null;
};

export type StudyChallengeTerminationResult = {
  challengeId: string;
  userId: string;
  status: 'CANCELLED' | 'WITHDRAWN';
  terminationKind: 'CANCELLED' | 'WITHDRAWN';
  finalizedAt: Date;
  requestId: string;
};

type TerminationEffect = StudyChallengeTerminationResult & {
  membershipChanged: boolean;
};

@Injectable()
export class StudyChallengeTerminationService {
  private readonly logger = new Logger(StudyChallengeTerminationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventsGateway: EventsGateway,
    private readonly camSessions: CamSessionService,
  ) {}

  public async terminate(
    command: StudyChallengeTerminationCommand,
  ): Promise<StudyChallengeTerminationResult> {
    // Termination would revoke an extension and rewrite history, not just hide UI.
    assertStudyChallengeWritable();
    const challengeId = command.challengeId.trim();
    const actorUserId = command.actorUserId.trim();
    if (!challengeId) {
      throw new NotFoundException('공부 도전을 찾을 수 없습니다.');
    }
    if (!actorUserId) {
      throw new NotFoundException('처리자를 찾을 수 없습니다.');
    }
    const reasonCode = this.requiredText(
      command.reasonCode,
      REASON_CODE_MAX_LENGTH,
      '종료 사유 코드를 확인해 주세요.',
    );
    const reasonNote = this.optionalText(
      command.reasonNote,
      REASON_NOTE_MAX_LENGTH,
      '종료 사유 메모는 500자 이하여야 합니다.',
    );
    this.assertSupportedSource(command.source);

    const finalizedAt = new Date();
    const requestId = randomUUID();
    const effect: TerminationEffect = await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        const [challenge, actor] = await Promise.all([
          tx.studyChallenge.findFirst({
            where: { id: challengeId, confirmedAt: { not: null } },
            include: { weeks: { orderBy: { weekNumber: 'asc' } } },
          }),
          tx.user.findUnique({
            where: { id: actorUserId },
            select: { role: true },
          }),
        ]);
        if (!challenge) {
          throw new NotFoundException('공부 도전을 찾을 수 없습니다.');
        }
        if (!actor) {
          throw new NotFoundException('처리자를 찾을 수 없습니다.');
        }
        this.assertActor(
          command.source,
          actorUserId,
          actor.role,
          challenge.userId,
        );
        if (this.isTerminal(challenge.status)) {
          throw new ConflictException('이미 종료된 공부 도전입니다.');
        }
        if (
          challenge.status !== StudyChallengeStatus.SCHEDULED &&
          challenge.status !== StudyChallengeStatus.ACTIVE
        ) {
          throw new ConflictException('종료할 수 없는 공부 도전 상태입니다.');
        }
        if (finalizedAt >= challenge.endsAtExclusive) {
          throw new ConflictException(
            '도전 기간이 종료되어 결과 정산 후 확인할 수 있습니다.',
          );
        }

        const terminationKind =
          finalizedAt < challenge.startsAt
            ? StudyChallengeTerminationKind.CANCELLED
            : StudyChallengeTerminationKind.WITHDRAWN;
        const status =
          terminationKind === StudyChallengeTerminationKind.CANCELLED
            ? StudyChallengeStatus.CANCELLED
            : StudyChallengeStatus.WITHDRAWN;
        const pendingWeekCount = challenge.weeks.filter(
          (week) => week.status === StudyChallengeWeekStatus.PENDING,
        ).length;
        const skippedWeeks = await tx.studyChallengeWeek.updateMany({
          where: {
            challengeId: challenge.id,
            status: StudyChallengeWeekStatus.PENDING,
          },
          data: {
            studySeconds: 0,
            status: StudyChallengeWeekStatus.SKIPPED,
            finalizedAt,
          },
        });
        if (skippedWeeks.count !== pendingWeekCount) {
          throw new ConflictException(
            '공부 도전 주차가 동시에 변경되었습니다. 다시 시도해 주세요.',
          );
        }

        const terminated = await tx.studyChallenge.updateMany({
          where: {
            id: challenge.id,
            status: challenge.status,
            finalizedAt: null,
          },
          data: { status, finalizedAt },
        });
        if (terminated.count !== 1) {
          throw new ConflictException(
            '공부 도전 상태가 동시에 변경되었습니다. 다시 시도해 주세요.',
          );
        }

        const cancelledExtension = await tx.membershipGrant.updateMany({
          where: {
            userId: challenge.userId,
            sourceChallengeId: challenge.id,
            type: MembershipGrantType.CHALLENGE_EXTENSION,
            cancelledAt: null,
          },
          data: { cancelledAt: finalizedAt },
        });
        if (cancelledExtension.count > 1) {
          throw new ConflictException(
            '공부 도전 이용기간 연장 정보가 올바르지 않습니다.',
          );
        }

        if (cancelledExtension.count === 1) {
          const membershipWindow = await rebuildMembershipWindow(
            tx,
            challenge.userId,
            finalizedAt,
          );
          await tx.user.update({
            where: { id: challenge.userId },
            data: membershipWindow,
          });
        }

        await tx.studyChallengeLifecycleEvent.create({
          data: {
            challengeId: challenge.id,
            eventType: StudyChallengeLifecycleEventType.TERMINATED,
            source: command.source,
            actorUserId,
            actorRole: actor.role,
            occurredAt: finalizedAt,
            requestId,
            terminationKind,
            reasonCode,
            reasonNote,
          },
        });

        return {
          challengeId: challenge.id,
          userId: challenge.userId,
          status,
          terminationKind,
          finalizedAt,
          requestId,
          membershipChanged: cancelledExtension.count === 1,
        };
      },
      '공부 도전 종료 중 상태가 변경되었습니다. 다시 시도해 주세요.',
      ['P2002', 'P2034'],
    );

    if (effect.membershipChanged) {
      await this.refreshMembershipAccess(effect.userId);
    }

    const { membershipChanged: _membershipChanged, ...result } = effect;
    return result;
  }

  private assertSupportedSource(source: StudyChallengeLifecycleSource): void {
    if (
      source !== StudyChallengeLifecycleSource.MEMBER_SELF &&
      source !== StudyChallengeLifecycleSource.ADMIN_ACTION
    ) {
      throw new BadRequestException(
        '공부 도전 종료 처리 경로가 올바르지 않습니다.',
      );
    }
  }

  private assertActor(
    source: StudyChallengeLifecycleSource,
    actorUserId: string,
    actorRole: Role,
    challengeUserId: string,
  ): void {
    if (source === StudyChallengeLifecycleSource.MEMBER_SELF) {
      if (actorRole !== Role.MEMBER || actorUserId !== challengeUserId) {
        throw new ForbiddenException('본인의 공부 도전만 종료할 수 있습니다.');
      }
      return;
    }
    if (actorRole !== Role.ADMIN) {
      throw new ForbiddenException(
        '관리자만 공부 도전을 대신 종료할 수 있습니다.',
      );
    }
  }

  private isTerminal(status: StudyChallengeStatus): boolean {
    return (
      status === StudyChallengeStatus.PASSED ||
      status === StudyChallengeStatus.FAILED ||
      status === StudyChallengeStatus.CANCELLED ||
      status === StudyChallengeStatus.WITHDRAWN
    );
  }

  private requiredText(
    value: string,
    maxLength: number,
    message: string,
  ): string {
    const normalized = value?.trim();
    if (!normalized || normalized.length > maxLength) {
      throw new BadRequestException(message);
    }
    return normalized;
  }

  private optionalText(
    value: string | null | undefined,
    maxLength: number,
    message: string,
  ): string | null {
    const normalized = value?.trim();
    if (!normalized) return null;
    if (normalized.length > maxLength) {
      throw new BadRequestException(message);
    }
    return normalized;
  }

  private async refreshMembershipAccess(userId: string): Promise<void> {
    const results = await Promise.allSettled([
      this.eventsGateway.refreshUserSockets(userId),
      this.camSessions.revokeMemberAccess(userId),
    ]);
    for (const result of results) {
      if (result.status === 'fulfilled') continue;
      const trace =
        result.reason instanceof Error ? result.reason.stack : undefined;
      this.logger.error(
        `공부 도전 종료 후 회원 접근 상태 갱신에 실패했습니다. userId=${userId}`,
        trace,
      );
    }
  }
}
