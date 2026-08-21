-- CreateEnum
CREATE TYPE "StudyChallengeLifecycleEventType" AS ENUM ('ENROLLMENT_CONFIRMED', 'TERMINATED');

-- CreateEnum
CREATE TYPE "StudyChallengeLifecycleSource" AS ENUM ('MEMBER_SELF', 'ADMIN_ASSISTED', 'ADMIN_ACTION', 'PAYMENT_REFUND');

-- CreateEnum
CREATE TYPE "StudyChallengeConsentMethod" AS ENUM ('IN_APP', 'PHONE', 'IN_PERSON', 'WRITTEN');

-- CreateEnum
CREATE TYPE "StudyChallengeTerminationKind" AS ENUM ('CANCELLED', 'WITHDRAWN');

-- CreateTable
CREATE TABLE "StudyChallengeLifecycleEvent" (
    "id" TEXT NOT NULL,
    "challengeId" TEXT NOT NULL,
    "eventType" "StudyChallengeLifecycleEventType" NOT NULL,
    "source" "StudyChallengeLifecycleSource" NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "actorRole" "Role" NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "requestId" UUID NOT NULL,
    "consentedAt" TIMESTAMP(3),
    "consentMethod" "StudyChallengeConsentMethod",
    "consentRulesVersion" VARCHAR(40),
    "consentStartsAt" TIMESTAMP(3),
    "consentEndsAtExclusive" TIMESTAMP(3),
    "consentEvidence" VARCHAR(500),
    "terminationKind" "StudyChallengeTerminationKind",
    "reasonCode" VARCHAR(40),
    "reasonNote" VARCHAR(500),
    "relatedPaymentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StudyChallengeLifecycleEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "StudyChallengeLifecycleEvent_payload_check" CHECK (
        (
            "eventType" = 'ENROLLMENT_CONFIRMED'
            AND "source" IN ('MEMBER_SELF', 'ADMIN_ASSISTED')
            AND "consentedAt" IS NOT NULL
            AND "consentMethod" IS NOT NULL
            AND "consentRulesVersion" IS NOT NULL
            AND btrim("consentRulesVersion") <> ''
            AND "consentStartsAt" IS NOT NULL
            AND "consentEndsAtExclusive" IS NOT NULL
            AND "consentStartsAt" < "consentEndsAtExclusive"
            AND "consentedAt" <= "occurredAt"
            AND "terminationKind" IS NULL
            AND "reasonCode" IS NULL
            AND "reasonNote" IS NULL
            AND "relatedPaymentId" IS NULL
        )
        OR
        (
            "eventType" = 'TERMINATED'
            AND "source" IN ('MEMBER_SELF', 'ADMIN_ACTION', 'PAYMENT_REFUND')
            AND "consentedAt" IS NULL
            AND "consentMethod" IS NULL
            AND "consentRulesVersion" IS NULL
            AND "consentStartsAt" IS NULL
            AND "consentEndsAtExclusive" IS NULL
            AND "consentEvidence" IS NULL
            AND "terminationKind" IS NOT NULL
            AND "reasonCode" IS NOT NULL
            AND btrim("reasonCode") <> ''
        )
    ),
    CONSTRAINT "StudyChallengeLifecycleEvent_actor_check" CHECK (
        ("source" = 'MEMBER_SELF' AND "actorRole" = 'MEMBER')
        OR
        ("source" IN ('ADMIN_ASSISTED', 'ADMIN_ACTION', 'PAYMENT_REFUND') AND "actorRole" = 'ADMIN')
    ),
    CONSTRAINT "StudyChallengeLifecycleEvent_consent_check" CHECK (
        "eventType" <> 'ENROLLMENT_CONFIRMED'
        OR
        (
            ("source" = 'MEMBER_SELF' AND "consentMethod" = 'IN_APP' AND "consentEvidence" IS NULL)
            OR
            (
                "source" = 'ADMIN_ASSISTED'
                AND "consentMethod" <> 'IN_APP'
                AND "consentEvidence" IS NOT NULL
                AND btrim("consentEvidence") <> ''
            )
        )
    ),
    CONSTRAINT "StudyChallengeLifecycleEvent_payment_refund_check" CHECK (
        (
            "source" = 'PAYMENT_REFUND'
            AND "relatedPaymentId" IS NOT NULL
            AND "reasonCode" = 'PAYMENT_REFUND'
        )
        OR
        ("source" <> 'PAYMENT_REFUND' AND "relatedPaymentId" IS NULL)
    ),
    CONSTRAINT "StudyChallengeLifecycleEvent_optional_text_check" CHECK (
        ("consentEvidence" IS NULL OR btrim("consentEvidence") <> '')
        AND ("reasonNote" IS NULL OR btrim("reasonNote") <> '')
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "StudyChallengeLifecycleEvent_challengeId_eventType_key"
ON "StudyChallengeLifecycleEvent"("challengeId", "eventType");

-- CreateIndex
CREATE INDEX "StudyChallengeLifecycleEvent_challengeId_occurredAt_idx"
ON "StudyChallengeLifecycleEvent"("challengeId", "occurredAt");

-- CreateIndex
CREATE INDEX "StudyChallengeLifecycleEvent_eventType_occurredAt_idx"
ON "StudyChallengeLifecycleEvent"("eventType", "occurredAt");

-- CreateIndex
CREATE INDEX "StudyChallengeLifecycleEvent_actorUserId_occurredAt_idx"
ON "StudyChallengeLifecycleEvent"("actorUserId", "occurredAt");

-- CreateIndex
CREATE INDEX "StudyChallengeLifecycleEvent_requestId_idx"
ON "StudyChallengeLifecycleEvent"("requestId");

-- CreateIndex
CREATE INDEX "StudyChallengeLifecycleEvent_relatedPaymentId_idx"
ON "StudyChallengeLifecycleEvent"("relatedPaymentId");

-- AddForeignKey
ALTER TABLE "StudyChallengeLifecycleEvent"
ADD CONSTRAINT "StudyChallengeLifecycleEvent_challengeId_fkey"
FOREIGN KEY ("challengeId") REFERENCES "StudyChallenge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudyChallengeLifecycleEvent"
ADD CONSTRAINT "StudyChallengeLifecycleEvent_actorUserId_fkey"
FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudyChallengeLifecycleEvent"
ADD CONSTRAINT "StudyChallengeLifecycleEvent_relatedPaymentId_fkey"
FOREIGN KEY ("relatedPaymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Keep lifecycle evidence append-only. Any correction must be a new audited migration/action.
CREATE FUNCTION "prevent_study_challenge_lifecycle_event_mutation"()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'StudyChallengeLifecycleEvent is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "StudyChallengeLifecycleEvent_append_only"
BEFORE UPDATE OR DELETE ON "StudyChallengeLifecycleEvent"
FOR EACH ROW EXECUTE FUNCTION "prevent_study_challenge_lifecycle_event_mutation"();
