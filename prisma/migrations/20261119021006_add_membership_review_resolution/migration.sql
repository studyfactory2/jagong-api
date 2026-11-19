-- AlterEnum
ALTER TYPE "MembershipGrantReflowSource" ADD VALUE 'ADMIN_REVIEW_RESOLUTION';

-- CreateTable
CREATE TABLE "MembershipReviewResolution" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "actorRole" "Role" NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requestId" UUID NOT NULL,
    "requestFingerprint" VARCHAR(64) NOT NULL,
    "previewReceiptHash" VARCHAR(64) NOT NULL,
    "paymentFingerprint" VARCHAR(64) NOT NULL,
    "planMonths" INTEGER NOT NULL,
    "grantMovementCount" INTEGER NOT NULL DEFAULT 0,
    "requestedStartAt" TIMESTAMP(3) NOT NULL,
    "beforeReviewRequiredAt" TIMESTAMP(3) NOT NULL,
    "beforeStartAt" TIMESTAMP(3),
    "beforeEndAtExclusive" TIMESTAMP(3),
    "afterStartAt" TIMESTAMP(3) NOT NULL,
    "afterEndAtExclusive" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MembershipReviewResolution_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MembershipReviewResolution_paymentId_key" ON "MembershipReviewResolution"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "MembershipReviewResolution_requestId_key" ON "MembershipReviewResolution"("requestId");

-- CreateIndex
CREATE INDEX "MembershipReviewResolution_userId_occurredAt_idx" ON "MembershipReviewResolution"("userId", "occurredAt");

-- CreateIndex
CREATE INDEX "MembershipReviewResolution_actorUserId_occurredAt_idx" ON "MembershipReviewResolution"("actorUserId", "occurredAt");

-- AddForeignKey
ALTER TABLE "MembershipReviewResolution" ADD CONSTRAINT "MembershipReviewResolution_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "MembershipReviewResolution" ADD CONSTRAINT "MembershipReviewResolution_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "MembershipReviewResolution" ADD CONSTRAINT "MembershipReviewResolution_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
