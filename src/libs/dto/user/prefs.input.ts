import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsObject,
  IsOptional,
  Max,
  Min,
} from 'class-validator';
import { BellMode } from '@prisma/client';

export class UpdatePrefsInput {
  @IsOptional()
  @IsEnum(BellMode)
  bellMode?: BellMode; // 소리 / 진동 / 무음

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  volume?: number;

  @IsOptional()
  @IsBoolean()
  darkMode?: boolean;

  @IsOptional()
  @IsBoolean()
  popup?: boolean;

  @IsOptional()
  @IsObject()
  perSlot?: Record<string, BellMode>;
}
