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
  MarkChatRoomReadInput,
} from '../../libs/dto/chat/chat.input';
import {
  ChatMessageDto,
  ChatRoomDto,
  ChatRoomMessageDto,
  ChatRoomReadResultDto,
} from '../../libs/dto/chat/chat';
import { EventsGateway } from '../realtime/events.gateway';
import { StorageService } from '../storage/storage.service';
import { paginated, pagination } from '../../libs/dto/common/pagination';
import type { JwtPayload } from '../../libs/dto/user/user';
import {
  assertManagerCanAccessBranch,
  managerBranchScope,
} from '../auth/branch-scope';

type ChatUploadFile = {
  buffer: Buffer;
  mimetype: string;
  size: number;
  originalname?: string;
};

type ChatRoomMessageWithRelations = Prisma.ChatRoomMessageGetPayload<{
  include: {
    sender: { select: { id: true; name: true; role: true } };
    attachments: true;
  };
}>;

const CHAT_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const CHAT_IMAGE_MAX_SIZE = 5 * 1024 * 1024;
const CHAT_IMAGE_MAX_COUNT = 5;
const CHAT_ATTACHMENT_SIGNED_URL_SECONDS = 30 * 60;

@Injectable()
export class ChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
    private readonly storage: StorageService,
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
    files: ChatUploadFile[] = [],
  ): Promise<ChatRoomMessageDto> {
    const content = this.roomMessageContent(input);
    this.assertRoomMessagePayload(
      content,
      files,
      '문의 내용을 입력하거나 이미지를 첨부해 주세요',
    );

    const room = await this.getOrCreateRoom(userId);
    const message = await this.createRoomMessage(
      room.id,
      userId,
      content,
      files,
    );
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
            attachments: { orderBy: { position: 'asc' } },
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
      skip,
      take: limit,
    });
    const total = await this.prisma.chatRoom.count({ where });
    const roomIds = rooms.map((room) => room.id);
    const unreadCounts =
      roomIds.length > 0
        ? await this.prisma.chatRoomMessage.groupBy({
            by: ['roomId'],
            where: {
              roomId: { in: roomIds },
              isRead: false,
              sender: { role: Role.MEMBER },
            },
            _count: { _all: true },
          })
        : [];
    const unreadCountByRoomId = new Map(
      unreadCounts.map((row) => [row.roomId, row._count._all]),
    );

    const list = await Promise.all(
      rooms.map(async (room) => ({
        id: room.id,
        userId: room.userId,
        user: room.user,
        createdAt: room.createdAt,
        updatedAt: room.updatedAt,
        latestMessage: room.messages[0]
          ? await this.toRoomMessageDto(room.messages[0])
          : null,
        unreadCount: unreadCountByRoomId.get(room.id) ?? 0,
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
    return await this.getRoomById(room.id);
  }

  public async sendManagerRoomMessage(
    authUser: JwtPayload,
    userId: string,
    input: SendRoomMessageInput,
    files: ChatUploadFile[] = [],
  ): Promise<ChatRoomMessageDto> {
    const content = this.roomMessageContent(input);
    this.assertRoomMessagePayload(
      content,
      files,
      '답변 내용을 입력하거나 이미지를 첨부해 주세요',
    );

    const branchId = await this.assertCanManageUser(authUser, userId);
    const room = await this.getOrCreateRoom(userId);
    const message = await this.createRoomMessage(
      room.id,
      authUser.userId,
      content,
      files,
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
    input: MarkChatRoomReadInput = {},
  ): Promise<ChatRoomReadResultDto> {
    const messageIds = input.messageIds;
    if (
      messageIds !== undefined &&
      (!Array.isArray(messageIds) ||
        messageIds.length === 0 ||
        messageIds.length > 200 ||
        new Set(messageIds).size !== messageIds.length)
    ) {
      throw new BadRequestException('읽음 처리할 메시지를 확인해 주세요.');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const branchId = await this.assertCanManageUser(authUser, userId, tx);
      const room = await tx.chatRoom.findUnique({
        where: { userId },
        select: { id: true },
      });

      if (!room) {
        if (messageIds !== undefined) {
          throw new BadRequestException(
            '현재 대화의 회원 메시지만 읽음 처리할 수 있습니다.',
          );
        }
        return { roomId: null, branchId, updatedCount: 0 };
      }

      // Validate all explicit IDs, including already-read ones, before any update.
      // Legacy callers acknowledge a snapshot taken now, not messages proven viewed.
      const messages = await tx.chatRoomMessage.findMany({
        where: {
          roomId: room.id,
          sender: { role: Role.MEMBER },
          ...(messageIds !== undefined
            ? { id: { in: messageIds } }
            : { isRead: false }),
        },
        select: { id: true },
      });
      if (messageIds !== undefined && messages.length !== messageIds.length) {
        throw new BadRequestException(
          '현재 대화의 회원 메시지만 읽음 처리할 수 있습니다.',
        );
      }
      if (!messages.length)
        return { roomId: room.id, branchId, updatedCount: 0 };

      const scopedBranchId = managerBranchScope(authUser);
      const updated = await tx.chatRoomMessage.updateMany({
        where: {
          roomId: room.id,
          id: { in: messages.map((message) => message.id) },
          isRead: false,
          sender: { role: Role.MEMBER },
          ...(scopedBranchId
            ? { room: { user: { branchId: scopedBranchId } } }
            : {}),
        },
        data: { isRead: true },
      });
      return { roomId: room.id, branchId, updatedCount: updated.count };
    });

    if (result.updatedCount > 0) {
      this.events.emitToManagers(
        'chat:room-read',
        { roomId: result.roomId, userId },
        result.branchId,
      );
    }
    return { ok: true, updatedCount: result.updatedCount };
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
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<string | null> {
    const user = await client.user.findUnique({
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
            attachments: { orderBy: { position: 'asc' } },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!room) {
      throw new NotFoundException('채팅방을 찾을 수 없습니다');
    }

    const messages = await Promise.all(
      room.messages.map((message) => this.toRoomMessageDto(message)),
    );

    return { ...room, messages };
  }

  private async createRoomMessage(
    roomId: string,
    senderId: string,
    content: string,
    files: ChatUploadFile[] = [],
  ): Promise<ChatRoomMessageDto> {
    this.validateChatAttachments(files);

    const message = await this.prisma.chatRoomMessage.create({
      data: {
        roomId,
        senderId,
        content,
      },
      include: {
        sender: { select: { id: true, name: true, role: true } },
        attachments: true,
      },
    });

    const uploadedKeys: string[] = [];

    try {
      const attachments = [];
      for (const [position, file] of files.entries()) {
        const objectKey = await this.storage.upload(
          file.buffer,
          file.mimetype,
          `chat/attachments/${roomId}/${message.id}`,
        );
        uploadedKeys.push(objectKey);
        attachments.push(
          await this.prisma.chatAttachment.create({
            data: {
              messageId: message.id,
              objectKey,
              fileName: file.originalname ?? null,
              mimeType: file.mimetype,
              size: file.size,
              position,
            },
          }),
        );
      }

      await this.prisma.chatRoom.update({
        where: { id: roomId },
        data: { updatedAt: new Date() },
      });

      return await this.toRoomMessageDto({ ...message, attachments });
    } catch (err) {
      await Promise.all(
        uploadedKeys.map((key) =>
          this.storage.delete(key).catch(() => undefined),
        ),
      );
      await this.prisma.chatRoomMessage
        .delete({ where: { id: message.id } })
        .catch(() => undefined);
      throw err;
    }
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

  private roomMessageContent(input: SendRoomMessageInput): string {
    return input.content?.trim() ?? '';
  }

  private assertRoomMessagePayload(
    content: string,
    files: ChatUploadFile[],
    message: string,
  ): void {
    if (!content && files.length === 0) {
      throw new BadRequestException(message);
    }
  }

  private validateChatAttachments(files: ChatUploadFile[]): void {
    if (files.length > CHAT_IMAGE_MAX_COUNT) {
      throw new BadRequestException(
        '이미지는 최대 5개까지 첨부할 수 있습니다.',
      );
    }

    for (const file of files) {
      if (!CHAT_IMAGE_MIME_TYPES.includes(file.mimetype)) {
        throw new BadRequestException('이미지 파일만 업로드할 수 있습니다.');
      }
      if (file.size > CHAT_IMAGE_MAX_SIZE) {
        throw new BadRequestException('5MB 이하 이미지만 가능합니다.');
      }
      if (!this.hasValidImageSignature(file.buffer, file.mimetype)) {
        throw new BadRequestException('올바른 이미지 파일이 아닙니다.');
      }
    }
  }

  private async toRoomMessageDto(
    message: ChatRoomMessageWithRelations,
  ): Promise<ChatRoomMessageDto> {
    const attachments = await Promise.all(
      message.attachments.map(async (attachment) => ({
        id: attachment.id,
        messageId: attachment.messageId,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        size: attachment.size,
        signedUrl: await this.storage.signedUrl(
          attachment.objectKey,
          CHAT_ATTACHMENT_SIGNED_URL_SECONDS,
        ),
        createdAt: attachment.createdAt,
      })),
    );

    return { ...message, attachments };
  }

  private hasValidImageSignature(buffer: Buffer, mimetype: string): boolean {
    if (mimetype === 'image/png') {
      return buffer
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }

    if (mimetype === 'image/jpeg') {
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    }

    if (mimetype === 'image/webp') {
      return (
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    }

    return false;
  }
}
