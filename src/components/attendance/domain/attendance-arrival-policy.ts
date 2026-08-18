import { AttendanceStatus } from '@prisma/client';

export const ON_TIME_GRACE_SECONDS = 60;
export const LATE_ATTENDANCE_LIMIT_SECONDS = 16 * 60;

export function classifyVerifiedAttendanceArrival(
  lateSeconds: number,
): AttendanceStatus {
  if (lateSeconds < ON_TIME_GRACE_SECONDS) {
    return AttendanceStatus.PRESENT;
  }
  if (lateSeconds < LATE_ATTENDANCE_LIMIT_SECONDS) {
    return AttendanceStatus.LATE;
  }
  return AttendanceStatus.ABSENT;
}
