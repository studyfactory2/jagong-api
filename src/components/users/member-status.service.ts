import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MemberStatus, Role } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { UpdateMemberStatusInput } from '../../libs/dto/user/member-status.input';
import { UserDto } from '../../libs/dto/user/user';
import { CamSessionService } from '../cam-session/cam-session.service';
import { EventsGateway } from '../realtime/events.gateway';
import { UsersService } from './users.service';

@Injectable()
export class MemberStatusService {
  private readonly statusTransitionTails = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly usersService: UsersService,
    private readonly eventsGateway: EventsGateway,
    private readonly camSessions: CamSessionService,
  ) {}

  public async updateMemberStatus(
    userId: string,
    input: UpdateMemberStatusInput,
  ): Promise<UserDto> {
    const previous =
      this.statusTransitionTails.get(userId) ?? Promise.resolve();
    const transition = previous
      .catch(() => undefined)
      .then(() => this.applyMemberStatus(userId, input));
    const settled = transition.then(
      () => undefined,
      () => undefined,
    );
    this.statusTransitionTails.set(userId, settled);

    try {
      return await transition;
    } finally {
      if (this.statusTransitionTails.get(userId) === settled) {
        this.statusTransitionTails.delete(userId);
      }
    }
  }

  private async applyMemberStatus(
    userId: string,
    input: UpdateMemberStatusInput,
  ): Promise<UserDto> {
    const member = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, memberStatus: true },
    });

    if (!member) {
      throw new NotFoundException('회원을 찾을 수 없습니다.');
    }
    if (member.role !== Role.MEMBER) {
      throw new BadRequestException(
        '회원 계정만 접근 상태를 변경할 수 있습니다.',
      );
    }

    if (member.memberStatus !== input.memberStatus) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { memberStatus: input.memberStatus },
      });
    }

    if (input.memberStatus === MemberStatus.BLOCKED) {
      await Promise.all([
        this.eventsGateway.revokeBlockedMemberWorkingPresence(userId),
        this.eventsGateway.revokeBlockedMemberSockets(userId),
        this.camSessions.revokeMemberAccess(userId),
      ]);
    } else {
      await this.eventsGateway.refreshUserSockets(userId);
    }

    return await this.usersService.getUser(userId);
  }
}
