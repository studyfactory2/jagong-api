import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { MemberStatus, Role, StudySessionEndReason } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { fenceMemberActivity } from '../../../database/member-activity-fence';
import { runSerializableTransaction } from '../../../database/serializable-transaction';
import { StudyTimeService } from '../../study-time/study-time.service';
import { LiveKitReconciliationService } from './livekit-reconciliation.service';

@Injectable()
export class MemberAccessRevocationService {
  private readonly logger = new Logger(MemberAccessRevocationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly studyTime: StudyTimeService,
    private readonly liveKitReconciliation: LiveKitReconciliationService,
  ) {}

  public async revokeMemberAccess(userId: string): Promise<void> {
    try {
      await this.closeBlockedStudyAccess(userId);
    } catch (error) {
      this.logger.error(
        `Could not close study access for member ${userId}; reconciliation will retry: ${this.errorMessage(error)}`,
      );
    }

    await this.liveKitReconciliation.revokeMemberAccess(userId);
  }

  @Cron(CronExpression.EVERY_MINUTE)
  public async reconcileBlockedStudyAccess(): Promise<void> {
    const openSessions = await this.prisma.studySession.findMany({
      where: {
        OR: [{ endedAt: null }, { openUserKey: { not: null } }],
        user: {
          role: Role.MEMBER,
          memberStatus: MemberStatus.BLOCKED,
        },
      },
      select: { userId: true },
      distinct: ['userId'],
    });

    for (const session of openSessions) {
      try {
        await this.closeBlockedStudyAccess(session.userId);
      } catch (error) {
        this.logger.error(
          `Could not reconcile blocked study access for ${session.userId}: ${this.errorMessage(error)}`,
        );
      }
    }
  }

  private async closeBlockedStudyAccess(userId: string): Promise<void> {
    await runSerializableTransaction(
      this.prisma,
      async (tx) => {
        await fenceMemberActivity(tx, userId);
        const member = await tx.user.findUnique({
          where: { id: userId },
          select: { role: true, memberStatus: true },
        });
        if (
          !member ||
          member.role !== Role.MEMBER ||
          member.memberStatus !== MemberStatus.BLOCKED
        ) {
          return;
        }

        await this.studyTime.endCurrentForCameraInTransaction(
          tx,
          userId,
          StudySessionEndReason.ADMIN_CLOSED,
          new Date(),
        );
      },
      '회원 차단 처리 중 공부 세션 상태가 동시에 변경되었습니다.',
      ['P2002', 'P2034'],
    );
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    try {
      return JSON.stringify(error) ?? 'Unknown error';
    } catch {
      return 'Unknown error';
    }
  }
}
