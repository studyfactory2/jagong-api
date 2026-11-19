import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsDateString,
  IsInt,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class ApplyMemberLeaveInput {
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString()
  @IsUUID('4')
  requestId: string;

  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(42)
  @ArrayUnique()
  @IsString({ each: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { each: true })
  @IsDateString({ strict: true }, { each: true })
  dates: string[];

  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(2147483647, { each: true })
  slots: number[];

  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString()
  @Matches(/\S/, { message: '휴무 사유를 입력해 주세요.' })
  @MaxLength(500)
  reason: string;
}
