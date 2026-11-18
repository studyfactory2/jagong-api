import type {
  MemberStatus,
  MembershipGrantPurpose,
  MembershipGrantType,
  PaymentStatus,
  StudyChallengeStatus,
} from '@prisma/client';

export type MembershipTimelinePeriod = {
  startAt: string;
  endAtExclusive: string;
  startDate: string;
  endDateInclusive: string;
};

export type MembershipTimelineChallenge = {
  id: string;
  status: StudyChallengeStatus;
  startsAt: string;
  endsAtExclusive: string;
  confirmedAt: string | null;
};

type MembershipTimelineEntryBase = {
  sourceId: string;
  createdAt: string;
  recordedPeriod: { startAt: string | null; endAtExclusive: string | null };
  effectivePeriod: MembershipTimelinePeriod | null;
  originalPeriod: MembershipTimelinePeriod | null;
  originalPeriodStatus: 'CAPTURED' | 'NOT_CAPTURED';
  originalPeriodCapturedAt: string | null;
  periodStatus: 'VALID' | 'MISSING' | 'INVALID';
  temporalStatus: 'CURRENT' | 'SCHEDULED' | 'ENDED' | 'UNKNOWN';
  // Financial/grant validity, independent of time and account eligibility.
  isEntitlement: boolean;
  coversReferenceTime: boolean;
  protection: 'CHALLENGE_BENEFIT' | 'CHALLENGE_LINKED_PAYMENT' | null;
};

export type MembershipTimelinePayment = MembershipTimelineEntryBase & {
  sourceType: 'PAYMENT';
  payment: {
    status: PaymentStatus;
    paidAt: string | null;
    amount: number;
    planMonths: number | null;
    method: string | null;
    discountAmount: number;
    refundMonthlyBase: number;
    refundedAt: string | null;
    refundAmount: number | null;
    refundCharge: number | null;
    refundUsedDays: number | null;
    confirmedById: string | null;
    consultationId: string | null;
    reviewRequiredAt: string | null;
  };
  eligibilityChallenges: MembershipTimelineChallenge[];
};

export type MembershipTimelineGrant = MembershipTimelineEntryBase & {
  sourceType: 'GRANT';
  grant: {
    type: MembershipGrantType;
    // Provenance only: not evidence of unused time or permission to move dates.
    purpose: MembershipGrantPurpose;
    days: number;
    cancelledAt: string | null;
    grantedById: string | null;
    adminMemo: string | null;
    sourceChallengeId: string | null;
  };
  sourceChallenge: MembershipTimelineChallenge | null;
  eligibilityChallenge: MembershipTimelineChallenge | null;
};

export type MembershipTimelineEntry =
  | MembershipTimelinePayment
  | MembershipTimelineGrant;

export type MembershipTimelineResponse = {
  userId: string;
  generatedAt: string;
  timeZone: 'Asia/Seoul';
  readOnly: true;
  member: { isActive: boolean; memberStatus: MemberStatus };
  // Stored cache only. This endpoint never rebuilds or authorizes access.
  accessCache: { startAt: string | null; endAtExclusive: string | null };
  entries: MembershipTimelineEntry[];
};
