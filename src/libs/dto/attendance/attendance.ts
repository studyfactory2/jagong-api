export class AttendanceDto {
  id: string;
  userId: string;
  date: Date;
  slot: number;
  status: string;
  markedBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export class AttendanceListDto {
  list: AttendanceDto[];
  total: number;
}
