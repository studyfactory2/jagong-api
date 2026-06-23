import {
  IsNotEmpty,
  IsString,
  IsOptional,
  IsEnum,
  IsDateString,
  IsArray,
  IsBoolean,
  IsInt,
  IsUUID,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import { LeaveType, LeaveStatus, SpecialLeaveType } from '@prisma/client';
import { PaginationQuery } from '../common/pagination';

// 월차 = FULL, 오전반차 = MORNING, 오후반차 = AFTERNOON
export class CreateLeaveInput {
  @IsNotEmpty()
  @IsDateString()
  date: string;

  @IsEnum(LeaveType)
  leaveType: LeaveType;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class GetLeavesInput extends PaginationQuery {
  @IsOptional()
  @IsEnum(LeaveStatus)
  status?: LeaveStatus;

  @IsOptional()
  @IsString()
  @IsUUID()
  branchId?: string;

  @IsOptional()
  @IsDateString()
  date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  text?: string;
}

export class LeaveCalendarQuery {
  @Matches(/^\d{4}-\d{2}$/, { message: '월은 YYYY-MM 형식이어야 합니다.' })
  month: string;
}

export class CreateSpecialLeaveInput {
  @IsNotEmpty()
  @IsString()
  @IsUUID()
  userId: string;

  @IsNotEmpty()
  @IsDateString()
  date: string;

  @IsEnum(SpecialLeaveType)
  type: SpecialLeaveType;

  @IsNotEmpty()
  @IsString()
  @MaxLength(500)
  reason: string;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Min(0, { each: true })
  slots?: number[];

  @IsOptional()
  @IsBoolean()
  isRecurring?: boolean;
}

export class GetSpecialLeavesInput {
  @IsOptional()
  @IsString()
  @IsUUID()
  userId?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}$/, { message: '월은 YYYY-MM 형식이어야 합니다.' })
  month?: string;

  @IsOptional()
  @IsString()
  @IsUUID()
  branchId?: string;
}
