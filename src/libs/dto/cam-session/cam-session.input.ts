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
  IsDefined,
  IsEnum,
} from 'class-validator';
import { WorkroomMode } from '../../enums/workroom-mode.enum';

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

export class GetCamRosterInput {
  @IsOptional()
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

  @IsOptional()
  @IsEnum(WorkroomMode, {
    message: '작업장 모드는 line 또는 group이어야 합니다.',
  })
  workroomMode?: WorkroomMode;
}

export class UpdateWorkroomModeInput {
  @IsDefined({ message: '작업장 모드를 입력해 주세요.' })
  @IsEnum(WorkroomMode, {
    message: '작업장 모드는 line 또는 group이어야 합니다.',
  })
  workroomMode: WorkroomMode;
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
