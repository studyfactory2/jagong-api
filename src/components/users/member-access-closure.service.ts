import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { MemberStatus, Role } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import type { JwtPayload } from '../../libs/dto/user/user';
import { lockUserAccessRow } from './member-access-lock';
import { ClosedMemberCameraService } from '../cam-session/services/closed-member-camera.service';
import { EventsGateway } from '../realtime/events.gateway';

@Injectable()
export class MemberAccessClosureService {
  private readonly logger = new Logger(MemberAccessClosureService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cameras: ClosedMemberCameraService,
    private readonly events: EventsGateway,
  ) {}

  public async close(actor: JwtPayload, memberId: string, confirmedId: string) {
    if (actor.role !== Role.ADMIN) {
      throw new ForbiddenException('관리자만 회원 접근을 종료할 수 있습니다.');
    }
    if (memberId !== confirmedId) {
      throw new BadRequestException(
        '확인한 회원과 대상 회원이 일치하지 않습니다.',
      );
    }

    const { closure, audience } = await this.prisma.$transaction(async (tx) => {
      await lockUserAccessRow(tx, memberId);
      const member = await tx.user.findUnique({
        where: { id: memberId },
        select: {
          role: true,
          branchId: true,
          accessClosure: {
            select: { memberId: true, closedById: true, closedAt: true },
          },
        },
      });
      if (member?.role !== Role.MEMBER) {
        throw new NotFoundException('회원을 찾을 수 없습니다.');
      }
      if (member.accessClosure) {
        return { closure: member.accessClosure, audience: null };
      }

      await tx.user.update({
        where: { id: memberId },
        data: { isActive: false, memberStatus: MemberStatus.BLOCKED },
      });
      const receipt = await tx.memberAccessClosure.create({
        data: { memberId, closedById: actor.userId },
        select: { memberId: true, closedById: true, closedAt: true },
      });
      return { closure: receipt, audience: { branchId: member.branchId } };
    });

    if (audience) {
      try {
        this.events.emitToManagers(
          'cam:roster-removed',
          { userId: memberId },
          audience.branchId,
        );
      } catch {
        // The roster read remains authoritative if a manager misses this notification.
        this.logger.warn('Camera roster removal could not be broadcast.');
      }
    }

    // The permanent access decision must survive a LiveKit outage.
    const [media] = await Promise.all([
      this.cameras.evictAndVerify(memberId),
      this.events.revokeBlockedMemberWorkingPresence(memberId),
      this.events.revokeBlockedMemberSockets(memberId),
    ]);
    return {
      ...closure,
      accessStatus: 'CLOSED' as const,
      memberDeleted: false,
      ...media,
    };
  }
}
