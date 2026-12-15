import {
  Equals,
  IsUUID,
  IsISO8601,
  IsString,
  MaxLength,
  Matches,
} from 'class-validator';

export class CloseMemberAccessInput {
  @IsUUID('4')
  confirmedMemberId!: string;
}

export class ClosedMemberSearchInput {
  @IsString()
  @Matches(/\S/)
  @MaxLength(30)
  name!: string;
}

export class RestoreMemberInput extends CloseMemberAccessInput {
  @IsISO8601()
  closedAt!: string;

  @Equals('RESTORE_ACCESS')
  confirmation!: 'RESTORE_ACCESS';
}

export class PermanentMemberDeletionInput extends CloseMemberAccessInput {
  @Equals('DELETE_PERMANENTLY')
  confirmation!: 'DELETE_PERMANENTLY';
}

export class CloseStaffAccessInput {
  @IsUUID('4')
  confirmedStaffId!: string;
}
