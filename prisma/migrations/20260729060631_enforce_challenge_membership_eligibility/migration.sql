/*
  Warnings:

  - A unique constraint covering the columns `[sourceChallengeId,type]` on the table `MembershipGrant` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterEnum
ALTER TYPE "MembershipGrantType" ADD VALUE 'CHALLENGE_EXTENSION';

-- AlterTable
ALTER TABLE "MembershipGrant" ADD COLUMN     "sourceChallengeId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "MembershipGrant_sourceChallengeId_type_key" ON "MembershipGrant"("sourceChallengeId", "type");

-- AddForeignKey
ALTER TABLE "MembershipGrant" ADD CONSTRAINT "MembershipGrant_sourceChallengeId_fkey" FOREIGN KEY ("sourceChallengeId") REFERENCES "StudyChallenge"("id") ON DELETE SET NULL ON UPDATE CASCADE;
