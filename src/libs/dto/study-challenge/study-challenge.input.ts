import { StudyChallengeStatus } from '@prisma/client';
import {
  Equals,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { PaginationQuery } from '../common/pagination';

export class JoinStudyChallengeInput {
  @IsBoolean()
  @Equals(true, { message: '공부 도전 규칙에 동의해야 참여할 수 있습니다.' })
  acceptedRules: boolean;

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

export class TerminateMyStudyChallengeInput {
  @IsBoolean()
  @Equals(true, {
    message: '공부 도전 종료 내용을 확인해야 합니다.',
  })
  // `unknown` prevents implicit conversion from turning the string "false" into true.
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

  @Matches(/^(?=[\s\S]{1,500}$)(?=[\s\S]*\S)[\s\S]*$/, {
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
