import { Module } from '@nestjs/common';
import { CamSessionController } from './cam-session.controller';
import { CamSessionService } from './cam-session.service';
import { AuthModule } from '../auth/auth.module';
import { RealtimeModule } from '../realtime/realtime.module';

@Module({
  imports: [AuthModule, RealtimeModule],
  controllers: [CamSessionController],
  providers: [CamSessionService],
})
export class CamSessionModule {}
