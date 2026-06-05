import {
  IsNotEmpty,
  IsString,
  IsInt,
  IsBoolean,
  IsOptional,
  IsArray,
  Min,
} from 'class-validator';

export class CreateTimetableInput {
  @IsInt()
  @Min(0)
  slot: number;

  @IsNotEmpty()
  @IsString()
  label: string;

  @IsNotEmpty()
  @IsString()
  startTime: string; // "09:00"

  @IsNotEmpty()
  @IsString()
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
  messages?: string[];
}

export class UpdateTimetableInput {
  @IsOptional()
  @IsString()
  label?: string;

  @IsOptional()
  @IsString()
  startTime?: string;

  @IsOptional()
  @IsString()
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
  messages?: string[];
}
