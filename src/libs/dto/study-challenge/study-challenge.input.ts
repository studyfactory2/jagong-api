import {
  StudyChallengeConsentMethod,
  StudyChallengeStatus,
} from '@prisma/client';
import {
  Equals,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { PaginationQuery } from '../common/pagination';

export const STUDY_CHALLENGE_CONSENTED_AT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export class JoinStudyChallengeInput {
  @IsBoolean()
  @Equals(true, { message: '공부 도전 규칙에 동의해야 참여할 수 있습니다.' })
  acceptedRules: unknown;

  @IsString()
  @MaxLength(40)
  rulesVersion: string;

  @IsOptional()
  @IsDateString()
  @MaxLength(40)
  startsAt?: string;

  @IsOptional()
  @IsDateString()
  @MaxLength(40)
  endsAtExclusive?: string;
}

export class AdminEnrollStudyChallengeInput {
  @IsBoolean({ message: '회원 동의 확인값이 올바르지 않습니다.' })
  @Equals(true, {
    message: '회원의 공부 도전 참여 동의를 확인해야 합니다.',
  })
  // `unknown` prevents implicit conversion from turning the string "false" into true.
  confirmedMemberConsent: unknown;

  @IsString()
  @MaxLength(40)
  rulesVersion: string;

  @IsDateString()
  @MaxLength(40)
  startsAt: string;

  @IsDateString()
  @MaxLength(40)
  endsAtExclusive: string;

  @IsEnum(StudyChallengeConsentMethod)
  @IsIn(
    [
      StudyChallengeConsentMethod.PHONE,
      StudyChallengeConsentMethod.IN_PERSON,
      StudyChallengeConsentMethod.WRITTEN,
    ],
    { message: '관리자 대리 등록 동의 방법이 올바르지 않습니다.' },
  )
  consentMethod: StudyChallengeConsentMethod;

  @IsDateString({ strict: true, strictSeparator: true })
  @Matches(STUDY_CHALLENGE_CONSENTED_AT_PATTERN, {
    message: '회원 동의 시각에 시간대가 포함된 전체 시각을 입력해 주세요.',
  })
  @MaxLength(40)
  consentedAt: string;

  @IsString({
    message: '회원 동의 근거를 500자 이내로 입력해 주세요.',
  })
  @MaxLength(500, {
    message: '회원 동의 근거를 500자 이내로 입력해 주세요.',
  })
  @Matches(/\S/, {
    message: '회원 동의 근거를 500자 이내로 입력해 주세요.',
  })
  consentEvidence: unknown;
}

export class TerminateMyStudyChallengeInput {
  @IsBoolean()
  @Equals(true, {
    message: '공부 도전 종료 내용을 확인해야 합니다.',
  })
  confirmedTermination: unknown;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reasonNote?: string;
}

export class TerminateAdminStudyChallengeInput {
  @IsBoolean({ message: '공부 도전 종료 확인값이 올바르지 않습니다.' })
  @Equals(true, {
    message: '공부 도전 종료 내용을 확인해야 합니다.',
  })
  confirmedTermination: unknown;

  @IsString({
    message: '관리자 종료 사유를 500자 이내로 입력해 주세요.',
  })
  @MaxLength(500, {
    message: '관리자 종료 사유를 500자 이내로 입력해 주세요.',
  })
  @Matches(/\S/, {
    message: '관리자 종료 사유를 500자 이내로 입력해 주세요.',
  })
  reasonNote: unknown;
}

export class GetAdminStudyChallengesInput extends PaginationQuery {
  @IsOptional()
  @IsEnum(StudyChallengeStatus)
  status?: StudyChallengeStatus;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  text?: string;

  @IsOptional()
  @IsUUID()
  branchId?: string;
}
