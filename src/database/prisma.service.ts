import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  public async onModuleInit() {
    await this.$connect();
    console.log(
      `PostgreSQL connected to ${
        process.env.NODE_ENV === 'production' ? 'production' : 'development'
      } db`,
    );
  }

  public async onModuleDestroy() {
    await this.$disconnect();
    console.log('PostgreSQL disconnected');
  }
}
