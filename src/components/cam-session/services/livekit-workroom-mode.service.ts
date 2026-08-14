import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { UpdateWorkroomModeInput } from '../../../libs/dto/cam-session/cam-session.input';
import { WorkroomModeDto } from '../../../libs/dto/cam-session/cam-session';
import { LIVEKIT_WORKROOM_MODE_ATTRIBUTE } from '../../../libs/enums/workroom-mode.enum';
import { isMemberEligibleAt } from '../../membership/domain/member-eligibility';

const LIVEKIT_REQUEST_TIMEOUT_SECONDS = 10;

type LiveKitRoomService = {
  updateParticipant: (
    room: string,
    identity: string,
    options: { attributes: Record<string, string> },
  ) => Promise<unknown>;
};

@Injectable()
export class LiveKitWorkroomModeService {
  private readonly logger = new Logger(LiveKitWorkroomModeService.name);

  constructor(private readonly prisma: PrismaService) {}

  public async updateWorkroomMode(
    userId: string,
    input: UpdateWorkroomModeInput,
  ): Promise<WorkroomModeDto> {
    const member = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        role: true,
        branchId: true,
        isActive: true,
        memberStatus: true,
        startDate: true,
        membershipEnd: true,
      },
    });

    if (!member) {
      throw new NotFoundException('회원을 찾을 수 없습니다.');
    }
    if (member.role !== Role.MEMBER) {
      throw new ForbiddenException(
        '회원만 작업장 화면 모드를 변경할 수 있습니다.',
      );
    }
    if (!isMemberEligibleAt(member)) {
      throw new ForbiddenException(
        '이용 가능한 활성 회원만 작업장 화면 모드를 변경할 수 있습니다.',
      );
    }
    if (!member.branchId) {
      throw new BadRequestException(
        '소속 지점이 없어 작업장 화면 모드를 변경할 수 없습니다.',
      );
    }

    const client = await this.createLiveKitClient();
    try {
      await client.updateParticipant(member.branchId, member.id, {
        attributes: {
          [LIVEKIT_WORKROOM_MODE_ATTRIBUTE]: input.workroomMode,
        },
      });
    } catch (error) {
      if (this.isNotFoundError(error)) {
        throw new NotFoundException(
          '현재 작업장 연결을 찾을 수 없습니다. 작업장에 다시 입장해 주세요.',
        );
      }
      this.throwProviderUnavailable(error);
    }

    return { workroomMode: input.workroomMode };
  }

  private async createLiveKitClient(): Promise<LiveKitRoomService> {
    const host = process.env.LIVEKIT_URL;
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;
    if (!host || !apiKey || !apiSecret) {
      throw new ServiceUnavailableException(
        '작업장 화면 모드 설정이 누락되었습니다.',
      );
    }

    try {
      const pkg: string = 'livekit-server-sdk';
      const { RoomServiceClient } = (await import(pkg)) as {
        RoomServiceClient: new (
          host: string,
          apiKey: string,
          apiSecret: string,
          options: { requestTimeout: number },
        ) => LiveKitRoomService;
      };

      return new RoomServiceClient(host, apiKey, apiSecret, {
        requestTimeout: LIVEKIT_REQUEST_TIMEOUT_SECONDS,
      });
    } catch (error) {
      this.throwProviderUnavailable(error);
    }
  }

  private isNotFoundError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const providerError = error as Record<string, unknown>;
    return providerError.status === 404 || providerError.code === 'not_found';
  }

  private throwProviderUnavailable(error: unknown): never {
    this.logger.error(
      `Could not update LiveKit workroom mode: ${this.errorMessage(error)}`,
    );
    throw new ServiceUnavailableException(
      '작업장 화면 모드를 변경할 수 없습니다. 잠시 후 다시 시도해 주세요.',
    );
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    try {
      return JSON.stringify(error) ?? 'Unknown LiveKit error';
    } catch {
      return 'Unknown LiveKit error';
    }
  }
}
