-- AlterTable
ALTER TABLE "StudyChallenge" ADD COLUMN     "eligibilityGrantId" TEXT,
ADD COLUMN     "eligibilityPaymentId" TEXT;

-- CreateIndex
CREATE INDEX "StudyChallenge_eligibilityPaymentId_idx" ON "StudyChallenge"("eligibilityPaymentId");

-- CreateIndex
CREATE INDEX "StudyChallenge_eligibilityGrantId_idx" ON "StudyChallenge"("eligibilityGrantId");

-- AddForeignKey
ALTER TABLE "StudyChallenge" ADD CONSTRAINT "StudyChallenge_eligibilityPaymentId_fkey" FOREIGN KEY ("eligibilityPaymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudyChallenge" ADD CONSTRAINT "StudyChallenge_eligibilityGrantId_fkey" FOREIGN KEY ("eligibilityGrantId") REFERENCES "MembershipGrant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
