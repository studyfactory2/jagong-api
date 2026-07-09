import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { AuthModule } from '../auth/auth.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { StorageModule } from '../storage/storage.module';

@Module({
  imports: [AuthModule, RealtimeModule, StorageModule],
  controllers: [ChatController],
  providers: [ChatService],
})
export class ChatModule {}
