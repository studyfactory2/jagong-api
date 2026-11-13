import { Transform, Type } from 'class-transformer';
import { IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { MembershipPeriodChangeInput } from './membership-period-preview.input';

export class MembershipPeriodApplyInput extends MembershipPeriodChangeInput {
  // Required here; do not inherit the preview DTO's optional-token condition.
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString({ message: '미리보기 확인 정보를 입력해주세요.' })
  @Matches(/^mpp1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, {
    message: '미리보기 확인 정보가 올바르지 않습니다.',
  })
  @MaxLength(4096, { message: '미리보기 확인 정보가 올바르지 않습니다.' })
  previewToken: string;

  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString({ message: '요청 ID를 입력해주세요.' })
  @IsUUID('4', { message: '요청 ID는 올바른 UUID 형식이어야 합니다.' })
  requestId: string;
}
