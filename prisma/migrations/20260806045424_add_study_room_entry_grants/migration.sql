-- CreateTable
CREATE TABLE "StudyRoomEntryGrant" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "slot" INTEGER NOT NULL,
    "windowStartedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "grantedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StudyRoomEntryGrant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StudyRoomEntryGrant_branchId_expiresAt_idx" ON "StudyRoomEntryGrant"("branchId", "expiresAt");

-- CreateIndex
CREATE INDEX "StudyRoomEntryGrant_grantedById_idx" ON "StudyRoomEntryGrant"("grantedById");

-- CreateIndex
CREATE UNIQUE INDEX "StudyRoomEntryGrant_userId_slot_windowStartedAt_key" ON "StudyRoomEntryGrant"("userId", "slot", "windowStartedAt");

-- AddForeignKey
ALTER TABLE "StudyRoomEntryGrant" ADD CONSTRAINT "StudyRoomEntryGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudyRoomEntryGrant" ADD CONSTRAINT "StudyRoomEntryGrant_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudyRoomEntryGrant" ADD CONSTRAINT "StudyRoomEntryGrant_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
