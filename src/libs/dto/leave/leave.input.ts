import {
  IsNotEmpty,
  IsString,
  IsOptional,
  IsEnum,
  IsArray,
  IsBoolean,
  IsInt,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  ArrayNotEmpty,
} from 'class-validator';
import {
  DayOfWeek,
  LeaveType,
  LeaveStatus,
  SpecialLeaveType,
} from '@prisma/client';
import { PaginationQuery } from '../common/pagination';

// 월차 = FULL, 오전반차 = MORNING, 오후반차 = AFTERNOON
export class CreateLeaveInput {
  @IsNotEmpty()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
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
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
  date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  text?: string;
}

export class LeaveCalendarQuery {
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: '월은 YYYY-MM 형식이어야 합니다.',
  })
  month: string;
}

export class CreateSpecialLeaveInput {
  @IsNotEmpty()
  @IsString()
  @IsUUID()
  userId: string;

  @IsNotEmpty()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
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
  @Min(1, { each: true })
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
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: '월은 YYYY-MM 형식이어야 합니다.',
  })
  month?: string;

  @IsOptional()
  @IsString()
  @IsUUID()
  branchId?: string;
}

export class GetLeaveAttendanceCoverageInput {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
  date: string;

  @IsOptional()
  @IsString()
  @IsUUID()
  branchId?: string;
}

export class GetMemberLeaveCalendarInput {
  @IsNotEmpty()
  @IsString()
  @IsUUID()
  userId: string;

  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: '월은 YYYY-MM 형식이어야 합니다.',
  })
  month: string;
}

export class CreateFixedLeaveInput {
  @IsNotEmpty()
  @IsString()
  @IsUUID()
  userId: string;

  @IsEnum(DayOfWeek)
  dayOfWeek: DayOfWeek;

  @IsArray()
  @ArrayNotEmpty()
  @IsInt({ each: true })
  @Min(1, { each: true })
  slots: number[];

  @IsNotEmpty()
  @IsString()
  @MaxLength(500)
  reason: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '시작일은 YYYY-MM-DD 형식이어야 합니다.',
  })
  startDate?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '종료일은 YYYY-MM-DD 형식이어야 합니다.',
  })
  endDate?: string;
}

export class CreateFixedLeaveExceptionInput {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
  date: string;
}

export class GetFixedLeavesInput extends PaginationQuery {
  @IsOptional()
  @IsString()
  @IsUUID()
  userId?: string;

  @IsOptional()
  @IsString()
  @IsUUID()
  branchId?: string;
}
