import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service';

const SERIALIZABLE_ATTEMPTS = 3;

export async function runSerializableTransaction<T>(
  prisma: PrismaService,
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
  conflictMessage: string,
  retryCodes: string[] = ['P2034'],
): Promise<T> {
  for (let attempt = 0; attempt < SERIALIZABLE_ATTEMPTS; attempt += 1) {
    try {
      return await prisma.$transaction(operation, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      const retryable =
        error instanceof Prisma.PrismaClientKnownRequestError &&
        retryCodes.includes(error.code);
      if (!retryable || attempt === SERIALIZABLE_ATTEMPTS - 1) {
        if (retryable) throw new ConflictException(conflictMessage);
        throw error;
      }
    }
  }

  throw new ConflictException(conflictMessage);
}
