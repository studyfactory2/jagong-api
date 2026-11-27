import type { Prisma } from '@prisma/client';

export async function readMemberReadinessChecks(
  tx: Prisma.TransactionClient,
  memberId: string,
): Promise<string[]> {
  // Actor references are evidence to preserve, not records owned by the actor.
  const [actor, intervalConflict, [extra]] = await Promise.all([
    tx.user.findFirst({
      where: {
        id: memberId,
        OR: [
          { refundsProcessed: { some: {} } },
          { performedMembershipPeriodAdjustments: { some: {} } },
          { performedMembershipReviewResolutions: { some: {} } },
          { performedMembershipGrantReflows: { some: {} } },
          { grantedMemberships: { some: {} } },
          { performedLeaveCancellations: { some: {} } },
          { performedLeaveApplications: { some: {} } },
          { performedFixedLeaveApplications: { some: {} } },
          { grantedEntries: { some: {} } },
          { sentWarnings: { some: {} } },
          { chatReplies: { some: {} } },
          {
            chatRoomMessages: { some: { room: { userId: { not: memberId } } } },
          },
          { challengeLifecycleEvents: { some: {} } },
          { accessClosuresPerformed: { some: {} } },
        ],
      },
      select: { id: true },
    }),
    // Each FK is mandatory, but the DB does not enforce that the owners match.
    tx.studyInterval.findFirst({
      where: {
        OR: [
          { userId: memberId, session: { userId: { not: memberId } } },
          { userId: { not: memberId }, session: { userId: memberId } },
        ],
      },
      select: { id: true },
    }),
    // These persisted identifiers do not have Prisma relations back to User/StudySession.
    tx.$queryRaw<{ actor: boolean; study: boolean }[]>`
      SELECT (
        EXISTS (SELECT 1 FROM "Payment" WHERE "confirmedById" = ${memberId} OR "discountedById" = ${memberId})
        OR EXISTS (SELECT 1 FROM "MemberDeletionReceipt" WHERE "deletedById" = ${memberId})
        OR EXISTS (SELECT 1 FROM "Consultation" WHERE "reviewedById" = ${memberId})
        OR EXISTS (SELECT 1 FROM "CamAlert" WHERE "acknowledgedById" = ${memberId})
        OR EXISTS (SELECT 1 FROM "Attendance" WHERE "markedBy" = ${memberId})
        OR EXISTS (SELECT 1 FROM "AttendancePresentUndo" WHERE "previousMarkedBy" = ${memberId})
        OR EXISTS (SELECT 1 FROM "Notice" WHERE "authorId" = ${memberId})
        OR EXISTS (SELECT 1 FROM "FixedLeave" WHERE "cancelledBy" = ${memberId})
        OR EXISTS (SELECT 1 FROM "FixedLeaveException" WHERE "createdBy" = ${memberId})
        OR EXISTS (SELECT 1 FROM "SpecialLeave" WHERE "createdBy" = ${memberId})
      ) AS actor, (
        EXISTS (SELECT 1 FROM "StudySession" WHERE "openUserKey" = ${memberId} AND "userId" <> ${memberId})
        OR EXISTS (
          SELECT 1 FROM "StudySession" s JOIN "StudyInterval" i ON i."openSessionKey" = s.id
          WHERE s."userId" = ${memberId} AND i."sessionId" <> s.id
        )
      ) AS study
    `,
  ]);
  const blockers: string[] = [];
  if (actor || extra.actor)
    blockers.push('ACTOR_LINKED_RECORDS_REQUIRE_REVIEW');
  if (intervalConflict || extra.study)
    blockers.push('STUDY_OWNERSHIP_CONFLICT');
  return blockers;
}
