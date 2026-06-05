import {
  IsNotEmpty,
  IsString,
  IsOptional,
  IsEnum,
  IsBoolean,
  IsDateString,
} from 'class-validator';
import { ConsultationType, ConsultationStatus } from '@prisma/client';

// PHONE / VIDEO / QUESTION / IMMEDIATE  (the 4 buttons on the form)
export class CreateConsultationInput {
  @IsNotEmpty()
  @IsString()
  name: string;

  @IsNotEmpty()
  @IsString()
  phone: string;

  @IsOptional()
  @IsString()
  examType?: string;

  @IsOptional()
  @IsString()
  prepDuration?: string;

  @IsOptional()
  @IsString()
  studyPlace?: string;

  @IsOptional()
  @IsBoolean()
  isFullTime?: boolean;

  @IsOptional()
  @IsBoolean()
  knowsService?: boolean;

  @IsOptional()
  @IsDateString()
  scheduledAt?: string;

  @IsEnum(ConsultationType)
  consultType: ConsultationType;
}

export class UpdateConsultationInput {
  @IsOptional()
  @IsEnum(ConsultationStatus)
  status?: ConsultationStatus;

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

export class GetConsultationsInput {
  @IsOptional()
  @IsEnum(ConsultationStatus)
  status?: ConsultationStatus;

  @IsOptional()
  @IsEnum(ConsultationType)
  consultType?: ConsultationType;
}
