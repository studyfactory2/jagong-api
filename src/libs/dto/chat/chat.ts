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

export class ChatRoomSenderDto {
  id: string;
  name: string;
  role: string;
}

export class ChatRoomUserDto {
  id: string;
  name: string;
  role: string;
  phone?: string | null;
  branchId?: string | null;
}

export class ChatAttachmentDto {
  id: string;
  messageId: string;
  fileName?: string | null;
  mimeType: string;
  size: number;
  signedUrl?: string | null;
  createdAt: Date;
}

export class ChatRoomMessageDto {
  id: string;
  roomId: string;
  senderId: string;
  content: string;
  isRead: boolean;
  createdAt: Date;
  sender?: ChatRoomSenderDto;
  attachments?: ChatAttachmentDto[];
}

export class ChatRoomDto {
  id: string;
  userId: string;
  createdAt: Date;
  updatedAt: Date;
  user?: ChatRoomUserDto;
  messages?: ChatRoomMessageDto[];
  latestMessage?: ChatRoomMessageDto | null;
  unreadCount?: number;
}

export class ChatRoomReadResultDto {
  ok: true;
  updatedCount: number;
}
