import {
  IsNotEmpty,
  IsString,
  IsOptional,
  IsEnum,
  IsDateString,
} from 'class-validator';
import { LeaveType, LeaveStatus } from '@prisma/client';

// 월차 = FULL, 오전반차 = MORNING, 오후반차 = AFTERNOON
export class CreateLeaveInput {
  @IsNotEmpty()
  @IsDateString()
  date: string;

  @IsEnum(LeaveType)
  leaveType: LeaveType;

  @IsOptional()
  @IsString()
  reason?: string;
}

export class GetLeavesInput {
  @IsOptional()
  @IsEnum(LeaveStatus)
  status?: LeaveStatus;

  @IsOptional()
  @IsString()
  branchId?: string;

  @IsOptional()
  @IsDateString()
  date?: string;
}
