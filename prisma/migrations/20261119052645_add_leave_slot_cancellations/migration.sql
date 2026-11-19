-- CreateEnum
CREATE TYPE "LeaveCancellationKind" AS ENUM ('SLOT', 'DATES');

-- CreateTable
CREATE TABLE "LeaveCancellationOperation" (
    "id" TEXT NOT NULL,
    "requestId" UUID NOT NULL,
    "userId" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "actorRole" "Role" NOT NULL,
    "kind" "LeaveCancellationKind" NOT NULL,
    "requestFingerprint" VARCHAR(64) NOT NULL,
    "requested" JSONB NOT NULL,
    "result" JSONB NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeaveCancellationOperation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeaveRequestSlotCancellation" (
    "id" TEXT NOT NULL,
    "leaveRequestId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "slot" INTEGER NOT NULL,
    "operationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeaveRequestSlotCancellation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FixedLeaveSlotCancellation" (
    "id" TEXT NOT NULL,
    "fixedLeaveId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "slot" INTEGER NOT NULL,
    "operationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FixedLeaveSlotCancellation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SpecialLeaveSlotCancellation" (
    "id" TEXT NOT NULL,
    "specialLeaveId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "slot" INTEGER NOT NULL,
    "operationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SpecialLeaveSlotCancellation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LeaveCancellationOperation_requestId_key" ON "LeaveCancellationOperation"("requestId");

-- CreateIndex
CREATE INDEX "LeaveCancellationOperation_userId_occurredAt_idx" ON "LeaveCancellationOperation"("userId", "occurredAt");

-- CreateIndex
CREATE INDEX "LeaveCancellationOperation_actorUserId_occurredAt_idx" ON "LeaveCancellationOperation"("actorUserId", "occurredAt");

-- CreateIndex
CREATE INDEX "LeaveRequestSlotCancellation_operationId_idx" ON "LeaveRequestSlotCancellation"("operationId");

-- CreateIndex
CREATE UNIQUE INDEX "LeaveRequestSlotCancellation_leaveRequestId_date_slot_key" ON "LeaveRequestSlotCancellation"("leaveRequestId", "date", "slot");

-- CreateIndex
CREATE INDEX "FixedLeaveSlotCancellation_operationId_idx" ON "FixedLeaveSlotCancellation"("operationId");

-- CreateIndex
CREATE UNIQUE INDEX "FixedLeaveSlotCancellation_fixedLeaveId_date_slot_key" ON "FixedLeaveSlotCancellation"("fixedLeaveId", "date", "slot");

-- CreateIndex
CREATE INDEX "SpecialLeaveSlotCancellation_operationId_idx" ON "SpecialLeaveSlotCancellation"("operationId");

-- CreateIndex
CREATE UNIQUE INDEX "SpecialLeaveSlotCancellation_specialLeaveId_date_slot_key" ON "SpecialLeaveSlotCancellation"("specialLeaveId", "date", "slot");

-- AddForeignKey
ALTER TABLE "LeaveCancellationOperation" ADD CONSTRAINT "LeaveCancellationOperation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "LeaveCancellationOperation" ADD CONSTRAINT "LeaveCancellationOperation_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "LeaveRequestSlotCancellation" ADD CONSTRAINT "LeaveRequestSlotCancellation_leaveRequestId_fkey" FOREIGN KEY ("leaveRequestId") REFERENCES "LeaveRequest"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "LeaveRequestSlotCancellation" ADD CONSTRAINT "LeaveRequestSlotCancellation_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "LeaveCancellationOperation"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "FixedLeaveSlotCancellation" ADD CONSTRAINT "FixedLeaveSlotCancellation_fixedLeaveId_fkey" FOREIGN KEY ("fixedLeaveId") REFERENCES "FixedLeave"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "FixedLeaveSlotCancellation" ADD CONSTRAINT "FixedLeaveSlotCancellation_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "LeaveCancellationOperation"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "SpecialLeaveSlotCancellation" ADD CONSTRAINT "SpecialLeaveSlotCancellation_specialLeaveId_fkey" FOREIGN KEY ("specialLeaveId") REFERENCES "SpecialLeave"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "SpecialLeaveSlotCancellation" ADD CONSTRAINT "SpecialLeaveSlotCancellation_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "LeaveCancellationOperation"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
