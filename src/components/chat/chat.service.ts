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
import type { JwtPayload } from '../../libs/dto/user/user';
import {
  assertManagerCanAccessBranch,
  managerBranchScope,
} from '../auth/branch-scope';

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
    const branchId = await this.userBranchId(userId);

    this.events.emitToManagers(
      'chat:room-updated',
      {
        roomId: room.id,
        userId,
        message,
      },
      branchId,
    );

    return message;
  }

  public async getRooms(input: GetChatRoomsInput, authUser: JwtPayload) {
    const { page, limit, skip } = pagination(input);
    const branchId = managerBranchScope(authUser);
    const where: Prisma.ChatRoomWhereInput = {};
    const userWhere: Prisma.UserWhereInput = {};

    if (branchId) userWhere.branchId = branchId;
    if (input.text) {
      userWhere.OR = [
        { name: { contains: input.text, mode: 'insensitive' } },
        { phone: { contains: input.text, mode: 'insensitive' } },
      ];
    }

    if (Object.keys(userWhere).length > 0) {
      where.user = userWhere;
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
    authUser: JwtPayload,
  ): Promise<ChatRoomDto> {
    await this.assertCanManageUser(authUser, userId);
    const room = await this.getOrCreateRoom(userId);
    await this.markMessagesRead(room.id, authUser.userId);
    return await this.getRoomById(room.id);
  }

  public async sendManagerRoomMessage(
    authUser: JwtPayload,
    userId: string,
    input: SendRoomMessageInput,
  ): Promise<ChatRoomMessageDto> {
    const content = input.content.trim();
    if (!content) {
      throw new BadRequestException('답변 내용을 입력해 주세요');
    }

    const branchId = await this.assertCanManageUser(authUser, userId);
    const room = await this.getOrCreateRoom(userId);
    const message = await this.createRoomMessage(
      room.id,
      authUser.userId,
      content,
    );

    this.events.emitToUser(userId, 'chat:new-message', {
      roomId: room.id,
      userId,
      message,
    });
    this.events.emitToManagers(
      'chat:room-updated',
      {
        roomId: room.id,
        userId,
        message,
      },
      branchId,
    );

    return message;
  }

  public async markRoomRead(
    userId: string,
    authUser: JwtPayload,
  ): Promise<{ ok: true }> {
    await this.assertCanManageUser(authUser, userId);
    const room = await this.getOrCreateRoom(userId);
    await this.markMessagesRead(room.id, authUser.userId);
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
    const branchId = await this.userBranchId(userId);

    // REST saved it; now push it live to every manager's screen.
    this.events.emitToManagers('chat:new', message, branchId);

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
  public async getMessages(
    input: GetMessagesInput,
    authUser: JwtPayload,
  ): Promise<ChatMessageDto[]> {
    const { status } = input;
    const branchId = managerBranchScope(authUser);

    const where: Prisma.ChatMessageWhereInput = {};
    if (status) where.status = status;
    if (branchId) where.user = { branchId };

    return this.prisma.chatMessage.findMany({
      where,
      // attach who asked, so the manager sees the student's name/branch
      include: { user: { select: { id: true, name: true, branchId: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  // Manager answers → writes the reply onto the row + marks it ANSWERED.
  public async replyMessage(
    authUser: JwtPayload,
    id: string,
    input: ReplyMessageInput,
  ): Promise<ChatMessageDto> {
    const replyText = input.replyText?.trim() || input.reply?.trim();
    if (!replyText) {
      throw new BadRequestException('답변 내용을 입력해 주세요');
    }

    await this.findMessageForManager(authUser, id);
    const updated = await this.prisma.chatMessage.update({
      where: { id },
      data: {
        replyText,
        replyId: authUser.userId, // which admin/staff answered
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
    authUser: JwtPayload,
    id: string,
    input: UpdateChatStatusInput,
  ): Promise<ChatMessageDto> {
    await this.findMessageForManager(authUser, id);
    return this.prisma.chatMessage.update({
      where: { id },
      data: { status: input.status },
    });
  }

  private async assertCanManageUser(
    authUser: JwtPayload,
    userId: string,
  ): Promise<string | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { branchId: true },
    });

    if (!user) {
      throw new NotFoundException('사용자를 찾을 수 없습니다');
    }

    assertManagerCanAccessBranch(authUser, user.branchId);
    return user.branchId ?? null;
  }

  private async userBranchId(userId: string): Promise<string | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { branchId: true },
    });

    if (!user) {
      throw new NotFoundException('사용자를 찾을 수 없습니다');
    }

    return user.branchId ?? null;
  }

  private async findMessageForManager(authUser: JwtPayload, id: string) {
    const message = await this.prisma.chatMessage.findUnique({
      where: { id },
      include: { user: { select: { branchId: true } } },
    });

    if (!message) {
      throw new NotFoundException('메시지를 찾을 수 없습니다');
    }

    assertManagerCanAccessBranch(authUser, message.user.branchId);
    return message;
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
