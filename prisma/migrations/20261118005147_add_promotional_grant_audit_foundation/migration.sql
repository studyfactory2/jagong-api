-- CreateEnum
CREATE TYPE "MembershipGrantPurpose" AS ENUM ('UNCLASSIFIED', 'PROMOTIONAL');

-- CreateEnum
CREATE TYPE "MembershipGrantReflowSource" AS ENUM ('MANUAL_PAYMENT', 'PAYMENT_CONFIRMATION');

-- AlterTable
ALTER TABLE "MembershipGrant" ADD COLUMN     "originalPeriodCapturedAt" TIMESTAMP(3),
ADD COLUMN     "originalPeriodEnd" TIMESTAMP(3),
ADD COLUMN     "originalPeriodStart" TIMESTAMP(3),
ADD COLUMN     "purpose" "MembershipGrantPurpose" NOT NULL DEFAULT 'UNCLASSIFIED';

-- CreateTable
CREATE TABLE "MembershipGrantReflow" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "triggerPaymentId" TEXT NOT NULL,
    "actorUserId" TEXT,
    "actorRole" "Role",
    "source" "MembershipGrantReflowSource" NOT NULL,
    "policyVersion" INTEGER NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requestId" UUID NOT NULL,
    "requestFingerprint" VARCHAR(64) NOT NULL,

    CONSTRAINT "MembershipGrantReflow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MembershipGrantReflowItem" (
    "id" TEXT NOT NULL,
    "reflowId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "beforeStartAt" TIMESTAMP(3) NOT NULL,
    "beforeEndAtExclusive" TIMESTAMP(3) NOT NULL,
    "afterStartAt" TIMESTAMP(3) NOT NULL,
    "afterEndAtExclusive" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MembershipGrantReflowItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MembershipGrantReflow_requestId_key" ON "MembershipGrantReflow"("requestId");

-- CreateIndex
CREATE INDEX "MembershipGrantReflow_userId_occurredAt_idx" ON "MembershipGrantReflow"("userId", "occurredAt");

-- CreateIndex
CREATE INDEX "MembershipGrantReflow_actorUserId_occurredAt_idx" ON "MembershipGrantReflow"("actorUserId", "occurredAt");

-- CreateIndex
CREATE INDEX "MembershipGrantReflow_triggerPaymentId_occurredAt_idx" ON "MembershipGrantReflow"("triggerPaymentId", "occurredAt");

-- CreateIndex
CREATE INDEX "MembershipGrantReflowItem_grantId_idx" ON "MembershipGrantReflowItem"("grantId");

-- CreateIndex
CREATE UNIQUE INDEX "MembershipGrantReflowItem_reflowId_grantId_key" ON "MembershipGrantReflowItem"("reflowId", "grantId");

-- AddForeignKey
ALTER TABLE "MembershipGrantReflow" ADD CONSTRAINT "MembershipGrantReflow_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "MembershipGrantReflow" ADD CONSTRAINT "MembershipGrantReflow_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "MembershipGrantReflow" ADD CONSTRAINT "MembershipGrantReflow_triggerPaymentId_fkey" FOREIGN KEY ("triggerPaymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "MembershipGrantReflowItem" ADD CONSTRAINT "MembershipGrantReflowItem_reflowId_fkey" FOREIGN KEY ("reflowId") REFERENCES "MembershipGrantReflow"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "MembershipGrantReflowItem" ADD CONSTRAINT "MembershipGrantReflowItem_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "MembershipGrant"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
