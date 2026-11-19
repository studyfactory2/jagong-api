import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';

export type LeaveCancellationSource = 'LEAVE_REQUEST' | 'FIXED' | 'SPECIAL';

class LeaveCancellationRequestInput {
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString()
  @IsUUID('4', { message: '요청 ID 형식이 올바르지 않습니다.' })
  requestId: string;
}

export class CancelLeaveSlotInput extends LeaveCancellationRequestInput {
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsIn(['LEAVE_REQUEST', 'FIXED', 'SPECIAL'], {
    message: '휴무 종류가 올바르지 않습니다.',
  })
  source: LeaveCancellationSource;

  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString()
  @IsUUID('4', { message: '휴무 ID 형식이 올바르지 않습니다.' })
  sourceId: string;

  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
  @IsDateString({ strict: true }, { message: '날짜가 올바르지 않습니다.' })
  date: string;

  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsInt({ message: '교시는 정수로 입력해주세요.' })
  @Min(1)
  @Max(2147483647)
  slot: number;
}

export class CancelLeaveDatesInput extends LeaveCancellationRequestInput {
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsArray()
  @ArrayMinSize(1, { message: '취소할 날짜를 선택해주세요.' })
  @ArrayMaxSize(42, { message: '한 번에 최대 42일까지 선택할 수 있습니다.' })
  @ArrayUnique({ message: '같은 날짜를 중복 선택할 수 없습니다.' })
  @IsString({ each: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    each: true,
    message: '날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
  @IsDateString(
    { strict: true },
    { each: true, message: '날짜가 올바르지 않습니다.' },
  )
  dates: string[];
}
