-- CreateEnum
CREATE TYPE "AttendanceStatus" AS ENUM ('PRESENT', 'LATE', 'ABSENT', 'EXCUSED');

-- AlterTable
ALTER TABLE "Attendance"
ALTER COLUMN "status" TYPE "AttendanceStatus" USING "status"::"AttendanceStatus";
