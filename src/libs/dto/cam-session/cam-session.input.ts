import {
  IsInt,
  Min,
  IsNotEmpty,
  IsString,
  IsOptional,
  IsDateString,
  IsUUID,
  MaxLength,
  IsBoolean,
} from 'class-validator';

export class JoinCamInput {
  @IsOptional()
  @IsInt()
  @Min(0)
  slot?: number;
}

export class LeaveCamInput {
  @IsOptional()
  @IsInt()
  @Min(0)
  slot?: number;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  participantSid?: string;
}

export class GetSessionsInput {
  @IsOptional()
  @IsDateString()
  date?: string;

  @IsOptional()
  @IsString()
  @IsUUID()
  branchId?: string;
}

export class CamTokenInput {
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @IsOptional()
  @IsBoolean()
  preview?: boolean;
}

export class WarnStudentInput {
  @IsNotEmpty()
  @IsUUID()
  userId: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  type?: string;

  @IsNotEmpty()
  @IsString()
  @MaxLength(500)
  message: string;
}
