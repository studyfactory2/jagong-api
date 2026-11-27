import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import type { JwtPayload } from '../../libs/dto/user/user';
import { ClosedMemberCameraService } from '../cam-session/services/closed-member-camera.service';
import { EventsGateway } from '../realtime/events.gateway';
import { lockUserAccessRow } from './member-access-lock';

@Injectable()
export class StaffAccessClosureService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cameras: ClosedMemberCameraService,
    private readonly events: EventsGateway,
  ) {}

  public async close(actor: JwtPayload, staffId: string, confirmedId: string) {
    if (
      actor.role !== Role.ADMIN ||
      !actor.userId ||
      actor.userId === staffId
    ) {
      throw new ForbiddenException('다른 직원의 이용만 종료할 수 있습니다.');
    }
    if (staffId !== confirmedId) {
      throw new BadRequestException(
        '확인한 직원과 대상 직원이 일치하지 않습니다.',
      );
    }

    const receipt = await this.prisma.$transaction(async (tx) => {
      // Login, socket admission and camera token issuance take this same lock.
      await lockUserAccessRow(tx, staffId);
      const admin = await tx.user.findFirst({
        where: {
          id: actor.userId,
          role: Role.ADMIN,
          isActive: true,
          accessClosure: null,
        },
        select: { id: true },
      });
      if (!admin)
        throw new ForbiddenException(
          '관리자만 직원 이용을 종료할 수 있습니다.',
        );

      const fields = { closedAt: true, closedById: true } as const;
      const staff = await tx.user.findUnique({
        where: { id: staffId, role: Role.STAFF },
        select: { accessClosure: { select: fields } },
      });
      if (!staff) throw new NotFoundException('직원을 찾을 수 없습니다.');
      if (staff.accessClosure) return staff.accessClosure;

      await tx.user.update({
        where: { id: staffId },
        data: { isActive: false },
      });
      return tx.memberAccessClosure.create({
        data: { memberId: staffId, closedById: admin.id },
        select: fields,
      });
    });

    // Replays keep the original receipt and retry only connection cleanup.
    const [media] = await Promise.all([
      this.cameras.evictAndVerify(staffId),
      this.events.refreshUserSockets(staffId),
    ]);
    return { staffId, ...receipt, accessStatus: 'CLOSED' as const, ...media };
  }
}
