import { createHmac } from 'node:crypto';
import {
  issueMembershipPeriodPreviewReceipt,
  verifyMembershipPeriodPreviewReceipt,
  type MembershipPeriodPreviewReceiptContext,
} from './membership-period-preview-receipt';

export const MEMBERSHIP_REVIEW_PREVIEW_TOKEN =
  /^mrp1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function reviewSecret(secret: string): string {
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new TypeError(
      'Membership review signing configuration is unavailable',
    );
  }
  // Reuse the strict receipt format/expiry checks, but isolate review resolution
  // from ordinary period edits and authentication tokens with a separate key.
  return createHmac('sha256', secret)
    .update('jagong.membership.review-resolution-preview.v1')
    .digest('hex');
}

export function issueMembershipReviewPreviewReceipt(
  context: MembershipPeriodPreviewReceiptContext,
  secret: string,
  now: Date,
): { previewToken: string; previewExpiresAt: string } {
  const receipt = issueMembershipPeriodPreviewReceipt(
    context,
    reviewSecret(secret),
    now,
  );
  return {
    ...receipt,
    previewToken: receipt.previewToken.replace(/^mpp1\./, 'mrp1.'),
  };
}

export function verifyMembershipReviewPreviewReceipt(
  token: unknown,
  context: MembershipPeriodPreviewReceiptContext,
  secret: string,
  now: Date,
): boolean {
  const key = reviewSecret(secret);
  return (
    typeof token === 'string' &&
    token.length <= 4096 &&
    MEMBERSHIP_REVIEW_PREVIEW_TOKEN.test(token) &&
    verifyMembershipPeriodPreviewReceipt(
      token.replace(/^mrp1\./, 'mpp1.'),
      context,
      key,
      now,
    )
  );
}
