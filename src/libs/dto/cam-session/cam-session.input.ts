import {
  IsInt,
  Min,
  IsNotEmpty,
  IsString,
  IsOptional,
  IsDateString,
  IsUUID,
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
}

//MediaPipe
export class AlertInput {
  @IsOptional()
  @IsInt()
  @Min(0)
  slot?: number;

  @IsNotEmpty()
  @IsString()
  alertType: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  duration?: number; // seconds away
}

export class GetSessionsInput {
  @IsOptional()
  @IsDateString()
  date?: string;

  @IsOptional()
  @IsString()
  branchId?: string;
}

export class CamTokenInput {
  @IsOptional()
  @IsUUID()
  branchId?: string;
}

export class WarnStudentInput {
  @IsNotEmpty()
  @IsUUID()
  userId: string;

  @IsOptional()
  @IsString()
  type?: string;

  @IsNotEmpty()
  @IsString()
  message: string;
}
