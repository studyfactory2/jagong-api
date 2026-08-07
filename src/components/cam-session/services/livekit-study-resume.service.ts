import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import { StudyTimeStatusDto } from '../../../libs/dto/study-time/study-time';
import { StudyTimeService } from '../../study-time/study-time.service';
import { LiveKitCameraBindingService } from './livekit-camera-binding.service';

const DAILY_WORK_ROOM_SLOT = 0;
const LIVEKIT_TRACK_TYPE_VIDEO = 1;
const LIVEKIT_TRACK_SOURCE_CAMERA = 1;
const LIVEKIT_REQUEST_TIMEOUT_SECONDS = 10;

type LiveKitTrackSnapshot = {
  sid: string;
  type: number;
  source: number;
  muted: boolean;
};

type LiveKitParticipantSnapshot = {
  sid: string;
  identity: string;
  tracks: LiveKitTrackSnapshot[];
};

type LiveKitRoomSnapshot = {
  sid: string;
  name: string;
};

type LiveKitRoomService = {
  listRooms: (names?: string[]) => Promise<LiveKitRoomSnapshot[]>;
  listParticipants: (room: string) => Promise<LiveKitParticipantSnapshot[]>;
};

@Injectable()
export class LiveKitStudyResumeService {
  private readonly logger = new Logger(LiveKitStudyResumeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cameraBindings: LiveKitCameraBindingService,
    private readonly studyTime: StudyTimeService,
  ) {}

  public async resumeStudy(userId: string): Promise<StudyTimeStatusDto> {
    const session = await this.prisma.camSession.findFirst({
      where: {
        userId,
        slot: DAILY_WORK_ROOM_SLOT,
        leftAt: null,
        liveKitRoomSid: { not: null },
        liveKitParticipantSid: { not: null },
        liveKitCameraTrackSid: { not: null },
      },
      select: {
        id: true,
        leftAt: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        liveKitBindingAt: true,
        user: { select: { branchId: true } },
      },
      orderBy: [
        { liveKitBindingAt: 'desc' },
        { updatedAt: 'desc' },
        { joinedAt: 'desc' },
      ],
    });
    if (
      !session?.liveKitRoomSid ||
      !session.liveKitParticipantSid ||
      !session.liveKitCameraTrackSid ||
      !session.user.branchId
    ) {
      throw new BadRequestException('작업장 카메라 연결을 찾을 수 없습니다.');
    }

    const client = await this.createLiveKitClient();
    const roomName = session.user.branchId;
    let rooms: LiveKitRoomSnapshot[];
    try {
      rooms = await client.listRooms([roomName]);
    } catch (error) {
      this.throwProviderUnavailable(error);
    }

    const room = rooms.find(
      (candidate) =>
        candidate.name === roomName && candidate.sid === session.liveKitRoomSid,
    );
    if (!room) {
      throw new BadRequestException(
        '카메라를 켠 뒤 공부를 계속할 수 있습니다.',
      );
    }

    let participants: LiveKitParticipantSnapshot[];
    try {
      participants = await client.listParticipants(roomName);
    } catch (error) {
      this.throwProviderUnavailable(error);
    }

    const participant = participants.find(
      (candidate) =>
        candidate.sid === session.liveKitParticipantSid &&
        candidate.identity === userId,
    );
    const cameraTrack = participant?.tracks.find(
      (track) =>
        track.sid === session.liveKitCameraTrackSid &&
        track.type === LIVEKIT_TRACK_TYPE_VIDEO &&
        track.source === LIVEKIT_TRACK_SOURCE_CAMERA &&
        track.muted === false,
    );
    if (!cameraTrack) {
      throw new BadRequestException(
        '카메라를 켠 뒤 공부를 계속할 수 있습니다.',
      );
    }

    const verifiedAt = new Date();
    const resumedAt =
      await this.cameraBindings.resumeMemberStudyForVerifiedCameraBinding({
        sessionId: session.id,
        expectedLeftAt: session.leftAt,
        expectedBindingAt: session.liveKitBindingAt,
        userId,
        branchId: roomName,
        roomSid: session.liveKitRoomSid,
        participantSid: session.liveKitParticipantSid,
        trackSid: session.liveKitCameraTrackSid,
        occurredAt: this.liveKitTimestamp(verifiedAt),
        studyOccurredAt: verifiedAt,
      });
    if (!resumedAt) {
      throw new ConflictException(
        '카메라 연결 상태가 변경되었습니다. 다시 시도해 주세요.',
      );
    }

    try {
      await this.cameraBindings.resolveReconciledCameraAlerts({
        sessionId: session.id,
        userId,
        roomSid: session.liveKitRoomSid,
        participantSid: session.liveKitParticipantSid,
        trackSid: session.liveKitCameraTrackSid,
        expectedBindingAt: resumedAt,
        returnedAt: resumedAt,
      });
    } catch (error) {
      this.logger.warn(
        `Could not resolve recovered camera incident for ${userId}: ${this.errorMessage(error)}`,
      );
    }

    return await this.studyTime.getStatus(userId);
  }

  private async createLiveKitClient(): Promise<LiveKitRoomService> {
    const host = process.env.LIVEKIT_URL;
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;
    if (!host || !apiKey || !apiSecret) {
      throw new ServiceUnavailableException(
        '카메라 상태 확인 설정이 누락되었습니다.',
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

  private throwProviderUnavailable(error: unknown): never {
    this.logger.error(
      `Could not verify LiveKit camera state: ${this.errorMessage(error)}`,
    );
    throw new ServiceUnavailableException(
      '카메라 상태를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.',
    );
  }

  private liveKitTimestamp(value: Date): Date {
    return new Date(Math.floor(value.getTime() / 1000) * 1000);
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
