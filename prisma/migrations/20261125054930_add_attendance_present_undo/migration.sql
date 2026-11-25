-- CreateTable
CREATE TABLE "AttendancePresentUndo" (
    "id" TEXT NOT NULL,
    "attendanceId" TEXT NOT NULL,
    "previousStatus" "AttendanceStatus",
    "previousMarkedBy" TEXT,
    "previousReasonType" TEXT,
    "previousReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttendancePresentUndo_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AttendancePresentUndo_attendanceId_key" ON "AttendancePresentUndo"("attendanceId");

-- AddForeignKey
ALTER TABLE "AttendancePresentUndo" ADD CONSTRAINT "AttendancePresentUndo_attendanceId_fkey" FOREIGN KEY ("attendanceId") REFERENCES "Attendance"("id") ON DELETE CASCADE ON UPDATE CASCADE;
