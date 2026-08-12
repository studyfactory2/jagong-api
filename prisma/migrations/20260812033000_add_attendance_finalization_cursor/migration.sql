-- CreateTable
CREATE TABLE "AttendanceFinalizationCursor" (
    "key" TEXT NOT NULL,
    "enabledFrom" TIMESTAMP(3) NOT NULL,
    "completedThrough" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AttendanceFinalizationCursor_pkey" PRIMARY KEY ("key")
);
