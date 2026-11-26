import { PaymentStatus, Prisma } from '@prisma/client';

type PaymentCounts = {
  status: PaymentStatus;
  conflict: boolean;
  payments: number;
  consultationOnly: number;
  lateSettlement: number;
  openReview: number;
  refundFacts: number;
  retryKeys: number;
  urlRefs: number;
  uploadRefs: number;
  unknownRefs: number;
  noRefs: number;
};

// Only explicit database links are evidence of ownership. In particular, a
// payer name, phone, receipt URL or bank-transfer memo must never match a member.
export async function readMemberDeletionFinance(
  tx: Prisma.TransactionClient,
  userId: string,
) {
  const rows = await tx.$queryRaw<PaymentCounts[]>`
    WITH candidate_payments AS (
      SELECT id FROM "Payment" WHERE "userId" = ${userId}
      UNION
      SELECT p.id FROM "Consultation" c
      JOIN "Payment" p ON p."consultationId" = c.id
      WHERE c."userId" = ${userId}
    ), linked AS (
      SELECT p.status,
             (p."userId" IS NOT NULL AND c."userId" IS NOT NULL
                AND p."userId" <> c."userId") AS conflict,
             p."userId" IS NULL AS via_consultation,
             (p.kind = 'MEMBERSHIP' AND p."consultationId" IS NOT NULL
                AND p.status IN ('CANCELLED', 'SUPERSEDED')) AS late_settlement,
             p."reviewRequiredAt" IS NOT NULL AS open_review,
             (p.status = 'REFUNDED' OR p."refundedAt" IS NOT NULL
                OR p."refundedById" IS NOT NULL OR p."refundAmount" IS NOT NULL
                OR p."refundCharge" IS NOT NULL OR p."refundUsedDays" IS NOT NULL
                OR p."refundExternalReference" IS NOT NULL OR p."refundEvidence" IS NOT NULL
                OR p."refundMemo" IS NOT NULL) AS refund_facts,
             p."manualRequestId" IS NOT NULL AS retry_key,
             CASE WHEN p."receiptUrl" IS NULL OR btrim(p."receiptUrl") = '' THEN 'NONE'
                  WHEN p."receiptUrl" ~ '^https?://[^/[:space:]?#]+([/?#][^[:space:]]*)?$' THEN 'URL'
                  WHEN p."receiptUrl" ~ '^receipts/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}[.](jpg|png|webp)$' THEN 'UPLOAD'
                  ELSE 'OTHER' END AS receipt
      FROM candidate_payments cp JOIN "Payment" p ON p.id = cp.id
      LEFT JOIN "Consultation" c ON c.id = p."consultationId"
    )
    SELECT status, conflict, count(*)::int AS payments,
           (count(*) FILTER (WHERE via_consultation))::int AS "consultationOnly",
           (count(*) FILTER (WHERE late_settlement))::int AS "lateSettlement",
           (count(*) FILTER (WHERE open_review))::int AS "openReview",
           (count(*) FILTER (WHERE refund_facts))::int AS "refundFacts",
           (count(*) FILTER (WHERE retry_key))::int AS "retryKeys",
           (count(*) FILTER (WHERE receipt = 'URL'))::int AS "urlRefs",
           (count(*) FILTER (WHERE receipt = 'UPLOAD'))::int AS "uploadRefs",
           (count(*) FILTER (WHERE receipt = 'OTHER'))::int AS "unknownRefs",
           (count(*) FILTER (WHERE receipt = 'NONE'))::int AS "noRefs"
    FROM linked GROUP BY status, conflict
  `;
  const byStatus: Record<PaymentStatus, number> = {
    PENDING: 0,
    PAID: 0,
    FAILED: 0,
    CANCELLED: 0,
    SUPERSEDED: 0,
    REFUNDED: 0,
  };
  const receipts = {
    externalUrlReferences: 0,
    jagongUploadKeyReferences: 0,
    unclassifiedReferences: 0,
    noReference: 0,
  };
  let totalPayments = 0;
  let viaConsultationOnly = 0;
  let ownershipConflicts = 0;
  let lateSettlementCandidates = 0;
  let unresolvedAdminReviews = 0;
  let refundEvidencePayments = 0;
  let manualRetryKeys = 0;
  for (const row of rows) {
    if (row.conflict) {
      ownershipConflicts += row.payments;
      continue;
    }
    totalPayments += row.payments;
    byStatus[row.status] += row.payments;
    viaConsultationOnly += row.consultationOnly;
    lateSettlementCandidates += row.lateSettlement;
    unresolvedAdminReviews += row.openReview;
    refundEvidencePayments += row.refundFacts;
    manualRetryKeys += row.retryKeys;
    receipts.externalUrlReferences += row.urlRefs;
    receipts.jagongUploadKeyReferences += row.uploadRefs;
    receipts.unclassifiedReferences += row.unknownRefs;
    receipts.noReference += row.noRefs;
  }
  const where = { userId };
  const [grants, periodAdjustments, reviewResolutions, grantReflows] =
    await Promise.all([
      tx.membershipGrant.count({ where }),
      tx.membershipPeriodAdjustment.count({ where }),
      tx.membershipReviewResolution.count({ where }),
      tx.membershipGrantReflow.count({ where }),
    ]);

  return {
    totalPayments,
    byStatus,
    viaConsultationOnly,
    ownershipConflicts,
    pendingPayments: byStatus.PENDING,
    lateSettlementCandidates,
    unresolvedAdminReviews,
    refundEvidencePayments,
    manualRetryKeys,
    receipts,
    membershipHistory: {
      grants,
      periodAdjustments,
      reviewResolutions,
      grantReflows,
    },
  };
}
