import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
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
} from '../../libs/dto/chat/chat.input';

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
  public async sendMyRoomMessage(
    @AuthUser('userId') userId: string,
    @Body() input: SendRoomMessageInput,
  ) {
    console.log('POST: sendMyRoomMessage');
    return await this.chatService.sendMyRoomMessage(userId, input);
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
  public async getRooms(@Query() input: GetChatRoomsInput) {
    console.log('GET: getRooms');
    return await this.chatService.getRooms(input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get('rooms/:userId')
  public async getUserRoom(
    @AuthUser('userId') readerId: string,
    @Param('userId') userId: string,
  ) {
    console.log('GET: getUserRoom');
    return await this.chatService.getUserRoom(userId, readerId);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('rooms/:userId/messages')
  public async sendManagerRoomMessage(
    @AuthUser('userId') adminId: string,
    @Param('userId') userId: string,
    @Body() input: SendRoomMessageInput,
  ) {
    console.log('POST: sendManagerRoomMessage');
    return await this.chatService.sendManagerRoomMessage(
      adminId,
      userId,
      input,
    );
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('rooms/:userId/read')
  public async markRoomRead(
    @AuthUser('userId') readerId: string,
    @Param('userId') userId: string,
  ) {
    console.log('POST: markRoomRead');
    return await this.chatService.markRoomRead(userId, readerId);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Get()
  public async getMessages(@Query() input: GetMessagesInput) {
    console.log('GET: getMessages');
    return await this.chatService.getMessages(input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('reply/:id')
  public async replyMessage(
    @AuthUser('userId') adminId: string,
    @Param('id') id: string,
    @Body() input: ReplyMessageInput,
  ) {
    console.log('POST: replyMessage');
    return await this.chatService.replyMessage(adminId, id, input);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @UseGuards(RolesGuard)
  @Post('status/:id')
  public async updateStatus(
    @Param('id') id: string,
    @Body() input: UpdateChatStatusInput,
  ) {
    console.log('POST: updateStatus');
    return await this.chatService.updateStatus(id, input);
  }
}
