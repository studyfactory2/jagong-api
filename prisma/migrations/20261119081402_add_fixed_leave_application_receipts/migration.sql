-- CreateTable
CREATE TABLE "FixedLeaveApplicationOperation" (
    "id" TEXT NOT NULL,
    "requestId" UUID NOT NULL,
    "fixedLeaveId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "actorRole" "Role" NOT NULL,
    "requestFingerprint" VARCHAR(64) NOT NULL,
    "requested" JSONB NOT NULL,
    "result" JSONB NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FixedLeaveApplicationOperation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FixedLeaveApplicationOperation_requestId_key" ON "FixedLeaveApplicationOperation"("requestId");

-- CreateIndex
CREATE UNIQUE INDEX "FixedLeaveApplicationOperation_fixedLeaveId_key" ON "FixedLeaveApplicationOperation"("fixedLeaveId");

-- CreateIndex
CREATE INDEX "FixedLeaveApplicationOperation_userId_occurredAt_idx" ON "FixedLeaveApplicationOperation"("userId", "occurredAt");

-- CreateIndex
CREATE INDEX "FixedLeaveApplicationOperation_actorUserId_occurredAt_idx" ON "FixedLeaveApplicationOperation"("actorUserId", "occurredAt");

-- AddForeignKey
ALTER TABLE "FixedLeaveApplicationOperation" ADD CONSTRAINT "FixedLeaveApplicationOperation_fixedLeaveId_fkey" FOREIGN KEY ("fixedLeaveId") REFERENCES "FixedLeave"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "FixedLeaveApplicationOperation" ADD CONSTRAINT "FixedLeaveApplicationOperation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "FixedLeaveApplicationOperation" ADD CONSTRAINT "FixedLeaveApplicationOperation_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
