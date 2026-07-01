import { ForbiddenException } from '@nestjs/common';
import { Role } from '@prisma/client';
import type { JwtPayload } from '../../libs/dto/user/user';

export function managerBranchScope(
  authUser: JwtPayload,
  requestedBranchId?: string | null,
): string | undefined {
  if (authUser.role === Role.ADMIN) {
    return requestedBranchId ?? undefined;
  }

  if (authUser.role === Role.STAFF) {
    if (!authUser.branchId) {
      throw new ForbiddenException('담당 지점이 없는 스태프 계정입니다.');
    }

    if (requestedBranchId && requestedBranchId !== authUser.branchId) {
      throw new ForbiddenException('담당 지점의 정보만 확인할 수 있습니다.');
    }

    return authUser.branchId;
  }

  throw new ForbiddenException('관리자 권한이 필요합니다.');
}

export function assertManagerCanAccessBranch(
  authUser: JwtPayload,
  branchId?: string | null,
): void {
  if (authUser.role === Role.ADMIN) return;

  if (authUser.role === Role.STAFF) {
    if (!authUser.branchId) {
      throw new ForbiddenException('담당 지점이 없는 스태프 계정입니다.');
    }

    if (!branchId || branchId !== authUser.branchId) {
      throw new ForbiddenException('담당 지점의 회원만 관리할 수 있습니다.');
    }

    return;
  }

  throw new ForbiddenException('관리자 권한이 필요합니다.');
}
