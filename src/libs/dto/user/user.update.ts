import { IsOptional, IsString, IsBoolean, Length } from 'class-validator';

//Student
export class UpdateMyProfileInput {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  examType?: string;

  @IsOptional()
  @IsString()
  prepDuration?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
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
  examType?: string;

  @IsOptional()
  @IsString()
  prepDuration?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
  residenceArea?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsString()
  branchId?: string;
}
