-- CreateEnum
CREATE TYPE "BellMode" AS ENUM ('SOUND', 'VIBRATE', 'SILENT');

-- CreateTable
CREATE TABLE "UserPref" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "bellMode" "BellMode" NOT NULL DEFAULT 'SOUND',
    "volume" INTEGER NOT NULL DEFAULT 70,
    "darkMode" BOOLEAN NOT NULL DEFAULT false,
    "popup" BOOLEAN NOT NULL DEFAULT true,
    "perSlot" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserPref_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "UserPref_userId_key" ON "UserPref"("userId");

-- AddForeignKey
ALTER TABLE "UserPref" ADD CONSTRAINT "UserPref_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
