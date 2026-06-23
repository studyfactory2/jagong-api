import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import { NoticeLevel } from '@prisma/client';

export class CreateNoticeInput {
  @IsString()
  @MaxLength(100)
  title: string;

  @IsString()
  @MaxLength(2000)
  body: string;

  @IsOptional()
  @IsEnum(NoticeLevel)
  level?: NoticeLevel;
}

export class CreateNotificationInput {
  @IsString()
  @MaxLength(100)
  title: string;

  @IsString()
  @MaxLength(1000)
  body: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  type?: string;
}
