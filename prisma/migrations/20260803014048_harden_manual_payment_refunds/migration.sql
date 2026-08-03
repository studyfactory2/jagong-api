/*
  Warnings:

  - A unique constraint covering the columns `[manualRequestId]` on the table `Payment` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "manualRequestId" TEXT,
ADD COLUMN     "refundEvidence" TEXT,
ADD COLUMN     "refundExternalReference" TEXT,
ADD COLUMN     "refundMemo" TEXT,
ADD COLUMN     "refundedById" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Payment_manualRequestId_key" ON "Payment"("manualRequestId");

-- CreateIndex
CREATE INDEX "Payment_refundedById_idx" ON "Payment"("refundedById");

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_refundedById_fkey" FOREIGN KEY ("refundedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
