/*
  Warnings:

  - You are about to drop the column `beverageNotes` on the `User` table. All the data in the column will be lost.
  - You are about to drop the column `beverages` on the `User` table. All the data in the column will be lost.
  - You are about to drop the column `nameplateText` on the `User` table. All the data in the column will be lost.
  - You are about to drop the column `seatNumber` on the `User` table. All the data in the column will be lost.
  - You are about to drop the column `studyType` on the `User` table. All the data in the column will be lost.
  - You are about to drop the `AttendanceNote` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `StaffSchedule` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `WorkPlan` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "AttendanceNote" DROP CONSTRAINT "AttendanceNote_createdBy_fkey";

-- DropForeignKey
ALTER TABLE "StaffSchedule" DROP CONSTRAINT "StaffSchedule_branchId_fkey";

-- DropForeignKey
ALTER TABLE "StaffSchedule" DROP CONSTRAINT "StaffSchedule_staffId_fkey";

-- DropForeignKey
ALTER TABLE "WorkPlan" DROP CONSTRAINT "WorkPlan_userId_fkey";

-- AlterTable
ALTER TABLE "User" DROP COLUMN "beverageNotes",
DROP COLUMN "beverages",
DROP COLUMN "nameplateText",
DROP COLUMN "seatNumber",
DROP COLUMN "studyType",
ADD COLUMN     "phone" TEXT;

-- DropTable
DROP TABLE "AttendanceNote";

-- DropTable
DROP TABLE "StaffSchedule";

-- DropTable
DROP TABLE "WorkPlan";

-- DropEnum
DROP TYPE "StudyType";

-- DropEnum
DROP TYPE "TimeSlot";
