export type StudyRoomEntryAccessReason =
  | 'OPEN_WINDOW'
  | 'ADMIN_GRANTED'
  | 'ALREADY_IN_ROOM'
  | 'ABSENT_ENTRY_ALLOWED'
  | 'STUDY_WINDOW_LOCKED'
  | 'TIMETABLE_UNAVAILABLE';

export class StudyRoomEntryAccessDto {
  canEnter: boolean;
  reason: StudyRoomEntryAccessReason;
  slot: number | null;
  windowStartedAt: Date | null;
  windowEndsAt: Date | null;
  grantId: string | null;
}

export class StudyRoomEntryGrantDto {
  id: string;
  userId: string;
  branchId: string;
  slot: number;
  windowStartedAt: Date;
  expiresAt: Date;
  grantedById: string;
  createdAt: Date;
}
