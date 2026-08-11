import { AttendanceStatus } from '@prisma/client';

export class AttendanceDto {
  id: string;
  userId: string;
  date: Date;
  slot: number;
  status: AttendanceStatus;
  firstStudyAt?: Date | null;
  lateSeconds?: number | null;
  markedBy?: string | null;
  reasonType?: string | null;
  reason?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export class AttendanceListDto {
  list: AttendanceDto[];
  total: number;
}
