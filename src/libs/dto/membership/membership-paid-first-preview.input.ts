import { Transform, Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsString, Matches } from 'class-validator';

export class MembershipPaidFirstPreviewInput {
  // Preserve raw JSON types under the global implicit-conversion pipe.
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsInt({ message: '이용권 개월 수는 정수여야 합니다.' })
  @IsIn([1, 2, 3], { message: '1, 2, 3개월 이용권만 선택할 수 있습니다.' })
  planMonths: number;

  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString({ message: '시작일을 입력해주세요.' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '시작일은 YYYY-MM-DD 형식이어야 합니다.',
  })
  @IsDateString({ strict: true }, { message: '올바른 시작일을 입력해주세요.' })
  startDate: string;
}
