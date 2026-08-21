import {
  IsInt,
  IsOptional,
  IsString,
  IsBoolean,
  IsUUID,
  Length,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';

//Student
export class UpdateMyProfileInput {
  @IsOptional()
  @IsString()
  @MaxLength(30)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  examType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  prepDuration?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  residenceArea?: string;

  @IsOptional()
  @IsString()
  @Length(4, 4)
  password?: string;
}

// Admin updates ANY user
export class UpdateUserInput {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  age?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  examType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  prepDuration?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  residenceArea?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsString()
  @IsUUID()
  branchId?: string;
}
