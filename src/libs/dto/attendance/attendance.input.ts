import {
  IsNotEmpty,
  IsString,
  IsInt,
  IsEnum,
  IsOptional,
  IsDateString,
  Min,
  IsUUID,
} from 'class-validator';

export enum AttendanceStatus {
  PRESENT = 'PRESENT', // 출석
  LATE = 'LATE', // 지각
  ABSENT = 'ABSENT', // 결석
  EXCUSED = 'EXCUSED', // 인정
}

export class MarkAttendanceInput {
  @IsNotEmpty()
  @IsString()
  @IsUUID()
  userId: string;

  @IsNotEmpty()
  @IsDateString()
  date: string; // 'YYYY-MM-DD'

  @IsInt()
  @Min(0)
  slot: number;

  @IsEnum(AttendanceStatus)
  status: AttendanceStatus;
}

export class GetAttendanceInput {
  @IsOptional()
  @IsDateString()
  date?: string;

  @IsOptional()
  @IsString()
  @IsUUID()
  branchId?: string;

  @IsOptional()
  @IsString()
  @IsUUID()
  userId?: string;
}
