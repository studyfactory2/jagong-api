import {
  Equals,
  IsNotEmpty,
  IsString,
  IsOptional,
  IsEnum,
  Length,
  IsBoolean,
  IsInt,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { MemberStatus, Role } from '@prisma/client';
import { PaginationQuery } from '../common/pagination';
import { RegistrationPolicyConsentInput } from '../policy/policy.input';

export class LoginInput {
  @IsNotEmpty()
  @IsString()
  @MaxLength(30)
  name: string;

  @IsNotEmpty()
  @IsString()
  @Length(4, 4)
  password: string;

  @IsNotEmpty()
  @IsString()
  @IsUUID()
  branchId: string;

  @IsOptional()
  @IsBoolean()
  autoLogin?: boolean;
}

export class RegisterInput extends RegistrationPolicyConsentInput {
  @IsNotEmpty()
  @IsString()
  @MaxLength(30)
  name: string;

  @IsNotEmpty()
  @IsString()
  @IsUUID()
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
  @MaxLength(30)
  name: string; // 이름

  @IsNotEmpty()
  @IsString()
  @IsUUID()
  branchId: string; // 지점

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  age?: number;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  residenceArea?: string;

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
  @MaxLength(500)
  notes?: string;
}

export class CreateStaffInput {
  @IsNotEmpty()
  @IsString()
  @MaxLength(30)
  name: string;

  @IsNotEmpty()
  @IsString()
  @Length(4, 4)
  password: string;

  @IsEnum(Role)
  role: Role;

  @IsOptional()
  @IsString()
  @IsUUID()
  branchId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;
}

export class GetUsersInput extends PaginationQuery {
  @IsOptional()
  @IsString()
  @IsUUID()
  branchId?: string;

  @IsOptional()
  @IsEnum(Role)
  role?: Role;

  @IsOptional()
  @IsEnum(MemberStatus)
  memberStatus?: MemberStatus;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  text?: string;
}

export class GetUsersPageInput extends GetUsersInput {
  @IsOptional()
  @Equals('directory')
  order?: 'directory';
}

export class GetPreRegistrationsInput extends PaginationQuery {
  @IsOptional()
  @IsString()
  @IsUUID()
  branchId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  text?: string;
}
