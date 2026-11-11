-- CreateEnum
CREATE TYPE "MembershipPeriodAdjustmentKind" AS ENUM ('DIRECT', 'REFLOW');

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "originalPeriodCapturedAt" TIMESTAMP(3),
ADD COLUMN     "originalPeriodEnd" TIMESTAMP(3),
ADD COLUMN     "originalPeriodStart" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "MembershipPeriodAdjustment" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "targetPaymentId" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "actorRole" "Role" NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requestId" UUID NOT NULL,
    "requestFingerprint" VARCHAR(64) NOT NULL,

    CONSTRAINT "MembershipPeriodAdjustment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MembershipPeriodAdjustmentItem" (
    "id" TEXT NOT NULL,
    "adjustmentId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "kind" "MembershipPeriodAdjustmentKind" NOT NULL,
    "beforeStartAt" TIMESTAMP(3) NOT NULL,
    "beforeEndAtExclusive" TIMESTAMP(3) NOT NULL,
    "afterStartAt" TIMESTAMP(3) NOT NULL,
    "afterEndAtExclusive" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MembershipPeriodAdjustmentItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MembershipPeriodAdjustment_requestId_key" ON "MembershipPeriodAdjustment"("requestId");

-- CreateIndex
CREATE INDEX "MembershipPeriodAdjustment_userId_occurredAt_idx" ON "MembershipPeriodAdjustment"("userId", "occurredAt");

-- CreateIndex
CREATE INDEX "MembershipPeriodAdjustment_actorUserId_occurredAt_idx" ON "MembershipPeriodAdjustment"("actorUserId", "occurredAt");

-- CreateIndex
CREATE INDEX "MembershipPeriodAdjustment_targetPaymentId_occurredAt_idx" ON "MembershipPeriodAdjustment"("targetPaymentId", "occurredAt");

-- CreateIndex
CREATE INDEX "MembershipPeriodAdjustmentItem_paymentId_idx" ON "MembershipPeriodAdjustmentItem"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "MembershipPeriodAdjustmentItem_adjustmentId_paymentId_key" ON "MembershipPeriodAdjustmentItem"("adjustmentId", "paymentId");

-- AddForeignKey
ALTER TABLE "MembershipPeriodAdjustment" ADD CONSTRAINT "MembershipPeriodAdjustment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "MembershipPeriodAdjustment" ADD CONSTRAINT "MembershipPeriodAdjustment_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "MembershipPeriodAdjustment" ADD CONSTRAINT "MembershipPeriodAdjustment_targetPaymentId_fkey" FOREIGN KEY ("targetPaymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "MembershipPeriodAdjustmentItem" ADD CONSTRAINT "MembershipPeriodAdjustmentItem_adjustmentId_fkey" FOREIGN KEY ("adjustmentId") REFERENCES "MembershipPeriodAdjustment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "MembershipPeriodAdjustmentItem" ADD CONSTRAINT "MembershipPeriodAdjustmentItem_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
