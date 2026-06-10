import { IsEnum, IsOptional, IsString } from 'class-validator';
import { NoticeLevel } from '@prisma/client';

export class CreateNoticeInput {
  @IsString()
  title: string;

  @IsString()
  body: string;

  @IsOptional()
  @IsEnum(NoticeLevel)
  level?: NoticeLevel;
}

export class CreateNotificationInput {
  @IsString()
  title: string;

  @IsString()
  body: string;

  @IsOptional()
  @IsString()
  type?: string;
}
