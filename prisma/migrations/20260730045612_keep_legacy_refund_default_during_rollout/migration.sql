-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "discountedById" TEXT,
ALTER COLUMN "refundMonthlyBase" SET DEFAULT 370000;
