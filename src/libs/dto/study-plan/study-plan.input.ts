import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { DayOfWeek } from '@prisma/client';

export class MonthlyGoalInput {
  @IsNotEmpty()
  @Matches(/^\d{4}-\d{2}$/, { message: '월은 YYYY-MM 형식이어야 합니다.' })
  month: string;

  @IsNotEmpty()
  @IsString()
  @MaxLength(1000)
  goal: string;
}

export class WeeklyTaskInput {
  @IsEnum(DayOfWeek)
  dayOfWeek: DayOfWeek;

  @IsInt()
  @Min(0)
  slot: number;

  @IsNotEmpty()
  @IsString()
  @MaxLength(200)
  title: string;

  @IsOptional()
  @IsBoolean()
  isDone?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  order?: number;
}

export class WeeklyPlanInput {
  @IsNotEmpty()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '주 시작일은 YYYY-MM-DD 형식이어야 합니다.',
  })
  weekStart: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  memo?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => WeeklyTaskInput)
  tasks?: WeeklyTaskInput[];
}

export class AddTaskInput {
  @IsNotEmpty()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  weekStart: string;

  @IsEnum(DayOfWeek)
  dayOfWeek: DayOfWeek;

  @IsInt()
  @Min(0)
  slot: number;

  @IsNotEmpty()
  @IsString()
  @MaxLength(200)
  title: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  order?: number;
}

export class UpdateTaskInput {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  order?: number;
}

export class ToggleTaskInput {
  @IsBoolean()
  isDone: boolean;
}

export class WeeklyPlanQuery {
  @IsNotEmpty()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  weekStart: string;
}

export class StudyPlanHistoryQuery {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  take?: number;
}
