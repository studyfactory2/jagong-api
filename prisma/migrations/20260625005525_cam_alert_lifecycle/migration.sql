-- CreateEnum
CREATE TYPE "CamAlertStatus" AS ENUM ('OPEN', 'RETURNED', 'ACKNOWLEDGED');

-- AlterTable
ALTER TABLE "CamAlert" ADD COLUMN     "acknowledgedAt" TIMESTAMP(3),
ADD COLUMN     "acknowledgedById" TEXT,
ADD COLUMN     "returnedAt" TIMESTAMP(3),
ADD COLUMN     "slot" INTEGER,
ADD COLUMN     "status" "CamAlertStatus" NOT NULL DEFAULT 'OPEN';

-- CreateIndex
CREATE INDEX "CamAlert_status_detectedAt_idx" ON "CamAlert"("status", "detectedAt");

-- CreateIndex
CREATE INDEX "CamAlert_camSessionId_status_idx" ON "CamAlert"("camSessionId", "status");

-- CreateIndex
CREATE INDEX "CamAlert_alertType_idx" ON "CamAlert"("alertType");
