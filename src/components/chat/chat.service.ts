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

@Injectable()
export class ChatService {
  constructor(private readonly prisma: PrismaService) {}

  // ════════════ USER (student) ════════════

  public async sendMessage(
    userId: string,
    input: SendMessageInput,
  ): Promise<ChatMessageDto> {
    const { content, category } = input;
    return this.prisma.chatMessage.create({
      data: { userId, content, category, status: ChatStatus.NEW },
    });
  }

  public async getMyMessages(userId: string): Promise<ChatMessageDto[]> {
    return this.prisma.chatMessage.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
  }

  public async updateMessage(
    userId: string,
    id: string,
    input: UpdateMessageInput,
  ): Promise<ChatMessageDto> {
    const message = await this.prisma.chatMessage.findUnique({ where: { id } });
    if (!message) {
      throw new NotFoundException('메시지를 찾을 수 없습니다');
    }

    if (message.userId !== userId) {
      throw new ForbiddenException('본인 메시지만 수정할 수 있습니다');
    }

    if (message.status !== ChatStatus.NEW) {
      throw new BadRequestException('이미 답변된 메시지는 수정할 수 없습니다');
    }

    return this.prisma.chatMessage.update({
      where: { id },
      data: { ...input },
    });
  }

  // ════════════ ADMIN / STAFF (manager) ════════════

  public async getMessages(input: GetMessagesInput): Promise<ChatMessageDto[]> {
    const { status } = input;

    const where: Prisma.ChatMessageWhereInput = {};
    if (status) where.status = status;

    return this.prisma.chatMessage.findMany({
      where,
      include: { user: { select: { id: true, name: true, branchId: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  public async replyMessage(
    adminId: string,
    id: string,
    input: ReplyMessageInput,
  ): Promise<ChatMessageDto> {
    await this.ensureExists(id);
    return this.prisma.chatMessage.update({
      where: { id },
      data: {
        replyText: input.replyText,
        replyId: adminId, // which admin answered
        repliedAt: new Date(),
        status: ChatStatus.ANSWERED,
      },
    });
  }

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
