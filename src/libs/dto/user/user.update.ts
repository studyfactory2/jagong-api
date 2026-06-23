import {
  IsOptional,
  IsString,
  IsBoolean,
  IsUUID,
  Length,
  MaxLength,
} from 'class-validator';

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
