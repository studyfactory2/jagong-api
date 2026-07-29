-- CreateEnum
CREATE TYPE "MembershipGrantType" AS ENUM ('TRIAL', 'CHALLENGE_REWARD');

-- AlterTable
ALTER TABLE "MembershipGrant" ADD COLUMN     "type" "MembershipGrantType" NOT NULL DEFAULT 'TRIAL';

-- CreateIndex
CREATE INDEX "MembershipGrant_userId_type_cancelledAt_periodStart_periodE_idx" ON "MembershipGrant"("userId", "type", "cancelledAt", "periodStart", "periodEnd");
