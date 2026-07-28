/*
  Warnings:

  - A unique constraint covering the columns `[liveKitParticipantSid]` on the table `CamSession` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[liveKitCameraTrackSid]` on the table `CamSession` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[openSessionKey]` on the table `StudyInterval` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[liveKitCameraTrackSid]` on the table `StudySession` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[openUserKey]` on the table `StudySession` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "CamSession" ADD COLUMN     "liveKitCameraTrackSid" TEXT,
ADD COLUMN     "liveKitParticipantSid" TEXT;

-- AlterTable
ALTER TABLE "StudyInterval" ADD COLUMN     "openSessionKey" TEXT;

-- AlterTable
ALTER TABLE "StudySession" ADD COLUMN     "liveKitCameraTrackSid" TEXT,
ADD COLUMN     "liveKitParticipantSid" TEXT,
ADD COLUMN     "openUserKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "CamSession_liveKitParticipantSid_key" ON "CamSession"("liveKitParticipantSid");

-- CreateIndex
CREATE UNIQUE INDEX "CamSession_liveKitCameraTrackSid_key" ON "CamSession"("liveKitCameraTrackSid");

-- CreateIndex
CREATE UNIQUE INDEX "StudyInterval_openSessionKey_key" ON "StudyInterval"("openSessionKey");

-- CreateIndex
CREATE UNIQUE INDEX "StudySession_liveKitCameraTrackSid_key" ON "StudySession"("liveKitCameraTrackSid");

-- CreateIndex
CREATE UNIQUE INDEX "StudySession_openUserKey_key" ON "StudySession"("openUserKey");

-- CreateIndex
CREATE INDEX "StudySession_liveKitParticipantSid_idx" ON "StudySession"("liveKitParticipantSid");
