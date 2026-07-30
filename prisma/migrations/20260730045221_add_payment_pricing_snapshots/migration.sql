-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "discountAmount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "discountReason" TEXT,
ADD COLUMN     "refundMonthlyBase" INTEGER NOT NULL DEFAULT 370000;
