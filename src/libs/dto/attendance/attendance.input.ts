import {
  IsNotEmpty,
  IsString,
  IsInt,
  IsEnum,
  IsOptional,
  Matches,
  Min,
  IsUUID,
} from 'class-validator';
import { AttendanceStatus } from '@prisma/client';

class AttendanceCellInput {
  @IsNotEmpty()
  @IsString()
  @IsUUID()
  userId: string;

  @IsNotEmpty()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
  date: string; // 'YYYY-MM-DD'

  @IsInt()
  @Min(1)
  slot: number;
}

export class UndoPresentAttendanceInput extends AttendanceCellInput {
  @IsUUID('4')
  undoId: string;
}

export class MarkAttendanceInput extends AttendanceCellInput {
  @IsEnum(AttendanceStatus)
  status: AttendanceStatus;

  @IsOptional()
  @IsString()
  reasonType?: string;

  @IsOptional()
  @IsString()
  reason?: string;
}

export class GetAttendanceInput {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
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

export class GetMyAttendanceInput {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
  date?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '시작일은 YYYY-MM-DD 형식이어야 합니다.',
  })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '종료일은 YYYY-MM-DD 형식이어야 합니다.',
  })
  to?: string;
}
