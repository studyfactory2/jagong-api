import {
  IsDateString,
  IsString,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

export class MembershipPeriodChangeInput {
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

  // Omission preserves the existing duration. Explicit null is not omission.
  @ValidateIf((_input, value) => value !== undefined)
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString({ message: '종료일은 문자열이어야 합니다.' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '종료일은 YYYY-MM-DD 형식이어야 합니다.',
  })
  @IsDateString({ strict: true }, { message: '올바른 종료일을 입력해주세요.' })
  endDateInclusive?: string;

  // Keep non-string JSON invalid even with global implicit conversion enabled.
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString({ message: '이용기간 변경 사유를 입력해주세요.' })
  @Matches(/\S/, { message: '이용기간 변경 사유를 입력해주세요.' })
  @MaxLength(500, { message: '변경 사유는 500자 이내로 입력해주세요.' })
  reason: string;
}

export class MembershipPeriodPreviewInput extends MembershipPeriodChangeInput {
  // Optional recheck of an earlier READY proposal; never a save authorization.
  @ValidateIf((_input, value) => value !== undefined)
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString({ message: '미리보기 확인 정보가 올바르지 않습니다.' })
  @Matches(/^mpp1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, {
    message: '미리보기 확인 정보가 올바르지 않습니다.',
  })
  @MaxLength(4096, { message: '미리보기 확인 정보가 올바르지 않습니다.' })
  previewToken?: string;
}
