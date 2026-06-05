import {
  IsNotEmpty,
  IsString,
  IsInt,
  IsEnum,
  IsOptional,
  IsDateString,
  Min,
} from 'class-validator';

export enum AttendanceStatus {
  PRESENT = 'PRESENT', // 출석
  ABSENT = 'ABSENT', // 결석
}

export class MarkAttendanceInput {
  @IsNotEmpty()
  @IsString()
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
  branchId?: string;

  @IsOptional()
  @IsString()
  userId?: string;
}
