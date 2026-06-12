import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { Prisma, ChatStatus, Role } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  SendMessageInput,
  UpdateMessageInput,
  ReplyMessageInput,
  UpdateChatStatusInput,
  GetMessagesInput,
  SendRoomMessageInput,
  GetChatRoomsInput,
} from '../../libs/dto/chat/chat.input';
import {
  ChatMessageDto,
  ChatRoomDto,
  ChatRoomMessageDto,
} from '../../libs/dto/chat/chat';
import { EventsGateway } from '../realtime/events.gateway';
import { paginated, pagination } from '../../libs/dto/common/pagination';

@Injectable()
export class ChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
  ) {}

  // ════════════ PRIVATE ROOM CHAT (student ↔ admin/staff) ════════════

  public async getMyRoom(userId: string): Promise<ChatRoomDto> {
    const room = await this.getOrCreateRoom(userId);
    await this.markMessagesRead(room.id, userId);
    return await this.getRoomById(room.id);
  }

  public async sendMyRoomMessage(
    userId: string,
    input: SendRoomMessageInput,
  ): Promise<ChatRoomMessageDto> {
    const content = input.content.trim();
    if (!content) {
      throw new BadRequestException('문의 내용을 입력해 주세요');
    }

    const room = await this.getOrCreateRoom(userId);
    const message = await this.createRoomMessage(room.id, userId, content);

    this.events.emitToAdmins('chat:room-updated', {
      roomId: room.id,
      userId,
      message,
    });

    return message;
  }

  public async getRooms(input: GetChatRoomsInput) {
    const { page, limit, skip } = pagination(input);
    const where: Prisma.ChatRoomWhereInput = {};

    if (input.text) {
      where.user = {
        OR: [
          { name: { contains: input.text, mode: 'insensitive' } },
          { phone: { contains: input.text, mode: 'insensitive' } },
        ],
      };
    }

    const rooms = await this.prisma.chatRoom.findMany({
      where,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            role: true,
            phone: true,
            branchId: true,
          },
        },
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: {
            sender: { select: { id: true, name: true, role: true } },
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
      skip,
      take: limit,
    });
    const total = await this.prisma.chatRoom.count({ where });

    const list = await Promise.all(
      rooms.map(async (room) => ({
        id: room.id,
        userId: room.userId,
        user: room.user,
        createdAt: room.createdAt,
        updatedAt: room.updatedAt,
        latestMessage: room.messages[0] ?? null,
        unreadCount: await this.prisma.chatRoomMessage.count({
          where: {
            roomId: room.id,
            isRead: false,
            sender: { role: Role.MEMBER },
          },
        }),
      })),
    );

    return paginated(list, total, page, limit);
  }

  public async getUserRoom(
    userId: string,
    readerId: string,
  ): Promise<ChatRoomDto> {
    const room = await this.getOrCreateRoom(userId);
    await this.markMessagesRead(room.id, readerId);
    return await this.getRoomById(room.id);
  }

  public async sendManagerRoomMessage(
    adminId: string,
    userId: string,
    input: SendRoomMessageInput,
  ): Promise<ChatRoomMessageDto> {
    const content = input.content.trim();
    if (!content) {
      throw new BadRequestException('답변 내용을 입력해 주세요');
    }

    const room = await this.getOrCreateRoom(userId);
    const message = await this.createRoomMessage(room.id, adminId, content);

    this.events.emitToUser(userId, 'chat:new-message', {
      roomId: room.id,
      userId,
      message,
    });
    this.events.emitToAdmins('chat:room-updated', {
      roomId: room.id,
      userId,
      message,
    });

    return message;
  }

  public async markRoomRead(
    userId: string,
    readerId: string,
  ): Promise<{ ok: true }> {
    const room = await this.getOrCreateRoom(userId);
    await this.markMessagesRead(room.id, readerId);
    return { ok: true };
  }

  // ════════════ USER (student) ════════════

  // Student asks a question → starts life as NEW (unanswered).
  public async sendMessage(
    userId: string,
    input: SendMessageInput,
  ): Promise<ChatMessageDto> {
    const content = this.legacyContent(input);
    const { category } = input;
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
    const replyText = input.replyText?.trim() || input.reply?.trim();
    if (!replyText) {
      throw new BadRequestException('답변 내용을 입력해 주세요');
    }

    await this.ensureExists(id);
    const updated = await this.prisma.chatMessage.update({
      where: { id },
      data: {
        replyText,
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

  private async getOrCreateRoom(userId: string) {
    return await this.prisma.chatRoom.upsert({
      where: { userId },
      update: {},
      create: { userId },
    });
  }

  private async getRoomById(roomId: string): Promise<ChatRoomDto> {
    const room = await this.prisma.chatRoom.findUnique({
      where: { id: roomId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            role: true,
            phone: true,
            branchId: true,
          },
        },
        messages: {
          include: {
            sender: { select: { id: true, name: true, role: true } },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!room) {
      throw new NotFoundException('채팅방을 찾을 수 없습니다');
    }

    return room;
  }

  private async createRoomMessage(
    roomId: string,
    senderId: string,
    content: string,
  ): Promise<ChatRoomMessageDto> {
    const message = await this.prisma.chatRoomMessage.create({
      data: {
        roomId,
        senderId,
        content,
      },
      include: {
        sender: { select: { id: true, name: true, role: true } },
      },
    });

    await this.prisma.chatRoom.update({
      where: { id: roomId },
      data: { updatedAt: new Date() },
    });

    return message;
  }

  private async markMessagesRead(
    roomId: string,
    readerId: string,
  ): Promise<void> {
    await this.prisma.chatRoomMessage.updateMany({
      where: {
        roomId,
        senderId: { not: readerId },
        isRead: false,
      },
      data: { isRead: true },
    });
  }

  private legacyContent(input: SendMessageInput): string {
    const content = input.content?.trim() || input.message?.trim();
    if (!content) {
      throw new BadRequestException('문의 내용을 입력해 주세요');
    }
    return content;
  }
}
