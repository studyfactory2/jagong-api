-- AlterEnum
ALTER TYPE "SpecialLeaveType" ADD VALUE 'GENERIC';

-- AlterTable
ALTER TABLE "SpecialLeave" ADD COLUMN     "applicationOperationId" TEXT;

-- CreateTable
CREATE TABLE "LeaveApplicationOperation" (
    "id" TEXT NOT NULL,
    "requestId" UUID NOT NULL,
    "userId" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "actorRole" "Role" NOT NULL,
    "requestFingerprint" VARCHAR(64) NOT NULL,
    "requested" JSONB NOT NULL,
    "result" JSONB NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeaveApplicationOperation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LeaveApplicationOperation_requestId_key" ON "LeaveApplicationOperation"("requestId");

-- CreateIndex
CREATE INDEX "LeaveApplicationOperation_userId_occurredAt_idx" ON "LeaveApplicationOperation"("userId", "occurredAt");

-- CreateIndex
CREATE INDEX "LeaveApplicationOperation_actorUserId_occurredAt_idx" ON "LeaveApplicationOperation"("actorUserId", "occurredAt");

-- CreateIndex
CREATE INDEX "SpecialLeave_applicationOperationId_idx" ON "SpecialLeave"("applicationOperationId");

-- AddForeignKey
ALTER TABLE "SpecialLeave" ADD CONSTRAINT "SpecialLeave_applicationOperationId_fkey" FOREIGN KEY ("applicationOperationId") REFERENCES "LeaveApplicationOperation"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "LeaveApplicationOperation" ADD CONSTRAINT "LeaveApplicationOperation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "LeaveApplicationOperation" ADD CONSTRAINT "LeaveApplicationOperation_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
