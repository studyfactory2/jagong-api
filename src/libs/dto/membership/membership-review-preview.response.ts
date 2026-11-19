import type { MemberStatus, PaymentKind, PaymentStatus } from '@prisma/client';
import type { MembershipReviewTargetBlocker } from '../../../components/membership/domain/membership-review-target';
import type { MembershipPaidFirstPreviewResponse } from './membership-paid-first-preview.response';

export type MembershipReviewPreviewResponse = {
  status: 'PROPOSED' | 'BLOCKED';
  readOnly: true;
  applySupported: true;
  requiresRevalidation: true;
  previewToken: string | null;
  previewExpiresAt: string | null;
  timeZone: 'Asia/Seoul';
  generatedAt: string;
  targetPaymentId: string;
  userId: string | null;
  requested: { startDate: string; reason: string };
  payment: {
    kind: PaymentKind;
    status: PaymentStatus;
    planMonths: number | null;
    amount: number;
    paidAt: string | null;
    reviewRequiredAt: string | null;
  };
  // Saved access cache for comparison only; it is never used to plan dates.
  currentAccess: {
    startDate: string | null;
    membershipEnd: string | null;
    isActive: boolean;
    memberStatus: MemberStatus;
  } | null;
  proposal: MembershipPaidFirstPreviewResponse | null;
  blockers: Array<
    | MembershipReviewTargetBlocker
    | MembershipPaidFirstPreviewResponse['blockers'][number]
  >;
  warnings: Array<{ code: 'PAYMENT_DATE_UNKNOWN'; message: string }>;
};
