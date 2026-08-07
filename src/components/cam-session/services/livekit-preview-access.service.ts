import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { MemberStatus, Role } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { isMemberEligibleAt } from '../../membership/domain/member-eligibility';

const LIVEKIT_REQUEST_TIMEOUT_SECONDS = 10;
const PREVIEW_IDENTITY_PATTERN = /^preview:([^:]+):(\d+)$/;

type PreviewUser = {
  id: string;
  role: Role;
  branchId: string | null;
  isActive: boolean;
  memberStatus: MemberStatus;
  startDate: Date | null;
  membershipEnd: Date | null;
};

type LiveKitRoomSnapshot = {
  name: string;
};

type LiveKitParticipantSnapshot = {
  identity: string;
  metadata?: string;
};

type LiveKitRoomService = {
  listRooms: (names?: string[]) => Promise<LiveKitRoomSnapshot[]>;
  listParticipants: (room: string) => Promise<LiveKitParticipantSnapshot[]>;
  removeParticipant: (
    room: string,
    identity: string,
    options?: { revokeTokenTs?: bigint },
  ) => Promise<void>;
};

type PreviewCandidate = {
  roomName: string | null;
  identity: string | null;
  identityUserId: string | null;
  metadataUserId: string | null;
  metadataRole: string | null;
  userId: string | null;
  validFormat: boolean;
};

type PreviewParticipantInput = {
  roomName?: string;
  identity?: string;
  metadata?: string;
};

@Injectable()
export class LiveKitPreviewAccessService {
  private readonly logger = new Logger(LiveKitPreviewAccessService.name);
  private scheduledReconciliationRunning = false;
  private warnedAboutMissingConfiguration = false;

  constructor(private readonly prisma: PrismaService) {}

  @Cron(CronExpression.EVERY_MINUTE)
  public async reconcileActivePreviewAccess(): Promise<void> {
    if (this.scheduledReconciliationRunning) {
      this.logger.warn('Skipping overlapping LiveKit preview reconciliation.');
      return;
    }

    this.scheduledReconciliationRunning = true;
    try {
      await this.reconcile();
    } catch (error) {
      this.logger.error(
        `LiveKit preview reconciliation failed; retrying next tick: ${this.errorMessage(error)}`,
      );
    } finally {
      this.scheduledReconciliationRunning = false;
    }
  }

  public async reconcileUserPreviewAccess(userId: string): Promise<void> {
    try {
      await this.reconcile(userId);
    } catch (error) {
      this.logger.error(
        `Could not reconcile LiveKit preview access for ${userId}; reconciliation will retry: ${this.errorMessage(error)}`,
      );
    }
  }

  public async handleParticipantJoined(
    input: PreviewParticipantInput,
  ): Promise<boolean> {
    const candidate = this.previewCandidate(input);
    if (!candidate) return false;

    try {
      await this.reconcileJoinedCandidate(candidate);
    } catch (error) {
      this.logger.error(
        `Could not validate joined LiveKit preview ${candidate.identity ?? 'without identity'}; attempting fail-closed eviction: ${this.errorMessage(error)}`,
      );
      try {
        await this.evictJoinedCandidate(candidate);
      } catch (evictionError) {
        this.logger.error(
          `Could not fail-close joined LiveKit preview ${candidate.identity ?? 'without identity'}; requesting webhook retry: ${this.errorMessage(evictionError)}`,
        );
        throw evictionError;
      }
    }
    return true;
  }

  private async evictJoinedCandidate(
    candidate: PreviewCandidate,
  ): Promise<void> {
    const client = await this.createLiveKitClient();
    if (!client) {
      throw new Error('LiveKit preview eviction is not configured.');
    }
    await this.removeCandidate(client, candidate, true);
  }

  private async reconcileJoinedCandidate(
    candidate: PreviewCandidate,
  ): Promise<void> {
    const user = candidate.userId
      ? await this.loadPreviewUser(candidate.userId)
      : null;
    if (this.isEligibleForPreview(user, candidate, new Date())) return;

    const client = await this.createLiveKitClient();
    if (!client) {
      throw new Error('LiveKit preview eviction is not configured.');
    }
    await this.removeIfStillIneligible(client, candidate, true);
  }

  private async reconcile(targetUserId?: string): Promise<void> {
    const client = await this.createLiveKitClient();
    if (!client) return;

    const rooms = await client.listRooms();
    const participantResults = await Promise.allSettled(
      rooms.map(async (room) => ({
        roomName: room.name,
        participants: await client.listParticipants(room.name),
      })),
    );
    const candidates: PreviewCandidate[] = [];

    for (const result of participantResults) {
      if (result.status === 'rejected') {
        this.logger.warn(
          `Could not inspect a LiveKit room for previews; that room will retry next tick: ${this.errorMessage(result.reason)}`,
        );
        continue;
      }

      for (const participant of result.value.participants) {
        const candidate = this.previewCandidate({
          roomName: result.value.roomName,
          identity: participant.identity,
          metadata: participant.metadata,
        });
        if (!candidate) continue;
        if (
          targetUserId &&
          !this.candidateReferencesUser(candidate, targetUserId)
        ) {
          continue;
        }
        candidates.push(candidate);
      }
    }

    const userIds = [
      ...new Set(
        candidates
          .filter((candidate) => candidate.validFormat)
          .map((candidate) => candidate.userId)
          .filter((userId): userId is string => Boolean(userId)),
      ),
    ];
    const users =
      userIds.length > 0
        ? await this.prisma.user.findMany({
            where: { id: { in: userIds } },
            select: {
              id: true,
              role: true,
              branchId: true,
              isActive: true,
              memberStatus: true,
              startDate: true,
              membershipEnd: true,
            },
          })
        : [];
    const userById = new Map(users.map((user) => [user.id, user]));
    const checkedAt = new Date();

    for (const candidate of candidates) {
      const user = candidate.userId
        ? (userById.get(candidate.userId) ?? null)
        : null;
      if (this.isEligibleForPreview(user, candidate, checkedAt)) continue;
      await this.removeIfStillIneligible(client, candidate);
    }
  }

