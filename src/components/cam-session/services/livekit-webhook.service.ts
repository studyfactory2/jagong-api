import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { MemberStatus, Role, StudySessionEndReason } from '@prisma/client';
import type { IncomingHttpHeaders } from 'http';
import { PrismaService } from '../../../database/prisma.service';
import { startOfSeoulDay } from '../../../libs/seoul-time';
import { StudyRoomEntryService } from '../../study-room-entry/study-room-entry.service';
import { LiveKitCameraBindingService } from './livekit-camera-binding.service';
import { LiveKitPreviewAccessService } from './livekit-preview-access.service';
import { ClosedMemberCameraService } from './closed-member-camera.service';

const DAILY_WORK_ROOM_SLOT = 0;
const LIVEKIT_TRACK_TYPE_VIDEO = 1;
const LIVEKIT_TRACK_SOURCE_CAMERA = 1;
const LIVEKIT_REQUEST_TIMEOUT_SECONDS = 10;

type LiveKitWebhookEvent = {
  event?: string;
  id?: string;
  createdAt?: bigint | number | string;
  room?: {
    sid?: string;
    name?: string;
  };
  participant?: {
    sid?: string;
    identity?: string;
    name?: string;
    metadata?: string;
  };
  track?: {
    sid?: string;
    type?: number | string;
    source?: number | string;
  };
};

@Injectable()
export class LiveKitWebhookService {
  private readonly logger = new Logger(LiveKitWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly bindings: LiveKitCameraBindingService,
    private readonly studyRoomEntry: StudyRoomEntryService,
    private readonly previewAccess: LiveKitPreviewAccessService,
    private readonly closedMemberCameras: ClosedMemberCameraService,
  ) {}

  public async handleLiveKitWebhook(
    rawBody: string,
    headers: IncomingHttpHeaders,
  ) {
    console.log('handle livekit webhook');
    const event = await this.verifyLiveKitWebhook(rawBody, headers);

    if (
      (event.event === 'participant_joined' ||
        event.event === 'track_published') &&
      event.participant?.identity &&
      (await this.closedMemberCameras.evictClosedJoin(
        event.room?.name,
        event.participant.identity,
      ))
    ) {
      return {
        ok: true,
        event: event.event,
        status: 'closed_member_eviction_requested',
      };
    }

    switch (event.event) {
      case 'participant_joined':
        return await this.handleLiveKitParticipantJoined(event);
      case 'track_published':
        return await this.handleLiveKitTrackPublished(event);
      case 'track_unpublished':
        return await this.handleLiveKitTrackUnpublished(event);
      case 'participant_left':
      case 'participant_connection_aborted':
        return await this.handleLiveKitParticipantLeft(event);
      case 'room_finished':
        return await this.handleLiveKitRoomFinished(event);
      default:
        return {
          ok: true,
          ignored: true,
          event: event.event ?? null,
          reason: 'unsupported_event',
        };
    }
  }

  private async verifyLiveKitWebhook(
    rawBody: string,
    headers: IncomingHttpHeaders,
  ): Promise<LiveKitWebhookEvent> {
    if (!rawBody) {
      throw new BadRequestException('웹훅 본문이 비어 있습니다.');
    }

    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;

    if (!apiKey || !apiSecret) {
      if (process.env.NODE_ENV === 'production') {
        throw new InternalServerErrorException(
          'LiveKit 웹훅 검증 설정이 누락되었습니다.',
        );
      }

      console.log('[LiveKit Webhook STUB] signature check skipped');
      return this.parseLiveKitWebhookBody(rawBody);
    }

    try {
      const pkg: string = 'livekit-server-sdk';
      const { WebhookReceiver } = (await import(pkg)) as {
        WebhookReceiver: new (
          apiKey: string,
          apiSecret: string,
        ) => {
          receive: (
            body: string,
            authHeader?: string,
          ) => Promise<LiveKitWebhookEvent>;
        };
      };
      const receiver = new WebhookReceiver(apiKey, apiSecret);
      return await receiver.receive(
        rawBody,
        this.liveKitAuthorizationHeader(headers),
      );
    } catch (err) {
      console.error('[LiveKit Webhook] verify failed', err);
      throw new BadRequestException('LiveKit 웹훅 검증에 실패했습니다.');
    }
  }

