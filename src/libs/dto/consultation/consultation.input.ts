import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { ConsultationStatus, ConsultationType } from '@prisma/client';
import { PaginationQuery } from '../common/pagination';
import { ConsultationPolicyConsentInput } from '../policy/policy.input';

export class CreateConsultationInput extends ConsultationPolicyConsentInput {
  @IsString()
  @MaxLength(30)
  name: string;

  @IsOptional()
  @IsInt({ message: '연령은 정수여야 합니다.' })
  @Min(19, { message: '연령은 19세 이상이어야 합니다.' })
  @Max(55, { message: '연령은 55세 이하여야 합니다.' })
  age?: number;

  @IsString()
  @MaxLength(30)
  phone: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  residenceArea?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  examType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  studyPeriod?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  studyPlace?: string;

  @IsOptional()
  @IsBoolean()
  fullTime?: boolean;

  @IsOptional()
  @IsBoolean()
  studyChallengeInterested?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '상담 날짜는 YYYY-MM-DD 형식이어야 합니다.',
  })
  date?: string; // 희망 상담 날짜 (YYYY-MM-DD) → desiredDate

  @IsOptional()
  @IsString()
  @MaxLength(30)
  timeSlot?: string; // 희망 상담 시간대 ("9-10" 또는 자유 입력)

  @IsOptional()
  @IsEnum(ConsultationType)
  type?: ConsultationType; // PHONE | VIDEO | QUESTION | IMMEDIATE → consultType
}

export class UpdateConsultationInput {
  @IsOptional()
  @IsEnum(ConsultationStatus)
  status?: ConsultationStatus;

  @IsOptional()
  @IsEnum(ConsultationType)
  consultType?: ConsultationType;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  adminNotes?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== '')
  @IsDateString()
  scheduledAt?: string;

  // The Google Meet / Zoom link the manager pastes (stored in agoraRoomId for now).
  @IsOptional()
  @ValidateIf((_, value) => value !== '')
  @IsString()
  @IsUrl(
    { protocols: ['http', 'https'], require_protocol: true },
    { message: '상담 링크는 http 또는 https URL이어야 합니다.' },
  )
  @MaxLength(500)
  meetingLink?: string;
}

export class GetConsultationsInput extends PaginationQuery {
  @IsOptional()
  @IsEnum(ConsultationStatus)
  status?: ConsultationStatus;

  @IsOptional()
  @IsEnum(ConsultationType)
  consultType?: ConsultationType;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  text?: string;
}

export class CreateConsultationFeedbackInput {
  @IsOptional()
  @IsInt()
  @Min(1, { message: '평점은 1~5점입니다.' })
  @Max(5, { message: '평점은 1~5점입니다.' })
  rating?: number;

  @IsString()
  @MaxLength(500)
  comment: string;

  @IsOptional()
  @IsBoolean()
  consentAd?: boolean;
}
