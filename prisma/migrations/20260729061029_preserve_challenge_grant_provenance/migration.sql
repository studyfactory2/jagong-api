-- DropForeignKey
ALTER TABLE "MembershipGrant" DROP CONSTRAINT "MembershipGrant_sourceChallengeId_fkey";

-- AddForeignKey
ALTER TABLE "MembershipGrant" ADD CONSTRAINT "MembershipGrant_sourceChallengeId_fkey" FOREIGN KEY ("sourceChallengeId") REFERENCES "StudyChallenge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
