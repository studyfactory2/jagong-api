-- AlterTable
ALTER TABLE "FixedLeave" ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "cancelledBy" TEXT,
ADD COLUMN     "cancelledFromDate" DATE;
