import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import { WarnStudentInput } from '../../../libs/dto/cam-session/cam-session.input';
import { CamWarningDto } from '../../../libs/dto/cam-session/cam-session';
import type { JwtPayload } from '../../../libs/dto/user/user';
import { assertManagerCanAccessBranch } from '../../auth/branch-scope';
import { EventsGateway } from '../../realtime/events.gateway';

@Injectable()
export class CamAlertService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
  ) {}

  public async warnStudent(
    authUser: JwtPayload,
    input: WarnStudentInput,
  ): Promise<CamWarningDto> {
    const message = input.message.trim();

    if (!message) {
      throw new BadRequestException('경고 메시지를 입력해주세요.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: input.userId },
      select: { id: true, name: true, branchId: true },
    });

    if (!user) {
      throw new NotFoundException('경고를 보낼 회원을 찾을 수 없습니다.');
    }
    assertManagerCanAccessBranch(authUser, user.branchId);

    const warning = await this.prisma.camWarning.create({
      data: {
        userId: input.userId,
        adminId: authUser.userId,
        type: input.type ?? null,
        message,
      },
    });

    this.events.emitToUser(input.userId, 'cam:warning', {
      id: warning.id,
      type: warning.type,
      message: warning.message,
      createdAt: warning.createdAt,
    });

    this.events.emitToManagers(
      'cam:warning-sent',
      {
        id: warning.id,
        userId: input.userId,
        userName: user.name,
        type: warning.type,
        message: warning.message,
        createdAt: warning.createdAt,
      },
      user.branchId,
    );

    return warning;
  }
}
