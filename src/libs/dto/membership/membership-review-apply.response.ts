import type { MembershipTimelinePeriod } from './membership-timeline.response';

export type MembershipReviewApplyResponse = {
  status: 'APPLIED';
  replayed: boolean;
  resolutionId: string;
  requestId: string;
  targetPaymentId: string;
  userId: string;
  actorUserId: string;
  actorRole: 'ADMIN';
  reason: string;
  occurredAt: string;
  timeZone: 'Asia/Seoul';
  requestedStartDate: string;
  previousReviewRequiredAt: string;
  before: null;
  after: MembershipTimelinePeriod;
  grantMovements: Array<{
    grantId: string;
    before: MembershipTimelinePeriod;
    after: MembershipTimelinePeriod;
  }>;
};
