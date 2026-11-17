import type { MembershipTimelinePeriod } from './membership-timeline.response';

export type MembershipPeriodPreviewBlockerCode =
  | 'PAYMENT_NOT_MEMBERSHIP'
  | 'PAYMENT_NOT_PAID'
  | 'PAYMENT_NOT_LINKED'
  | 'INVALID_PERIOD'
  | 'PERIOD_ENDED'
  | 'HISTORY_PROTECTED'
  | 'CHALLENGE_PROTECTED'
  | 'PAYMENT_REVIEW_REQUIRED'
  | 'REFUND_REVIEW_REQUIRED'
  | 'EXISTING_OVERLAP'
  | 'PAID_PERIOD_CONFLICT'
  | 'FREE_CREDIT_CONFLICT'
  | 'CHALLENGE_BENEFIT_CONFLICT'
  | 'SERVICE_ALREADY_USED'
  | 'ACCESS_WINDOW_GAP'
  | 'DATE_RANGE_UNSUPPORTED';

export type MembershipPeriodPreviewBlocker = {
  code: MembershipPeriodPreviewBlockerCode;
  message: string;
  paymentId?: string;
  grantId?: string;
};

export type MembershipPeriodPreviewChange = {
  paymentId: string;
  kind: 'DIRECT' | 'REFLOW';
  before: MembershipTimelinePeriod;
  after: MembershipTimelinePeriod;
  beforeDays: number;
  afterDays: number;
};

export type MembershipPeriodPreviewResponse = {
  readOnly: true;
  applySupported: true;
  requiresRevalidation: true;
  generatedAt: string;
  previewToken: string | null;
  previewExpiresAt: string | null;
  timeZone: 'Asia/Seoul';
  userId: string | null;
  targetPaymentId: string;
  status: 'READY' | 'BLOCKED' | 'NO_CHANGE';
  requested: {
    startDate: string;
    endDateInclusive: string | null;
    preserveDuration: boolean;
    reason: string;
  };
  changes: MembershipPeriodPreviewChange[];
  blockers: MembershipPeriodPreviewBlocker[];
};
