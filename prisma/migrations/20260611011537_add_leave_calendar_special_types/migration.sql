/*
  Warnings:

  - Added the required column `type` to the `SpecialLeave` table without a default value. This is not possible if the table is not empty.

*/
-- CreateEnum
CREATE TYPE "SpecialLeaveType" AS ENUM ('OUTING', 'MOCK_EXAM', 'STUDY');

-- AlterEnum
ALTER TYPE "LeaveStatus" ADD VALUE 'CANCELLED';

-- AlterTable
ALTER TABLE "SpecialLeave" ADD COLUMN     "isActive" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "type" "SpecialLeaveType" NOT NULL;
