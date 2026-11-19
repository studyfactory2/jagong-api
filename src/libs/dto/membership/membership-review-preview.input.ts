import { Transform, Type } from 'class-transformer';
import { IsDateString, IsString, Matches, MaxLength } from 'class-validator';

export class MembershipReviewPreviewInput {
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

  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString({ message: '이용기간 배정 사유를 입력해주세요.' })
  @Matches(/\S/, { message: '이용기간 배정 사유를 입력해주세요.' })
  @MaxLength(500, { message: '사유는 500자 이내로 입력해주세요.' })
  reason: string;
}
