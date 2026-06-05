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
import { AuthGuard } from '../auth/guards/auth.guard';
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
} from '../../libs/dto/chat/chat.input';

@Controller('chat')
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  // ════════════ USER (student) ════════════
  @UseGuards(AuthGuard)
  @Post()
  public async sendMessage(
    @AuthUser('userId') userId: string,
    @Body() input: SendMessageInput,
  ) {
    console.log('POST: sendMessage');
    return await this.chatService.sendMessage(userId, input);
  }

  @UseGuards(AuthGuard)
  @Get('me')
  public async getMyMessages(@AuthUser('userId') userId: string) {
    console.log('GET: getMyMessages');
    return await this.chatService.getMyMessages(userId);
  }

  @UseGuards(AuthGuard)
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
