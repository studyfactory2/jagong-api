import {
  IsNotEmpty,
  IsString,
  IsOptional,
  IsEnum,
  Length,
  IsBoolean,
} from 'class-validator';
import { Role } from '@prisma/client';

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
  @IsNotEmpty()
  @IsString()
  name: string;

  @IsNotEmpty()
  @IsString()
  branchId: string;

  @IsOptional()
  @IsString()
  phone?: string;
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
