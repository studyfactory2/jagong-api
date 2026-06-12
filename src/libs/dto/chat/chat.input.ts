import { IsNotEmpty, IsString, IsOptional, IsEnum } from 'class-validator';
import { ChatStatus } from '@prisma/client';
import { PaginationQuery } from '../common/pagination';

// Student sends a question.
export class SendMessageInput {
  @IsOptional()
  @IsString()
  content?: string;

  @IsOptional()
  @IsString()
  message?: string;

  @IsOptional()
  @IsString()
  category?: string; // optional tag, e.g. "결제", "출석", "기타"
}

// Student edits their own (still-unanswered) question.
export class UpdateMessageInput {
  @IsOptional()
  @IsString()
  content?: string;

  @IsOptional()
  @IsString()
  category?: string;
}

// Manager answers a question — the reply is stored on the same message row.
export class ReplyMessageInput {
  @IsOptional()
  @IsString()
  replyText?: string;

  @IsOptional()
  @IsString()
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
  @IsNotEmpty()
  @IsString()
  content: string;
}

export class GetChatRoomsInput extends PaginationQuery {
  @IsOptional()
  @IsString()
  text?: string;
}
