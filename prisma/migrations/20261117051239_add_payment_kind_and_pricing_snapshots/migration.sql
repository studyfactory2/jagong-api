-- CreateEnum
CREATE TYPE "PaymentKind" AS ENUM ('MEMBERSHIP', 'AMOUNT_ONLY');

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "baseAmount" INTEGER,
ADD COLUMN     "extraAmount" INTEGER,
ADD COLUMN     "kind" "PaymentKind" NOT NULL DEFAULT 'MEMBERSHIP',
ALTER COLUMN "planMonths" DROP NOT NULL;
