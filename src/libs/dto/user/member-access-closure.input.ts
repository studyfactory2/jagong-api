import { IsUUID } from 'class-validator';

export class CloseMemberAccessInput {
  @IsUUID('4')
  confirmedMemberId!: string;
}
