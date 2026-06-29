import { Module } from '@nestjs/common';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { AuthModule } from '../auth/auth.module';
import { PolicyModule } from '../policy/policy.module';

@Module({
  imports: [AuthModule, PolicyModule],
  controllers: [UsersController],
  providers: [UsersService],
})
export class UsersModule {}
