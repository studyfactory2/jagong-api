import { IsNotEmpty, IsString, IsOptional, IsBoolean } from 'class-validator';

export class CreateBranchInput {
  @IsNotEmpty()
  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  location?: string;
}

export class UpdateBranchInput {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  location?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
