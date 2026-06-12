import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Min } from 'class-validator';

export class PaginationQuery {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number = 20;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  direction?: 'asc' | 'desc';
}

export type PaginatedResult<T> = {
  list: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
};

export function pagination(input?: PaginationQuery): {
  page: number;
  limit: number;
  skip: number;
} {
  const page = Math.max(1, Number(input?.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(input?.limit ?? 20)));
  return {
    page,
    limit,
    skip: (page - 1) * limit,
  };
}

export function paginated<T>(
  list: T[],
  total: number,
  page: number,
  limit: number,
): PaginatedResult<T> {
  return {
    list,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}
