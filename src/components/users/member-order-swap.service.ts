import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { runSerializableTransaction } from '../../database/serializable-transaction';
import type { MemberOrderSwapInput } from '../../libs/dto/user/member-order-swap.input';
import type { JwtPayload } from '../../libs/dto/user/user';
import { lockUserAccessRow } from './member-access-lock';

const changed = '회원 순서가 변경되었습니다. 목록을 다시 확인해 주세요.';

@Injectable()
export class MemberOrderSwapService {
  constructor(private readonly prisma: PrismaService) {}

  public async swap(
    actor: JwtPayload,
    memberId: string,
    input: MemberOrderSwapInput,
  ) {
    if (actor.role !== Role.ADMIN) throw new ForbiddenException();
    const { direction, neighborId, expectedOrder, expectedNeighborOrder } =
      input;
    const up = direction === 'UP';
    if (
      memberId === neighborId ||
      (up
        ? expectedNeighborOrder >= expectedOrder
        : expectedNeighborOrder <= expectedOrder)
    ) {
      throw new BadRequestException(
        '서로 다른 두 회원과 올바른 이동 방향을 선택해 주세요.',
      );
    }

    return runSerializableTransaction(
      this.prisma,
      async (tx) => {
        for (const id of [memberId, neighborId].sort())
          await lockUserAccessRow(tx, id);

        const openMember = { role: Role.MEMBER, accessClosure: null };
        const member = await tx.user.findFirst({
          where: { ...openMember, id: memberId, displayOrder: expectedOrder },
          select: { id: true },
        });
        if (!member) throw new ConflictException(changed);
        const neighbor = await tx.user.findFirst({
          where: {
            ...openMember,
            displayOrder: up ? { lt: expectedOrder } : { gt: expectedOrder },
          },
          orderBy: { displayOrder: up ? 'desc' : 'asc' },
          select: { id: true, displayOrder: true },
        });
        if (
          neighbor?.id !== neighborId ||
          neighbor.displayOrder !== expectedNeighborOrder
        ) {
          throw new ConflictException(changed);
        }

        const replace = async (
          id: string,
          from: number | null,
          to: number | null,
        ) => {
          const { count } = await tx.user.updateMany({
            where: { ...openMember, id, displayOrder: from },
            data: { displayOrder: to },
          });
          if (count !== 1) throw new ConflictException(changed);
        };
        // The index is unique immediately; the temporary null is never committed.
        await replace(memberId, expectedOrder, null);
        await replace(neighborId, expectedNeighborOrder, expectedOrder);
        await replace(memberId, null, expectedNeighborOrder);
        return {
          memberId,
          neighborId,
          displayOrder: expectedNeighborOrder,
          neighborDisplayOrder: expectedOrder,
        };
      },
      changed,
    );
  }
}
