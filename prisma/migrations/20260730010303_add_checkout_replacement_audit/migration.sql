/*
  Warnings:

  - A unique constraint covering the columns `[supersededById]` on the table `Payment` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterEnum
ALTER TYPE "PaymentStatus" ADD VALUE 'SUPERSEDED';

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "reviewRequiredAt" TIMESTAMP(3),
ADD COLUMN     "supersededAt" TIMESTAMP(3),
ADD COLUMN     "supersededById" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Payment_supersededById_key" ON "Payment"("supersededById");

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_supersededById_fkey" FOREIGN KEY ("supersededById") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
