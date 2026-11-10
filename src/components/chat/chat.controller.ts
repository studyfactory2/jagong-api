import {
  BadRequestException,
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { ChatService } from './chat.service';
import { MembershipGuard } from '../auth/guards/membership.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuthUser } from '../auth/decorators/auth-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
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
import type { JwtPayload } from '../../libs/dto/user/user';

type ChatUploadFile = {
  buffer: Buffer;
  mimetype: string;
  size: number;
  originalname?: string;
};

type ChatUploadFields = {
  file?: ChatUploadFile[];
  files?: ChatUploadFile[];
};

const CHAT_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const CHAT_IMAGE_MAX_SIZE = 5 * 1024 * 1024;
const CHAT_IMAGE_MAX_COUNT = 5;

const ChatRoomFilesInterceptor = FileFieldsInterceptor(
  [
    { name: 'file', maxCount: 1 },
    { name: 'files', maxCount: CHAT_IMAGE_MAX_COUNT },
  ],
  {
    limits: { fileSize: CHAT_IMAGE_MAX_SIZE },
    fileFilter: (_req, file, callback) => {
      if (!CHAT_IMAGE_MIME_TYPES.includes(file.mimetype)) {
        callback(
          new BadRequestException('이미지 파일만 업로드할 수 있습니다.'),
          false,
        );
        return;
      }
      callback(null, true);
    },
  },
);

const chatUploadFiles = (uploaded?: ChatUploadFields): ChatUploadFile[] => [
  ...(uploaded?.file ?? []),
  ...(uploaded?.files ?? []),
];

@Controller('chat')
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  // ════════════ USER (student) ════════════
  @UseGuards(MembershipGuard)
  @Post()
  public async sendMessage(
    @AuthUser('userId') userId: string,
    @Body() input: SendMessageInput,
  ) {
    console.log('POST: sendMessage');
    return await this.chatService.sendMessage(userId, input);
  }

  @UseGuards(MembershipGuard)
  @Get('me')
  public async getMyRoom(@AuthUser('userId') userId: string) {
    console.log('GET: getMyRoom');
    return await this.chatService.getMyRoom(userId);
  }

  @UseGuards(MembershipGuard)
  @Post('me/messages')
  @UseInterceptors(ChatRoomFilesInterceptor)
  public async sendMyRoomMessage(
    @AuthUser('userId') userId: string,
    @Body() input: SendRoomMessageInput,
    @UploadedFiles() uploaded?: ChatUploadFields,
  ) {
    console.log('POST: sendMyRoomMessage');
    return await this.chatService.sendMyRoomMessage(
      userId,
      input,
      chatUploadFiles(uploaded),
    );
  }

  @UseGuards(MembershipGuard)
  @Post('update/:id')
  public async updateMessage(
    @AuthUser('userId') userId: string,
    @Param('id') id: string,
    @Body() input: UpdateMessageInput,
  ) {
    console.log('POST: updateMessage');
    return await this.chatService.updateMessage(userId, id, input);
  }

  // ════════════ ADMIN / STAFF (manager) ════════════
  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('rooms')
  public async getRooms(
    @AuthUser() authUser: JwtPayload,
    @Query() input: GetChatRoomsInput,
  ) {
    console.log('GET: getRooms');
    return await this.chatService.getRooms(input, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('rooms/:userId')
  public async getUserRoom(
    @AuthUser() authUser: JwtPayload,
    @Param('userId') userId: string,
  ) {
    console.log('GET: getUserRoom');
    return await this.chatService.getUserRoom(userId, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('rooms/:userId/messages')
  @UseInterceptors(ChatRoomFilesInterceptor)
  public async sendManagerRoomMessage(
    @AuthUser() authUser: JwtPayload,
    @Param('userId') userId: string,
    @Body() input: SendRoomMessageInput,
    @UploadedFiles() uploaded?: ChatUploadFields,
  ) {
    console.log('POST: sendManagerRoomMessage');
    return await this.chatService.sendManagerRoomMessage(
      authUser,
      userId,
      input,
      chatUploadFiles(uploaded),
    );
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('rooms/:userId/read')
  public async markRoomRead(
    @AuthUser() authUser: JwtPayload,
    @Param('userId') userId: string,
    @Body() input: MarkChatRoomReadInput,
  ) {
    console.log('POST: markRoomRead');
    return await this.chatService.markRoomRead(userId, authUser, input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get()
  public async getMessages(
    @AuthUser() authUser: JwtPayload,
    @Query() input: GetMessagesInput,
  ) {
    console.log('GET: getMessages');
    return await this.chatService.getMessages(input, authUser);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('reply/:id')
  public async replyMessage(
    @AuthUser() authUser: JwtPayload,
    @Param('id') id: string,
    @Body() input: ReplyMessageInput,
  ) {
    console.log('POST: replyMessage');
    return await this.chatService.replyMessage(authUser, id, input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('status/:id')
  public async updateStatus(
    @AuthUser() authUser: JwtPayload,
    @Param('id') id: string,
    @Body() input: UpdateChatStatusInput,
  ) {
    console.log('POST: updateStatus');
    return await this.chatService.updateStatus(authUser, id, input);
  }
}