  private parseLiveKitWebhookBody(rawBody: string): LiveKitWebhookEvent {
    try {
      const parsed = JSON.parse(rawBody) as LiveKitWebhookEvent;
      return parsed;
    } catch {
      return {};
    }
  }

  private liveKitAuthorizationHeader(
    headers: IncomingHttpHeaders,
  ): string | undefined {
    const value = headers.authorization ?? headers.authorize;
    if (Array.isArray(value)) return value[0];
    return value;
  }

  private async handleLiveKitParticipantJoined(event: LiveKitWebhookEvent) {
    const previewHandled = await this.previewAccess.handleParticipantJoined({
      roomName: event.room?.name,
      identity: event.participant?.identity,
      metadata: event.participant?.metadata,
    });
    if (previewHandled) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'preview_participant',
      };
    }

    const roomSid = event.room?.sid;
    const participantSid = event.participant?.sid;
    if (!roomSid) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'missing_room_sid',
      };
    }
    if (!participantSid) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'missing_participant_sid',
      };
    }

    const user = await this.liveKitMemberFromEvent(event, true);
    if (!user) {
      await this.evictIneligibleLiveKitMember(event);
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'unknown_or_non_member_participant',
      };
    }

    const now = this.liveKitEventTime(event);
    const entryAccess = await this.studyRoomEntry.getLiveKitAccess(
      user.id,
      user.branchId,
      roomSid,
      participantSid,
      now,
    );
    if (!entryAccess.canEnter) {
      await this.evictUnauthorizedLiveKitMember(event, user.id, now);
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'study_room_entry_not_granted',
      };
    }

    const existing = await this.prisma.camSession.findFirst({
      where: {
        userId: user.id,
        slot: DAILY_WORK_ROOM_SLOT,
        OR: [
          { liveKitParticipantSid: { not: null } },
          { liveKitCameraTrackSid: { not: null } },
        ],
      },
      select: {
        id: true,
        leftAt: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        liveKitBindingAt: true,
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (
      existing?.liveKitBindingAt &&
      (now.getTime() < existing.liveKitBindingAt.getTime() ||
        (now.getTime() === existing.liveKitBindingAt.getTime() &&
          existing.liveKitParticipantSid !== participantSid))
    ) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'older_participant_join',
      };
    }

    if (
      existing?.liveKitRoomSid === roomSid &&
      existing.liveKitParticipantSid === participantSid
    ) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        room: event.room?.name ?? null,
        reason: 'participant_already_bound',
      };
    }

    // A recreated room has a new SID. Keep the complete old generation intact
    // until track_published provides the new room/participant/track tuple that
    // can be switched atomically.
    if (
      existing?.liveKitRoomSid &&
      existing.liveKitRoomSid !== roomSid &&
      existing.liveKitCameraTrackSid
    ) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'room_generation_waiting_for_camera',
      };
    }

    if (existing) {
      const previousRoomSid = existing.liveKitRoomSid;
      const previousParticipantSid = existing.liveKitParticipantSid;
      const previousTrackSid = existing.liveKitCameraTrackSid;
      if (previousRoomSid && previousParticipantSid && previousTrackSid) {
        const closed = await this.bindings.closeExactCameraBinding({
          userId: user.id,
          branchId: user.branchId,
          roomSid: previousRoomSid,
          participantSid: previousParticipantSid,
          trackSid: previousTrackSid,
          reason: StudySessionEndReason.DISCONNECTED,
          clearParticipant: true,
          occurredAt: now,
        });
        if (!closed) {
          return {
            ok: true,
            ignored: true,
            event: event.event,
            userId: user.id,
            reason: 'stale_participant_join',
          };
        }
      } else {
        const cleared = await this.prisma.camSession.updateMany({
          where: {
            id: existing.id,
            liveKitRoomSid: previousRoomSid,
            liveKitParticipantSid: previousParticipantSid,
            liveKitCameraTrackSid: previousTrackSid,
            liveKitBindingAt: existing.liveKitBindingAt,
          },
          data: {
            liveKitRoomSid: null,
            liveKitParticipantSid: null,
            liveKitCameraTrackSid: null,
            liveKitBindingAt: now,
            leftAt: existing.leftAt ?? now,
          },
        });
        if (cleared.count === 0) {
          return {
            ok: true,
            ignored: true,
            event: event.event,
            userId: user.id,
            reason: 'stale_participant_join',
          };
        }
      }
    }

    const bound = await this.bindings.bindParticipantForToday(
      user.id,
      roomSid,
      participantSid,
      now,
      user.branchId,
    );
    if (bound === 'INELIGIBLE') {
      await this.evictIneligibleLiveKitMember(event);
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'member_access_changed',
      };
    }
    if (bound !== 'BOUND') {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'newer_participant_already_bound',
      };
    }

    return {
      ok: true,
      event: event.event,
      userId: user.id,
      room: event.room?.name ?? null,
      status: 'participant_bound',
    };
  }

  private async handleLiveKitTrackPublished(event: LiveKitWebhookEvent) {
    const roomSid = event.room?.sid;
    if (!roomSid) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'missing_room_sid',
      };
    }
    if (!this.isCameraVideoTrack(event)) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'non_camera_video_track',
      };
    }

    const participantSid = event.participant?.sid;
    const trackSid = event.track?.sid;
    if (!participantSid || !trackSid) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'missing_camera_binding',
      };
    }

    const user = await this.liveKitMemberFromEvent(event, true);
    if (!user) {
      await this.evictIneligibleLiveKitMember(event);
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'unknown_or_non_member_participant',
      };
    }

    const occurredAt = this.liveKitEventTime(event);

    const participantBinding = await this.prisma.camSession.findUnique({
      where: { liveKitParticipantSid: participantSid },
      select: {
        id: true,
        userId: true,
        slot: true,
        leftAt: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        liveKitBindingAt: true,
      },
    });
    if (
      participantBinding &&
      (participantBinding.userId !== user.id ||
        participantBinding.slot !== DAILY_WORK_ROOM_SLOT)
    ) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'participant_binding_mismatch',
      };
    }
    if (
      participantBinding?.liveKitBindingAt &&
      occurredAt.getTime() < participantBinding.liveKitBindingAt.getTime()
    ) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'older_camera_publish',
      };
    }

    const entryAccess = await this.studyRoomEntry.getLiveKitAccess(
      user.id,
      user.branchId,
      roomSid,
      participantSid,
      occurredAt,
    );
    if (!entryAccess.canEnter) {
      await this.evictUnauthorizedLiveKitMember(event, user.id, occurredAt);
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'study_room_entry_not_granted',
      };
    }

    let roomGenerationBinding =
      participantBinding && participantBinding.liveKitRoomSid !== roomSid
        ? participantBinding
        : null;

    if (!participantBinding) {
      const competingBinding = await this.prisma.camSession.findFirst({
        where: {
          userId: user.id,
          slot: DAILY_WORK_ROOM_SLOT,
          OR: [
            { liveKitParticipantSid: { not: null } },
            { liveKitCameraTrackSid: { not: null } },
          ],
        },
        select: {
          id: true,
          userId: true,
          slot: true,
          leftAt: true,
          liveKitRoomSid: true,
          liveKitParticipantSid: true,
          liveKitCameraTrackSid: true,
          liveKitBindingAt: true,
        },
        orderBy: { updatedAt: 'desc' },
      });
      if (competingBinding) {
        if (
          competingBinding.userId !== user.id ||
          competingBinding.slot !== DAILY_WORK_ROOM_SLOT ||
          !competingBinding.liveKitRoomSid ||
          !competingBinding.liveKitParticipantSid ||
          competingBinding.liveKitRoomSid === roomSid
        ) {
          return {
            ok: true,
            ignored: true,
            event: event.event,
            userId: user.id,
            reason: 'stale_camera_publish',
          };
        }
        roomGenerationBinding = competingBinding;
      } else {
        const bound = await this.bindings.bindParticipantForToday(
          user.id,
          roomSid,
          participantSid,
          occurredAt,
          user.branchId,
        );
        if (bound === 'INELIGIBLE') {
          await this.evictIneligibleLiveKitMember(event);
          return {
            ok: true,
            ignored: true,
            event: event.event,
            userId: user.id,
            reason: 'member_access_changed',
          };
        }
        if (bound !== 'BOUND') {
          return {
            ok: true,
            ignored: true,
            event: event.event,
            userId: user.id,
            reason: 'stale_camera_publish',
          };
        }
      }
    }

    // Competing generations require strict ordering. Equal timestamps are
    // ambiguous because LiveKit webhook times have second precision; the
    // authoritative reconciliation snapshot will recover them safely.
    if (
      roomGenerationBinding?.liveKitBindingAt &&
      occurredAt.getTime() <= roomGenerationBinding.liveKitBindingAt.getTime()
    ) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'older_camera_publish',
      };
    }

    const historicalTrack = await this.prisma.studySession.findUnique({
      where: { liveKitCameraTrackSid: trackSid },
      select: {
        userId: true,
        endedAt: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
      },
    });
    if (
      historicalTrack &&
      (historicalTrack.endedAt ||
        historicalTrack.userId !== user.id ||
        historicalTrack.liveKitRoomSid !== roomSid ||
        historicalTrack.liveKitParticipantSid !== participantSid)
    ) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'ended_or_mismatched_camera_track',
      };
    }

    if (roomGenerationBinding) {
      const previousRoomSid = roomGenerationBinding.liveKitRoomSid;
      const previousParticipantSid =
        roomGenerationBinding.liveKitParticipantSid;
      if (!previousRoomSid || !previousParticipantSid) {
        return {
          ok: true,
          ignored: true,
          event: event.event,
          userId: user.id,
          reason: 'stale_camera_publish',
        };
      }

      const activated = await this.bindings.switchReconciledRoomBinding({
        sessionId: roomGenerationBinding.id,
        expectedLeftAt: roomGenerationBinding.leftAt,
        expectedBindingAt: roomGenerationBinding.liveKitBindingAt,
        userId: user.id,
        branchId: user.branchId,
        previousRoomSid,
        nextRoomSid: roomSid,
        previousParticipantSid,
        nextParticipantSid: participantSid,
        previousTrackSid: roomGenerationBinding.liveKitCameraTrackSid,
        nextTrackSid: trackSid,
        occurredAt,
      });
      if (!activated) {
        await this.evictIneligibleLiveKitMember(event);
        return {
          ok: true,
          ignored: true,
          event: event.event,
          userId: user.id,
          reason: 'stale_camera_publish',
        };
      }

      return {
        ok: true,
        event: event.event,
        userId: user.id,
        room: event.room?.name ?? null,
        status: 'camera_published',
      };
    }

    const current = await this.prisma.camSession.findUnique({
      where: { liveKitParticipantSid: participantSid },
      select: {
        id: true,
        userId: true,
        slot: true,
        leftAt: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        liveKitBindingAt: true,
      },
    });
    if (
      !current ||
      current.userId !== user.id ||
      current.slot !== DAILY_WORK_ROOM_SLOT ||
      current.liveKitRoomSid !== roomSid ||
      current.liveKitParticipantSid !== participantSid ||
      (current.liveKitCameraTrackSid !== null &&
        current.liveKitCameraTrackSid !== trackSid) ||
      (current.liveKitBindingAt &&
        occurredAt.getTime() < current.liveKitBindingAt.getTime())
    ) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'stale_camera_publish',
      };
    }

    const alreadyCurrent =
      current.leftAt === null && current.liveKitCameraTrackSid === trackSid;
    const activated = await this.bindings.activateReconciledCameraBinding({
      sessionId: current.id,
      expectedLeftAt: current.leftAt,
      expectedBindingAt: current.liveKitBindingAt,
      expectedTrackSid: current.liveKitCameraTrackSid,
      nextTrackSid: trackSid,
      userId: user.id,
      branchId: user.branchId,
      roomSid,
      participantSid,
      occurredAt,
    });
    if (!activated) {
      await this.evictIneligibleLiveKitMember(event);
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'stale_camera_publish',
      };
    }

    return {
      ok: true,
      ...(alreadyCurrent ? { ignored: true } : {}),
      event: event.event,
      userId: user.id,
      room: event.room?.name ?? null,
      ...(alreadyCurrent
        ? { reason: 'camera_already_published' }
        : { status: 'camera_published' }),
    };
  }

  private async handleLiveKitTrackUnpublished(event: LiveKitWebhookEvent) {
    const roomSid = event.room?.sid;
    if (!roomSid) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'missing_room_sid',
      };
    }
    if (!this.isCameraVideoTrack(event)) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'non_camera_video_track',
      };
    }

    const participantSid = event.participant?.sid;
    const trackSid = event.track?.sid;
    if (!participantSid || !trackSid) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'missing_camera_binding',
      };
    }

    const user = await this.liveKitMemberFromEvent(event);
    if (!user) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'unknown_or_non_member_participant',
      };
    }

    const occurredAt = this.liveKitEventTime(event);
    let closed = await this.bindings.closeExactCameraBinding({
      userId: user.id,
      branchId: user.branchId,
      roomSid,
      participantSid,
      trackSid,
      reason: StudySessionEndReason.DISCONNECTED,
      clearParticipant: false,
      occurredAt,
    });
    if (!closed) {
      const current = await this.prisma.camSession.findUnique({
        where: { liveKitCameraTrackSid: trackSid },
        select: {
          userId: true,
          slot: true,
          liveKitRoomSid: true,
          liveKitParticipantSid: true,
          liveKitBindingAt: true,
        },
      });
      const sameSecondGeneration = Boolean(
        current &&
        current.userId === user.id &&
        current.slot === DAILY_WORK_ROOM_SLOT &&
        current.liveKitRoomSid === roomSid &&
        current.liveKitParticipantSid === participantSid &&
        current.liveKitBindingAt?.getTime() === occurredAt.getTime(),
      );
      if (sameSecondGeneration) {
        const stillPublished = await this.isLiveKitTrackPublished(
          event.room?.name,
          participantSid,
          trackSid,
        );
        if (stillPublished === false) {
          closed = await this.bindings.closeExactCameraBinding({
            userId: user.id,
            branchId: user.branchId,
            roomSid,
            participantSid,
            trackSid,
            reason: StudySessionEndReason.DISCONNECTED,
            clearParticipant: false,
            allowEqualBindingTime: true,
            occurredAt,
          });
        }
      }
    }

    return {
      ok: true,
      ignored: !closed,
      event: event.event,
      userId: user.id,
      room: event.room?.name ?? null,
      status: closed ? 'camera_unpublished' : 'stale_camera_unpublish',
    };
  }

  private async handleLiveKitParticipantLeft(event: LiveKitWebhookEvent) {
    const roomSid = event.room?.sid;
    const participantSid = event.participant?.sid;
    if (!roomSid) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'missing_room_sid',
      };
    }
    if (!participantSid) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'missing_participant_sid',
      };
    }

    const user = await this.liveKitMemberFromEvent(event);
    if (!user) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'unknown_or_non_member_participant',
      };
    }

    const session = await this.prisma.camSession.findUnique({
      where: { liveKitParticipantSid: participantSid },
      select: {
        userId: true,
        slot: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        liveKitBindingAt: true,
      },
    });

    const occurredAt = this.liveKitEventTime(event);
    if (
      !session ||
      session.userId !== user.id ||
      session.slot !== DAILY_WORK_ROOM_SLOT ||
      session.liveKitRoomSid !== roomSid
    ) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'stale_or_unknown_participant',
      };
    }
    if (
      session.liveKitBindingAt &&
      occurredAt.getTime() < session.liveKitBindingAt.getTime()
    ) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'older_participant_leave',
      };
    }

    if (!session.liveKitCameraTrackSid) {
      const cleared = await this.prisma.camSession.updateMany({
        where: {
          userId: user.id,
          slot: DAILY_WORK_ROOM_SLOT,
          liveKitRoomSid: roomSid,
          liveKitParticipantSid: participantSid,
          liveKitCameraTrackSid: null,
          OR: [
            { liveKitBindingAt: null },
            { liveKitBindingAt: { lte: occurredAt } },
          ],
        },
        data: {
          leftAt: occurredAt,
          liveKitRoomSid: null,
          liveKitParticipantSid: null,
          liveKitBindingAt: occurredAt,
        },
      });

      return {
        ok: true,
        ignored: cleared.count === 0,
        event: event.event,
        userId: user.id,
        room: event.room?.name ?? null,
        status:
          cleared.count === 0 ? 'stale_participant_leave' : 'participant_left',
      };
    }

    const closed = await this.bindings.closeExactCameraBinding({
      userId: user.id,
      branchId: user.branchId,
      roomSid,
      participantSid,
      trackSid: session.liveKitCameraTrackSid,
      reason: StudySessionEndReason.DISCONNECTED,
      clearParticipant: true,
      allowEqualBindingTime: true,
      occurredAt,
    });

    return {
      ok: true,
      ignored: !closed,
      event: event.event,
      userId: user.id,
      room: event.room?.name ?? null,
      status: closed ? 'participant_left' : 'stale_participant_leave',
    };
  }

  private async handleLiveKitRoomFinished(event: LiveKitWebhookEvent) {
    const roomSid = event.room?.sid;
    const roomName = event.room?.name;
    if (!roomSid) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'missing_room_sid',
      };
    }
    if (!roomName) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'missing_room',
      };
    }

    const sessions = await this.prisma.camSession.findMany({
      where: {
        slot: DAILY_WORK_ROOM_SLOT,
        liveKitRoomSid: roomSid,
        liveKitParticipantSid: { not: null },
        user: {
          role: Role.MEMBER,
          branchId: roomName,
        },
      },
      select: {
        id: true,
        userId: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        liveKitBindingAt: true,
      },
    });

    if (sessions.length === 0) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        room: roomName,
        reason: 'no_livekit_bindings',
      };
    }

    const occurredAt = this.liveKitEventTime(event);
    let closed = 0;
    let cleared = 0;

    for (const session of sessions) {
      const participantSid = session.liveKitParticipantSid;
      if (!participantSid) continue;

      const trackSid = session.liveKitCameraTrackSid;
      if (trackSid) {
        const didClose = await this.bindings.closeExactCameraBinding({
          userId: session.userId,
          branchId: roomName,
          roomSid,
          participantSid,
          trackSid,
          reason: StudySessionEndReason.ROOM_FINISHED,
          clearParticipant: true,
          allowEqualBindingTime: true,
          occurredAt,
        });
        if (didClose) {
          closed += 1;
          cleared += 1;
        }
        continue;
      }

      const result = await this.prisma.camSession.updateMany({
        where: {
          id: session.id,
          liveKitRoomSid: roomSid,
          liveKitParticipantSid: participantSid,
          liveKitCameraTrackSid: null,
          OR: [
            { liveKitBindingAt: null },
            { liveKitBindingAt: { lte: occurredAt } },
          ],
        },
        data: {
          leftAt: occurredAt,
          liveKitRoomSid: null,
          liveKitParticipantSid: null,
          liveKitBindingAt: occurredAt,
        },
      });
      if (result.count === 0) continue;

      cleared += 1;
    }

    return {
      ok: true,
      event: event.event,
      room: roomName,
      closed,
      cleared,
    };
  }

  private async evictIneligibleLiveKitMember(
    event: LiveKitWebhookEvent,
  ): Promise<void> {
    const roomSid = event.room?.sid;
    const roomName = event.room?.name;
    const participantSid = event.participant?.sid;
    const identity = event.participant?.identity;
    if (!roomSid || !roomName || !participantSid || !identity) return;
    if (identity.startsWith('preview:')) return;

    const metadata = this.parseParticipantMetadata(event.participant?.metadata);
    if (metadata?.mode === 'preview') return;

    const member = await this.prisma.user.findUnique({
      where: { id: identity },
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
    if (!member || member.role !== Role.MEMBER) return;

    const now = new Date();
    const startDate = member.startDate
      ? startOfSeoulDay(member.startDate)
      : null;
    const membershipEnd = member.membershipEnd
      ? startOfSeoulDay(member.membershipEnd)
      : null;
    const eligibleForRoom = Boolean(
      member.isActive &&
      member.memberStatus === MemberStatus.ACTIVE &&
      member.branchId === roomName &&
      startDate &&
      startDate <= now &&
      membershipEnd &&
      membershipEnd > now,
    );
    if (eligibleForRoom) return;

    try {
      await this.bindings.trackParticipantForEviction(
        member.id,
        roomSid,
        participantSid,
        now,
      );
    } catch (error) {
      this.logger.error(
        `Could not persist the ineligible LiveKit participant ${member.id} for reconciliation retry: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    await this.removeLiveKitParticipant(
      roomName,
      identity,
      now,
      `ineligible LiveKit participant ${member.id}`,
    );
  }

  private async evictUnauthorizedLiveKitMember(
    event: LiveKitWebhookEvent,
    userId: string,
    occurredAt: Date,
  ): Promise<void> {
    const roomSid = event.room?.sid;
    const roomName = event.room?.name;
    const participantSid = event.participant?.sid;
    const identity = event.participant?.identity;
    if (!roomSid || !roomName || !participantSid || !identity) return;

    try {
      const bound = await this.bindings.trackParticipantForEviction(
        userId,
        roomSid,
        participantSid,
        occurredAt,
      );
      if (!bound) return;
    } catch (error) {
      this.logger.error(
        `Could not persist the unauthorized LiveKit participant ${userId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }

    await this.removeLiveKitParticipant(
      roomName,
      identity,
      occurredAt,
      `unauthorized LiveKit participant ${userId}`,
    );
  }

  private async removeLiveKitParticipant(
    roomName: string,
    identity: string,
    revokedAt: Date,
    description: string,
  ): Promise<void> {
    const host = process.env.LIVEKIT_URL;
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;
    if (!host || !apiKey || !apiSecret) return;

    try {
      const pkg: string = 'livekit-server-sdk';
      const { RoomServiceClient } = (await import(pkg)) as {
        RoomServiceClient: new (
          host: string,
          apiKey: string,
          apiSecret: string,
          options: { requestTimeout: number },
        ) => {
          removeParticipant: (
            room: string,
            identity: string,
            options?: { revokeTokenTs?: bigint },
          ) => Promise<void>;
        };
      };
      const client = new RoomServiceClient(host, apiKey, apiSecret, {
        requestTimeout: LIVEKIT_REQUEST_TIMEOUT_SECONDS,
      });
      await client.removeParticipant(roomName, identity, {
        revokeTokenTs: BigInt(Math.floor(revokedAt.getTime() / 1000) + 1),
      });
    } catch (error) {
      this.logger.error(
        `Could not evict ${description}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async isLiveKitTrackPublished(
    roomName: string | undefined,
    participantSid: string,
    trackSid: string,
  ): Promise<boolean | null> {
    const host = process.env.LIVEKIT_URL;
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;
    if (!roomName || !host || !apiKey || !apiSecret) return null;

    try {
      const pkg: string = 'livekit-server-sdk';
      const { RoomServiceClient } = (await import(pkg)) as {
        RoomServiceClient: new (
          host: string,
          apiKey: string,
          apiSecret: string,
          options: { requestTimeout: number },
        ) => {
          listParticipants: (
            room: string,
          ) => Promise<{ sid: string; tracks: { sid: string }[] }[]>;
        };
      };
      const client = new RoomServiceClient(host, apiKey, apiSecret, {
        requestTimeout: LIVEKIT_REQUEST_TIMEOUT_SECONDS,
      });
      const participants = await client.listParticipants(roomName);
      const participant = participants.find(
        (candidate) => candidate.sid === participantSid,
      );
      return Boolean(
        participant?.tracks.some((track) => track.sid === trackSid),
      );
    } catch (error) {
      this.logger.warn(
        `Could not confirm same-second LiveKit unpublish: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  private isCameraVideoTrack(event: LiveKitWebhookEvent): boolean {
    const type = event.track?.type;
    const source = event.track?.source;
    const isVideo =
      type === LIVEKIT_TRACK_TYPE_VIDEO ||
      (typeof type === 'string' &&
        (type.toUpperCase() === 'VIDEO' ||
          Number(type) === LIVEKIT_TRACK_TYPE_VIDEO));
    const isCamera =
      source === LIVEKIT_TRACK_SOURCE_CAMERA ||
      (typeof source === 'string' &&
        (source.toUpperCase() === 'CAMERA' ||
          Number(source) === LIVEKIT_TRACK_SOURCE_CAMERA));
    return isVideo && isCamera;
  }

  private liveKitEventTime(event: LiveKitWebhookEvent): Date {
    const receivedAt = new Date();
    const seconds = Number(event.createdAt);
    if (Number.isFinite(seconds) && seconds > 0) {
      const eventAt = new Date(seconds * 1000);
      if (
        Number.isFinite(eventAt.getTime()) &&
        eventAt.getTime() <= receivedAt.getTime()
      ) {
        return eventAt;
      }
      if (
        Number.isFinite(eventAt.getTime()) &&
        eventAt.getTime() - receivedAt.getTime() > 5_000
      ) {
        this.logger.warn(
          `Clamped future LiveKit webhook timestamp for ${event.event ?? 'unknown'} (${event.id ?? 'no-id'}).`,
        );
      }
    }
    return receivedAt;
  }

  private async liveKitMemberFromEvent(
    event: LiveKitWebhookEvent,
    requireEligibleMembership = false,
  ): Promise<{
    id: string;
    branchId: string;
  } | null> {
    const userId = event.participant?.identity;
    if (!userId) return null;
    if (userId.startsWith('preview:')) return null;

    const metadata = this.parseParticipantMetadata(event.participant?.metadata);
    if (metadata?.mode === 'preview') return null;

    const user = await this.prisma.user.findUnique({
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

    if (!user || user.role !== Role.MEMBER) return null;
    const roomName = event.room?.name;
    if (!roomName || !user.branchId || user.branchId !== roomName) return null;

    if (requireEligibleMembership) {
      const now = new Date();
      const startDate = user.startDate ? startOfSeoulDay(user.startDate) : null;
      const membershipEnd = user.membershipEnd
        ? startOfSeoulDay(user.membershipEnd)
        : null;
      if (
        !user.isActive ||
        user.memberStatus !== MemberStatus.ACTIVE ||
        !startDate ||
        startDate > now ||
        !membershipEnd ||
        membershipEnd <= now
      ) {
        return null;
      }
    }

    return {
      id: user.id,
      branchId: user.branchId,
    };
  }

  private parseParticipantMetadata(
    metadata?: string,
  ): { mode?: string } | null {
    if (!metadata) return null;
    try {
      return JSON.parse(metadata) as { mode?: string };
    } catch {
      return null;
    }
  }
}
