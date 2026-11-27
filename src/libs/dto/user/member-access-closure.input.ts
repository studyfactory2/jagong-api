import { Equals, IsUUID } from 'class-validator';

export class CloseMemberAccessInput {
  @IsUUID('4')
  confirmedMemberId!: string;
}

export class PermanentMemberDeletionInput extends CloseMemberAccessInput {
  @Equals('DELETE_PERMANENTLY')
  confirmation!: 'DELETE_PERMANENTLY';
}
