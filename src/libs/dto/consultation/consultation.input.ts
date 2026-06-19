import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { ConsultationStatus, ConsultationType } from '@prisma/client';
import { PaginationQuery } from '../common/pagination';

export class CreateConsultationInput {
  @IsString()
  name: string;

  @IsOptional()
  @IsInt()
  @Min(21, { message: '연령은 21세 이상이어야 합니다.' })
  @Max(40, { message: '연령은 40세 이하여야 합니다.' })
  age?: number;

  @IsString()
  phone: string;

  @IsOptional()
  @IsString()
  residenceArea?: string;

  @IsOptional()
  @IsString()
  examType?: string;

  @IsOptional()
  @IsString()
  studyPeriod?: string;

  @IsOptional()
  @IsString()
  studyPlace?: string;

  @IsOptional()
  @IsBoolean()
  fullTime?: boolean;

  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @IsString()
  date?: string; // 희망 상담 날짜 (YYYY-MM-DD) → desiredDate

  @IsOptional()
  @IsString()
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
  adminNotes?: string;

  @IsOptional()
  @IsDateString()
  scheduledAt?: string;

  // The Google Meet / Zoom link the manager pastes (stored in agoraRoomId for now).
  @IsOptional()
  @IsString()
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
  text?: string;
}

export class CreateConsultationFeedbackInput {
  @IsOptional()
  @IsInt()
  @Min(1, { message: '평점은 1~5점입니다.' })
  @Max(5, { message: '평점은 1~5점입니다.' })
  rating?: number;

  @IsString()
  comment: string;

  @IsOptional()
  @IsBoolean()
  consentAd?: boolean;
}
