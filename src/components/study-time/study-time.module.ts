import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { StudyTimeController } from './study-time.controller';
import { StudyTimeService } from './study-time.service';

@Module({
  imports: [AuthModule],
  controllers: [StudyTimeController],
  providers: [StudyTimeService],
  exports: [StudyTimeService],
})
export class StudyTimeModule {}
