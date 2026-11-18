import type {
  PaidFirstBlockerCode,
  PaidFirstProposal,
} from '../../../components/membership/domain/membership-paid-first';

export type PaidFirstUsageSource =
  | 'STUDY_SESSION'
  | 'STUDY_INTERVAL'
  | 'CAM_SESSION'
  | 'ATTENDANCE';

export type MembershipPaidFirstPreviewResponse = Omit<
  PaidFirstProposal,
  'blockers'
> & {
  userId: string;
  generatedAt: string;
  timeZone: 'Asia/Seoul';
  requested: { planMonths: number; startDate: string };
  // CLEAR is evidence at this snapshot only, never permission to apply.
  usageCheck: {
    status: 'NOT_CHECKED' | 'NOT_REQUIRED' | 'CLEAR' | 'FOUND';
    checkedAt: string | null;
    sources: PaidFirstUsageSource[];
  };
  blockers: {
    code:
      | PaidFirstBlockerCode
      | 'SERVICE_ALREADY_USED'
      | 'CONSULTATION_PAYMENT_REVIEW_REQUIRED';
    message: string;
    paymentId?: string;
    grantId?: string;
  }[];
};
