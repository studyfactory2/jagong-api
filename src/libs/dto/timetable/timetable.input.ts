import {
  IsNotEmpty,
  IsString,
  IsInt,
  IsBoolean,
  IsOptional,
  IsArray,
  Min,
  Matches,
  MaxLength,
} from 'class-validator';

export class CreateTimetableInput {
  @IsInt()
  @Min(0)
  slot: number;

  @IsNotEmpty()
  @IsString()
  @MaxLength(30)
  label: string;

  @IsNotEmpty()
  @IsString()
  @Matches(/^\d{2}:\d{2}$/, { message: '시작 시간은 HH:mm 형식이어야 합니다.' })
  startTime: string; // "09:00"

  @IsNotEmpty()
  @IsString()
  @Matches(/^\d{2}:\d{2}$/, { message: '종료 시간은 HH:mm 형식이어야 합니다.' })
  endTime: string; // "09:50"

  @IsInt()
  @Min(0)
  duration: number; // minutes

  @IsOptional()
  @IsBoolean()
  isBreak?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  messages?: string[];
}

export class UpdateTimetableInput {
  @IsOptional()
  @IsString()
  @MaxLength(30)
  label?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{2}:\d{2}$/, { message: '시작 시간은 HH:mm 형식이어야 합니다.' })
  startTime?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{2}:\d{2}$/, { message: '종료 시간은 HH:mm 형식이어야 합니다.' })
  endTime?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  duration?: number;

  @IsOptional()
  @IsBoolean()
  isBreak?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  messages?: string[];
}