  private async removeIfStillIneligible(
    client: LiveKitRoomService,
    candidate: PreviewCandidate,
    throwOnFailure = false,
  ): Promise<void> {
    if (candidate.validFormat && candidate.userId) {
      const currentUser = await this.loadPreviewUser(candidate.userId);
      if (this.isEligibleForPreview(currentUser, candidate, new Date())) return;
    }

    await this.removeCandidate(client, candidate, throwOnFailure);
  }

  private async removeCandidate(
    client: LiveKitRoomService,
    candidate: PreviewCandidate,
    throwOnFailure: boolean,
  ): Promise<void> {
    if (!candidate.roomName || !candidate.identity) {
      const error = new Error(
        'Could not evict a malformed LiveKit preview because its room or identity is missing.',
      );
      if (throwOnFailure) throw error;
      this.logger.warn(error.message);
      return;
    }

    const revokedAt = new Date();
    try {
      await client.removeParticipant(candidate.roomName, candidate.identity, {
        // LiveKit revokes tokens whose nbf is strictly before this value.
        // Adding one second also covers tokens minted in the current second.
        revokeTokenTs: BigInt(Math.floor(revokedAt.getTime() / 1000) + 1),
      });
    } catch (error) {
      if (throwOnFailure) throw error;
      this.logger.error(
        `Could not evict ineligible LiveKit preview ${candidate.identity}; retrying next tick: ${this.errorMessage(error)}`,
      );
    }
  }

  private isEligibleForPreview(
    user: PreviewUser | null,
    candidate: PreviewCandidate,
    referenceAt: Date,
  ): boolean {
    if (
      !user ||
      !candidate.validFormat ||
      !candidate.roomName ||
      candidate.userId !== user.id ||
      candidate.metadataRole !== user.role
    ) {
      return false;
    }

    if (user.role === Role.ADMIN) return user.isActive;
    if (user.role === Role.STAFF) {
      return user.isActive && user.branchId === candidate.roomName;
    }
    return (
      user.branchId === candidate.roomName &&
      isMemberEligibleAt(user, referenceAt)
    );
  }

  private async loadPreviewUser(userId: string): Promise<PreviewUser | null> {
    return await this.prisma.user.findUnique({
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
  }

  private previewCandidate(
    input: PreviewParticipantInput,
  ): PreviewCandidate | null {
    const metadata = this.parseMetadata(input.metadata);
    const identityMatch = input.identity
      ? PREVIEW_IDENTITY_PATTERN.exec(input.identity)
      : null;
    const identityMarked = input.identity?.startsWith('preview:') === true;
    const metadataMarked = metadata?.mode === 'preview';
    if (!identityMarked && !metadataMarked) return null;

    const identityUserId = identityMatch?.[1] ?? null;
    const metadataUserId =
      typeof metadata?.userId === 'string' ? metadata.userId : null;
    const metadataRole =
      typeof metadata?.role === 'string' ? metadata.role : null;
    const validRole = Object.values(Role).includes(metadataRole as Role);
    const validFormat = Boolean(
      input.roomName &&
      input.identity &&
      identityMatch &&
      metadataMarked &&
      identityUserId &&
      metadataUserId &&
      identityUserId === metadataUserId &&
      validRole,
    );

    return {
      roomName: input.roomName ?? null,
      identity: input.identity ?? null,
      identityUserId,
      metadataUserId,
      metadataRole,
      userId: validFormat ? identityUserId : null,
      validFormat,
    };
  }

  private parseMetadata(
    metadata?: string,
  ): { mode?: unknown; role?: unknown; userId?: unknown } | null {
    if (!metadata) return null;
    try {
      const parsed = JSON.parse(metadata) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private candidateReferencesUser(
    candidate: PreviewCandidate,
    userId: string,
  ): boolean {
    return (
      candidate.identityUserId === userId || candidate.metadataUserId === userId
    );
  }

  private async createLiveKitClient(): Promise<LiveKitRoomService | null> {
    const host = process.env.LIVEKIT_URL;
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;

    if (!host || !apiKey || !apiSecret) {
      if (!this.warnedAboutMissingConfiguration) {
        this.logger.warn(
          'LiveKit preview reconciliation is disabled because its configuration is incomplete.',
        );
        this.warnedAboutMissingConfiguration = true;
      }
      return null;
    }

    this.warnedAboutMissingConfiguration = false;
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
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    try {
      return JSON.stringify(error) ?? 'Unknown error';
    } catch {
      return 'Unknown error';
    }
  }
}
