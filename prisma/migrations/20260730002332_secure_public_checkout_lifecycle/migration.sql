-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "checkoutExpiresAt" TIMESTAMP(3),
ADD COLUMN     "checkoutIssuedAt" TIMESTAMP(3);
