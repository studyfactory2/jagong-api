-- AlterTable
ALTER TABLE "CamSession" ADD COLUMN     "liveKitBindingAt" TIMESTAMP(3),
ADD COLUMN     "liveKitRoomSid" TEXT;

-- AlterTable
ALTER TABLE "StudySession" ADD COLUMN     "liveKitRoomSid" TEXT;

-- CreateIndex
CREATE INDEX "CamSession_liveKitRoomSid_idx" ON "CamSession"("liveKitRoomSid");

-- CreateIndex
CREATE INDEX "StudySession_liveKitRoomSid_idx" ON "StudySession"("liveKitRoomSid");
