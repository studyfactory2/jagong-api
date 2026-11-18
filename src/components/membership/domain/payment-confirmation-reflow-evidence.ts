import type { Payment } from '@prisma/client';
import { hashMembershipPeriodPreviewValue } from './membership-period-preview-receipt';

type PaymentConfirmationReflowFingerprintInput = Pick<
  Payment,
  | 'id'
  | 'userId'
  | 'planMonths'
  | 'pgTxId'
  | 'originalPeriodStart'
  | 'originalPeriodEnd'
  | 'originalPeriodCapturedAt'
>;

/** Bind system reflows to immutable settlement evidence, never effective dates. */
export function paymentConfirmationReflowFingerprint(
  payment: PaymentConfirmationReflowFingerprintInput,
): string {
  return hashMembershipPeriodPreviewValue({
    policyVersion: 1,
    source: 'PAYMENT_CONFIRMATION',
    paymentId: payment.id,
    userId: payment.userId,
    planMonths: payment.planMonths,
    pgTxId: payment.pgTxId,
    originalPeriodStart: payment.originalPeriodStart,
    originalPeriodEnd: payment.originalPeriodEnd,
    originalPeriodCapturedAt: payment.originalPeriodCapturedAt,
  });
}
