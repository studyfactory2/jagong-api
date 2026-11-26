import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import type { JwtPayload } from '../../../libs/dto/user/user';
import { readMemberDeletionFinance } from './member-deletion-finance';

const limits = [
  'PROVIDER_PRESENCE_AND_OUTSTANDING_TOKENS_NOT_CHECKED',
  'RETENTION_PERIODS_AND_EXTERNAL_HOLDS_NOT_VERIFIED',
  'UNLINKED_RECORDS_EXTERNAL_FILES_AND_BACKUPS_NOT_INSPECTED',
] as const;

async function readCamera(tx: Prisma.TransactionClient, userId: string) {
  const binding = {
    OR: [
      { liveKitRoomSid: { not: null } },
      { liveKitParticipantSid: { not: null } },
      { liveKitCameraTrackSid: { not: null } },
    ],
  };
  const [
    openSessions,
    sessionsWithBindingEvidence,
    openWithTrack,
    openStudySessions,
    openStudyIntervals,
  ] = await Promise.all([
    tx.camSession.count({ where: { userId, leftAt: null } }),
    // A closed row can still carry a binding. A timestamp alone is not one.
    tx.camSession.count({ where: { userId, ...binding } }),
    tx.camSession.count({
      where: { userId, leftAt: null, liveKitCameraTrackSid: { not: null } },
    }),
    tx.studySession.count({
      where: {
        userId,
        OR: [{ endedAt: null }, { openUserKey: { not: null } }],
      },
    }),
    tx.studyInterval.count({
      where: {
        userId,
        OR: [{ endedAt: null }, { openSessionKey: { not: null } }],
      },
    }),
  ]);
  return {
    source: 'DATABASE_ONLY' as const,
    providerVerified: false as const,
    state: openSessions
      ? ('OPEN_SESSION_RECORDED' as const)
      : sessionsWithBindingEvidence
        ? ('BINDING_RECORDED' as const)
        : ('NO_SESSION_EVIDENCE' as const),
    openSessions,
    sessionsWithBindingEvidence,
    openWithTrack,
    openStudySessions,
    openStudyIntervals,
  };
}

@Injectable()
export class MemberDeletionPreviewService {
  constructor(private readonly prisma: PrismaService) {}

  public preview(actor: JwtPayload, userId: string) {
    if (actor?.role !== Role.ADMIN || !actor.userId) {
      throw new ForbiddenException(
        '관리자만 회원 삭제 영향을 조회할 수 있습니다.',
      );
    }

    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        const row = await tx.user.findFirst({
          where: { id: userId, role: Role.MEMBER },
          select: {
            id: true,
            name: true,
            branchId: true,
            isActive: true,
            memberStatus: true,
            userPref: { select: { userId: true } },
            chatRoom: { select: { userId: true } },
            _count: {
              select: {
                studySessions: true,
                studyIntervals: true,
                studyChallenges: true,
                camSessions: true,
                camWarnings: true,
                attendance: true,
                leaveRequests: true,
                fixedLeaves: true,
                specialLeaves: true,
                fixedLeaveApplications: true,
                leaveApplications: true,
                leaveCancellations: true,
                consultations: true,
                chatMessages: true,
                entryGrants: true,
                monthlyGoals: true,
                weeklyPlans: true,
              },
            },
          },
        });
        if (!row) throw new NotFoundException('회원을 찾을 수 없습니다.');
        const generatedAt = new Date();
        const { _count: counts, userPref, chatRoom, ...member } = row;
        const [
          camera,
          finance,
          challengeWeeks,
          roomMessages,
          chatAttachments,
          linkedPolicyConsents,
          consentOwnershipConflicts,
          notifications,
          camAlerts,
          challengeEvents,
        ] = await Promise.all([
          readCamera(tx, userId),
          readMemberDeletionFinance(tx, userId),
          tx.studyChallengeWeek.count({ where: { challenge: { userId } } }),
          tx.chatRoomMessage.count({ where: { room: { userId } } }),
          tx.chatAttachment.count({ where: { message: { room: { userId } } } }),
          tx.policyConsent.count({
            where: { OR: [{ userId }, { consultation: { userId } }] },
          }),
          tx.policyConsent.count({
            where: {
              OR: [
                { userId, consultation: { userId: { not: userId } } },
                { userId: { not: userId }, consultation: { userId } },
              ],
            },
          }),
          tx.notification.count({ where: { userId } }),
          tx.camAlert.count({ where: { camSession: { userId } } }),
          tx.studyChallengeLifecycleEvent.count({
            where: { challenge: { userId } },
          }),
        ]);

        const policyReview = {
          attendance: counts.attendance,
          leaveRequests: counts.leaveRequests,
          fixedLeaves: counts.fixedLeaves,
          specialLeaves: counts.specialLeaves,
          leaveOperationReceipts:
            counts.fixedLeaveApplications +
            counts.leaveApplications +
            counts.leaveCancellations,
          monthlyGoals: counts.monthlyGoals,
          weeklyPlans: counts.weeklyPlans,
          challengeRecords: counts.studyChallenges,
          challengeEvents,
          camSessions: counts.camSessions,
          camWarnings: counts.camWarnings,
          camAlerts,
          entryGrants: counts.entryGrants,
          legacyChatMessages: counts.chatMessages,
          chatRooms: chatRoom ? 1 : 0,
          roomMessages,
          chatAttachments,
          consultations: counts.consultations,
          policyConsents: linkedPolicyConsents - consentOwnershipConflicts,
          consentOwnershipConflicts,
          notifications,
        };
        const blockers: string[] = [];
        if (camera.openSessions || camera.sessionsWithBindingEvidence)
          blockers.push('CAMERA_ACTIVITY_TO_RECONCILE');
        if (camera.openStudySessions || camera.openStudyIntervals)
          blockers.push('OPEN_STUDY_ACTIVITY');
        if (finance.ownershipConflicts)
          blockers.push('PAYMENT_OWNERSHIP_CONFLICT');
        if (consentOwnershipConflicts)
          blockers.push('CONSENT_OWNERSHIP_CONFLICT');
        if (finance.receipts.unclassifiedReferences)
          blockers.push('RECEIPT_REFERENCE_REVIEW');
        if (finance.pendingPayments || finance.lateSettlementCandidates)
          blockers.push('PAYMENT_SETTLEMENT_REVIEW');
        if (finance.unresolvedAdminReviews)
          blockers.push('PAYMENT_ADMIN_REVIEW');
        if (
          finance.totalPayments ||
          Object.values(finance.membershipHistory).some((n) => n > 0)
        ) {
          blockers.push('FINANCIAL_EVIDENCE_REQUIRES_RETENTION_REVIEW');
        }
        if (Object.values(policyReview).some((n) => n > 0))
          blockers.push('RELATED_RECORDS_REQUIRE_POLICY_REVIEW');
        return {
          mode: 'PREVIEW_ONLY' as const,
          executable: false as const,
          generatedAt,
          member,
          proposedErasure: {
            accountProfiles: 1,
            preferences: userPref ? 1 : 0,
            studySessions: counts.studySessions,
            studyIntervals: counts.studyIntervals,
            challengeWeeks,
          },
          finance: {
            disposition: 'SEPARATE_RETENTION_REVIEW' as const,
            // Reference counts only. No archive exists or is created by this preview.
            receiptObjectsVerified: false as const,
            ...finance,
          },
          policyReview,
          camera,
          blockers,
          limitations: limits,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: 15000,
      },
    );
  }
}
