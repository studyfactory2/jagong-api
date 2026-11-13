import type { MembershipPeriodPreviewChange } from './membership-period-preview.response';

export type MembershipPeriodApplyResponse = {
  status: 'APPLIED';
  replayed: boolean;
  adjustmentId: string;
  requestId: string;
  userId: string;
  targetPaymentId: string;
  actorUserId: string;
  actorRole: 'ADMIN';
  occurredAt: string;
  reason: string;
  timeZone: 'Asia/Seoul';
  changes: MembershipPeriodPreviewChange[];
};
