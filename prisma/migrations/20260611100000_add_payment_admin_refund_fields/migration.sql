-- Add admin/manual-transfer and refund metadata to existing payments.

ALTER TABLE "Payment" ADD COLUMN "depositorName" TEXT;
ALTER TABLE "Payment" ADD COLUMN "paidAt" TIMESTAMP(3);
ALTER TABLE "Payment" ADD COLUMN "adminMemo" TEXT;
ALTER TABLE "Payment" ADD COLUMN "confirmedById" TEXT;
ALTER TABLE "Payment" ADD COLUMN "refundAmount" INTEGER;
ALTER TABLE "Payment" ADD COLUMN "refundCharge" INTEGER;
ALTER TABLE "Payment" ADD COLUMN "refundUsedDays" INTEGER;
ALTER TABLE "Payment" ADD COLUMN "refundedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "Payment_pgTxId_key" ON "Payment"("pgTxId");
