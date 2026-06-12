-- CreateTable
CREATE TABLE "CamWarning" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "adminId" TEXT NOT NULL,
    "type" TEXT,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CamWarning_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CamWarning_userId_createdAt_idx" ON "CamWarning"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "CamWarning_adminId_createdAt_idx" ON "CamWarning"("adminId", "createdAt");

-- AddForeignKey
ALTER TABLE "CamWarning" ADD CONSTRAINT "CamWarning_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CamWarning" ADD CONSTRAINT "CamWarning_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
