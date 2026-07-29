-- CreateEnum
CREATE TYPE "StudyChallengeStatus" AS ENUM ('SCHEDULED', 'ACTIVE', 'PASSED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "StudyChallengeWeekStatus" AS ENUM ('PENDING', 'PASSED', 'FAILED');

-- CreateTable
CREATE TABLE "StudyChallenge" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAtExclusive" TIMESTAMP(3) NOT NULL,
    "requiredWeeks" INTEGER NOT NULL DEFAULT 4,
    "weeklyTargetSeconds" INTEGER NOT NULL DEFAULT 216000,
    "status" "StudyChallengeStatus" NOT NULL DEFAULT 'SCHEDULED',
    "finalizedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StudyChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StudyChallengeWeek" (
    "id" TEXT NOT NULL,
    "challengeId" TEXT NOT NULL,
    "weekNumber" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAtExclusive" TIMESTAMP(3) NOT NULL,
    "studySeconds" INTEGER NOT NULL DEFAULT 0,
    "status" "StudyChallengeWeekStatus" NOT NULL DEFAULT 'PENDING',
    "finalizedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StudyChallengeWeek_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StudyChallenge_userId_status_idx" ON "StudyChallenge"("userId", "status");

-- CreateIndex
CREATE INDEX "StudyChallenge_status_startsAt_idx" ON "StudyChallenge"("status", "startsAt");

-- CreateIndex
CREATE INDEX "StudyChallenge_status_endsAtExclusive_idx" ON "StudyChallenge"("status", "endsAtExclusive");

-- CreateIndex
CREATE UNIQUE INDEX "StudyChallenge_userId_startsAt_key" ON "StudyChallenge"("userId", "startsAt");

-- CreateIndex
CREATE INDEX "StudyChallengeWeek_status_endsAtExclusive_idx" ON "StudyChallengeWeek"("status", "endsAtExclusive");

-- CreateIndex
CREATE UNIQUE INDEX "StudyChallengeWeek_challengeId_weekNumber_key" ON "StudyChallengeWeek"("challengeId", "weekNumber");

-- CreateIndex
CREATE UNIQUE INDEX "StudyChallengeWeek_challengeId_startsAt_key" ON "StudyChallengeWeek"("challengeId", "startsAt");

-- AddForeignKey
ALTER TABLE "StudyChallenge" ADD CONSTRAINT "StudyChallenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudyChallengeWeek" ADD CONSTRAINT "StudyChallengeWeek_challengeId_fkey" FOREIGN KEY ("challengeId") REFERENCES "StudyChallenge"("id") ON DELETE CASCADE ON UPDATE CASCADE;
