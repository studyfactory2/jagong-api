import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { Prisma, ChatStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  SendMessageInput,
  UpdateMessageInput,
  ReplyMessageInput,
  UpdateChatStatusInput,
  GetMessagesInput,
} from '../../libs/dto/chat/chat.input';
import { ChatMessageDto } from '../../libs/dto/chat/chat';
import { EventsGateway } from '../realtime/events.gateway';

@Injectable()
export class ChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
  ) {}

  // ════════════ USER (student) ════════════

  // Student asks a question → starts life as NEW (unanswered).
  public async sendMessage(
    userId: string,
    input: SendMessageInput,
  ): Promise<ChatMessageDto> {
    const { content, category } = input;
    const message = await this.prisma.chatMessage.create({
      data: { userId, content, category, status: ChatStatus.NEW },
    });

    // REST saved it; now push it live to every manager's screen.
    this.events.emitToAdmins('chat:new', message);

    return message;
  }

  // Student sees their own questions + any replies, newest first.
  public async getMyMessages(userId: string): Promise<ChatMessageDto[]> {
    return this.prisma.chatMessage.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
  }

  // Student edits their OWN question — only while it's still unanswered.
  public async updateMessage(
    userId: string,
    id: string,
    input: UpdateMessageInput,
  ): Promise<ChatMessageDto> {
    const message = await this.prisma.chatMessage.findUnique({ where: { id } });
    if (!message) {
      throw new NotFoundException('메시지를 찾을 수 없습니다');
    }

    // Ownership: the id in the URL is guessable; userId from the token is trusted.
    // A student may only edit their own message.
    if (message.userId !== userId) {
      throw new ForbiddenException('본인 메시지만 수정할 수 있습니다');
    }

    // Once answered, editing the question would desync the Q&A.
    // (Remove this check if you want students to edit anytime.)
    if (message.status !== ChatStatus.NEW) {
      throw new BadRequestException('이미 답변된 메시지는 수정할 수 없습니다');
    }

    return this.prisma.chatMessage.update({
      where: { id },
      data: { ...input },
    });
  }

  // ════════════ ADMIN / STAFF (manager) ════════════

  // Manager's inbox. Pass ?status=NEW to see only the unanswered queue.
  public async getMessages(input: GetMessagesInput): Promise<ChatMessageDto[]> {
    const { status } = input;

    const where: Prisma.ChatMessageWhereInput = {};
    if (status) where.status = status;

    return this.prisma.chatMessage.findMany({
      where,
      // attach who asked, so the manager sees the student's name/branch
      include: { user: { select: { id: true, name: true, branchId: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  // Manager answers → writes the reply onto the row + marks it ANSWERED.
  public async replyMessage(
    adminId: string,
    id: string,
    input: ReplyMessageInput,
  ): Promise<ChatMessageDto> {
    await this.ensureExists(id);
    const updated = await this.prisma.chatMessage.update({
      where: { id },
      data: {
        replyText: input.replyText,
        replyId: adminId, // which admin answered
        repliedAt: new Date(),
        status: ChatStatus.ANSWERED,
      },
    });

    // Push the reply straight to the student who asked.
    this.events.emitToUser(updated.userId, 'chat:reply', updated);

    return updated;
  }

  // Manager flags a message (e.g. NEEDS_CHECK) without replying yet.
  public async updateStatus(
    id: string,
    input: UpdateChatStatusInput,
  ): Promise<ChatMessageDto> {
    await this.ensureExists(id);
    return this.prisma.chatMessage.update({
      where: { id },
      data: { status: input.status },
    });
  }

  private async ensureExists(id: string): Promise<void> {
    const msg = await this.prisma.chatMessage.findUnique({ where: { id } });
    if (!msg) {
      throw new NotFoundException('메시지를 찾을 수 없습니다');
    }
  }
}
