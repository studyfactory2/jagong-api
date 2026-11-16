import { Transform, Type } from 'class-transformer';
import { IsISO8601, IsString, Matches, MaxLength } from 'class-validator';

export class UpdateMemberMemoInput {
  // Keep JSON types intact despite the application's implicit conversion setting.
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString({ message: '메모는 문자열로 입력해주세요.' })
  @MaxLength(500, { message: '메모는 500자 이하로 입력해주세요.' })
  notes: string;

  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString({ message: '회원 정보 확인 시각이 필요합니다.' })
  @IsISO8601(
    { strict: true, strictSeparator: true },
    { message: '회원 정보 확인 시각이 올바르지 않습니다.' },
  )
  @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, {
    message: '조회한 회원 정보의 수정 시각을 그대로 보내주세요.',
  })
  expectedUpdatedAt: string;
}
