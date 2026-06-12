import {
  IsNotEmpty,
  IsString,
  IsOptional,
  IsEnum,
  Length,
  IsBoolean,
  IsInt,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { Role } from '@prisma/client';
import { PaginationQuery } from '../common/pagination';

export class LoginInput {
  @IsNotEmpty()
  @IsString()
  name: string;

  @IsNotEmpty()
  @IsString()
  @Length(4, 4)
  password: string;

  @IsNotEmpty()
  @IsString()
  branchId: string;

  @IsOptional()
  @IsBoolean()
  autoLogin?: boolean;
}

export class RegisterInput {
  @IsNotEmpty()
  @IsString()
  name: string;

  @IsNotEmpty()
  @IsString()
  branchId: string;

  @IsNotEmpty()
  @IsString()
  @Length(4, 4)
  password: string;
}

export class PreRegisterInput {
  @IsOptional()
  @IsString()
  consultationId?: string;

  @IsNotEmpty()
  @IsString()
  name: string; // 이름

  @IsNotEmpty()
  @IsString()
  branchId: string; // 지점

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  age?: number;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
  residenceArea?: string;

  @IsOptional()
  @IsString()
  examType?: string;

  @IsOptional()
  @IsString()
  prepDuration?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class CreateStaffInput {
  @IsNotEmpty()
  @IsString()
  name: string;

  @IsNotEmpty()
  @IsString()
  @Length(4, 4)
  password: string;

  @IsEnum(Role)
  role: Role;

  @IsOptional()
  @IsString()
  branchId?: string;

  @IsOptional()
  @IsString()
  phone?: string;
}

export class GetUsersInput extends PaginationQuery {
  @IsOptional()
  @IsString()
  branchId?: string;

  @IsOptional()
  @IsEnum(Role)
  role?: Role;

  @IsOptional()
  @IsString()
  text?: string;
}
