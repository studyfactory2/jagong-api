import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service';

const SERIALIZABLE_ATTEMPTS = 3;

export function isSerializableTransactionRetryable(
  error: unknown,
  retryCodes: readonly string[] = ['P2034'],
): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (retryCodes.includes(error.code)) return true;
  // PostgreSQL conflicts from raw SQL use P2010 rather than Prisma's P2034.
  // Respect callers that intentionally do not opt into serialization retries.
  return (
    retryCodes.includes('P2034') &&
    error.code === 'P2010' &&
    (error.meta?.code === '40001' || error.meta?.code === '40P01')
  );
}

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
      const retryable = isSerializableTransactionRetryable(error, retryCodes);
      if (!retryable || attempt === SERIALIZABLE_ATTEMPTS - 1) {
        if (retryable) throw new ConflictException(conflictMessage);
        throw error;
      }
    }
  }

  throw new ConflictException(conflictMessage);
}
