/*
  Warnings:

  - You are about to drop the column `notes` on the `Consultation` table. All the data in the column will be lost.

*/
-- CreateEnum
CREATE TYPE "ConsultationType" AS ENUM ('PHONE', 'VIDEO', 'QUESTION', 'IMMEDIATE');

-- AlterTable
ALTER TABLE "Consultation" DROP COLUMN "notes",
ADD COLUMN     "consultType" "ConsultationType" NOT NULL DEFAULT 'PHONE',
ADD COLUMN     "isFullTime" BOOLEAN,
ADD COLUMN     "knowsService" BOOLEAN,
ADD COLUMN     "prepDuration" TEXT,
ALTER COLUMN "scheduledAt" DROP NOT NULL;
