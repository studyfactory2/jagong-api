import {
  IsInt,
  Min,
  IsNotEmpty,
  IsString,
  IsOptional,
  IsDateString,
} from 'class-validator';

export class JoinCamInput {
  @IsInt()
  @Min(0)
  slot: number;
}

export class LeaveCamInput {
  @IsInt()
  @Min(0)
  slot: number;
}

//MediaPipe
export class AlertInput {
  @IsInt()
  @Min(0)
  slot: number;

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
