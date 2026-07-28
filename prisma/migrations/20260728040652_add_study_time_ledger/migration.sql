-- CreateEnum
CREATE TYPE "StudyIntervalState" AS ENUM ('STUDY', 'BREAK');

-- CreateEnum
CREATE TYPE "StudyTransitionSource" AS ENUM ('ROOM', 'SCHEDULE', 'MEMBER', 'ADMIN', 'SYSTEM');

-- CreateEnum
CREATE TYPE "StudySessionEndReason" AS ENUM ('USER_LEFT', 'DISCONNECTED', 'ROOM_FINISHED', 'ADMIN_CLOSED');

-- CreateTable
CREATE TABLE "StudySession" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "branchId" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "endReason" "StudySessionEndReason",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StudySession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StudyInterval" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "state" "StudyIntervalState" NOT NULL,
    "source" "StudyTransitionSource" NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StudyInterval_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StudySession_userId_startedAt_idx" ON "StudySession"("userId", "startedAt");

-- CreateIndex
CREATE INDEX "StudySession_branchId_startedAt_idx" ON "StudySession"("branchId", "startedAt");

-- CreateIndex
CREATE INDEX "StudySession_endedAt_idx" ON "StudySession"("endedAt");

-- CreateIndex
CREATE INDEX "StudyInterval_sessionId_startedAt_idx" ON "StudyInterval"("sessionId", "startedAt");

-- CreateIndex
CREATE INDEX "StudyInterval_userId_startedAt_endedAt_idx" ON "StudyInterval"("userId", "startedAt", "endedAt");

-- CreateIndex
CREATE INDEX "StudyInterval_state_startedAt_idx" ON "StudyInterval"("state", "startedAt");

-- AddForeignKey
ALTER TABLE "StudySession" ADD CONSTRAINT "StudySession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudySession" ADD CONSTRAINT "StudySession_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudyInterval" ADD CONSTRAINT "StudyInterval_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "StudySession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudyInterval" ADD CONSTRAINT "StudyInterval_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
