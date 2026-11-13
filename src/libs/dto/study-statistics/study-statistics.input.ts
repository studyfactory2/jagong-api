import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsString,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';

export class GetWeeklyStudyHistoryInput {
  @ValidateIf((_object, value: unknown) => value !== undefined)
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString({ message: '이전 주 기준일은 YYYY-MM-DD 형식이어야 합니다.' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '이전 주 기준일은 YYYY-MM-DD 형식이어야 합니다.',
  })
  before?: string;

  @ValidateIf((_object, value: unknown) => value !== undefined)
  @Type(() => Object)
  @Transform(
    ({ obj, key }) => {
      // Validate the original query value, not global implicit number coercion.
      const value = (obj as Record<string, unknown>)[key];
      return typeof value === 'string' && /^[1-9]\d*$/.test(value)
        ? Number(value)
        : value;
    },
    { toClassOnly: true },
  )
  @IsInt({ message: '조회할 주 수는 1~52 사이의 정수여야 합니다.' })
  @Min(1, { message: '조회할 주 수는 1~52 사이의 정수여야 합니다.' })
  @Max(52, { message: '조회할 주 수는 1~52 사이의 정수여야 합니다.' })
  limit?: number;
}

export class GetMonthlyStudyReportInput {
  @IsString()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: '월은 YYYY-MM 형식이어야 합니다.',
  })
  month: string;
}

export class GetOvernightVoluntaryStudyInput {
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
  date: string;
}
