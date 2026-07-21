-- AlterTable
ALTER TABLE "FixedLeave" ADD COLUMN     "endDate" DATE,
ADD COLUMN     "startDate" DATE;

-- AlterTable
ALTER TABLE "LeaveRequest" ALTER COLUMN "status" SET DEFAULT 'APPROVED';

-- CreateTable
CREATE TABLE "FixedLeaveException" (
    "id" TEXT NOT NULL,
    "fixedLeaveId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FixedLeaveException_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FixedLeaveException_date_idx" ON "FixedLeaveException"("date");

-- CreateIndex
CREATE UNIQUE INDEX "FixedLeaveException_fixedLeaveId_date_key" ON "FixedLeaveException"("fixedLeaveId", "date");

-- CreateIndex
CREATE INDEX "FixedLeave_userId_isActive_idx" ON "FixedLeave"("userId", "isActive");

-- CreateIndex
CREATE INDEX "FixedLeave_branchId_isActive_idx" ON "FixedLeave"("branchId", "isActive");

-- AddForeignKey
ALTER TABLE "FixedLeaveException" ADD CONSTRAINT "FixedLeaveException_fixedLeaveId_fkey" FOREIGN KEY ("fixedLeaveId") REFERENCES "FixedLeave"("id") ON DELETE CASCADE ON UPDATE CASCADE;
