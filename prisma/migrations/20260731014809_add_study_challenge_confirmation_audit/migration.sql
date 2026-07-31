-- AlterTable
ALTER TABLE "StudyChallenge" ADD COLUMN     "confirmedAt" TIMESTAMP(3),
ALTER COLUMN "rulesVersion" DROP NOT NULL,
ALTER COLUMN "rulesVersion" DROP DEFAULT;
