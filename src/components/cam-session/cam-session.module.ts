import { Module } from '@nestjs/common';
import { CamSessionController } from './cam-session.controller';
import { CamSessionService } from './cam-session.service';
import { AuthModule } from '../auth/auth.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { StudyTimeModule } from '../study-time/study-time.module';

@Module({
  imports: [AuthModule, RealtimeModule, StudyTimeModule],
  controllers: [CamSessionController],
  providers: [CamSessionService],
})
export class CamSessionModule {}
