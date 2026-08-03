import { MemberStatus } from '@prisma/client';
import { IsEnum } from 'class-validator';

export class UpdateMemberStatusInput {
  @IsEnum(MemberStatus)
  memberStatus: MemberStatus;
}
