import { applyDecorators } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsUUID, Max, Min } from 'class-validator';

function SavedOrder(): PropertyDecorator {
  // Preserve the JSON type even though the global pipe uses implicit conversion.
  return applyDecorators(
    Type(() => Object),
    IsInt(),
    Min(1),
    Max(2147483647),
  );
}

export class MemberOrderSwapInput {
  @IsIn(['UP', 'DOWN'])
  direction!: 'UP' | 'DOWN';

  @IsUUID('4')
  neighborId!: string;

  @SavedOrder()
  expectedOrder!: number;

  @SavedOrder()
  expectedNeighborOrder!: number;
}
