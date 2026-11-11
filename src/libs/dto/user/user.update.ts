import {
  IsInt,
  IsOptional,
  IsString,
  IsBoolean,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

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
  // Preserve the JSON value despite the global implicit-conversion setting.
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsInt({ message: '순번은 정수로 입력해주세요.' })
  @Min(1, { message: '순번은 1 이상이어야 합니다.' })
  @Max(2147483647, { message: '순번은 2147483647 이하여야 합니다.' })
  displayOrder?: number | null;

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
