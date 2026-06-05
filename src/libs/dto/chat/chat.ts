import { ChatStatus } from '@prisma/client';

// One Q&A row: a student question + the manager's embedded reply.
export class ChatMessageDto {
  id: string;
  userId: string;
  content: string;
  category?: string | null;
  status: ChatStatus;
  replyId?: string | null; // who answered
  replyText?: string | null; // the answer
  repliedAt?: Date | null; // when it was answered
  createdAt: Date;
  updatedAt: Date;
}
