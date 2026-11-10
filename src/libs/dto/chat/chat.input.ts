import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsString,
  IsOptional,
  IsEnum,
  IsUUID,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { ChatStatus } from '@prisma/client';
import { PaginationQuery } from '../common/pagination';

// Student sends a question.
export class SendMessageInput {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  content?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  message?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  category?: string; // optional tag, e.g. "결제", "출석", "기타"
}

// Student edits their own (still-unanswered) question.
export class UpdateMessageInput {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  content?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  category?: string;
}

// Manager answers a question — the reply is stored on the same message row.
export class ReplyMessageInput {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  replyText?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reply?: string;
}

// Manager flags a message (NEW / NEEDS_CHECK / ANSWERED).
export class UpdateChatStatusInput {
  @IsEnum(ChatStatus)
  status: ChatStatus;
}

// Manager lists messages, optionally filtered by status (e.g. only NEW).
export class GetMessagesInput {
  @IsOptional()
  @IsEnum(ChatStatus)
  status?: ChatStatus;
}

export class SendRoomMessageInput {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  content?: string;
}

export class GetChatRoomsInput extends PaginationQuery {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  text?: string;
}

export class MarkChatRoomReadInput {
  // Only an omitted field enables the legacy bodyless acknowledgment.
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  messageIds?: string[];
}
