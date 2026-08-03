import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  CamAlertStatus,
  Prisma,
  Role,
  StudyTransitionSource,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { startOfSeoulDay } from '../../../libs/seoul-time';
import { EventsGateway } from '../../realtime/events.gateway';
import { LiveKitCameraBindingService } from './livekit-camera-binding.service';
import {
  LIVEKIT_RECONCILIATION_ALERT_PREFIX,
  LIVEKIT_RECONCILIATION_PUBLIC_ALERT_TYPE,
  liveKitReconciliationAlertType,
} from '../domain/livekit-reconciliation.constants';

const DAILY_WORK_ROOM_SLOT = 0;
const LIVEKIT_TRACK_TYPE_VIDEO = 1;
const LIVEKIT_TRACK_SOURCE_CAMERA = 1;
const MISSING_CONFIRMATION_MS = 60_000;
const MAX_MISSING_OBSERVATION_GAP_MS = 90_000;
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
  removeParticipant: (
    room: string,
    identity: string,
    options?: { revokeTokenTs?: bigint },
  ) => Promise<void>;
};

type StudyBinding = {
  userId: string;
  openUserKey: string | null;
  liveKitRoomSid: string | null;
  liveKitParticipantSid: string | null;
  liveKitCameraTrackSid: string | null;
  intervals: {
    source: StudyTransitionSource;
  }[];
};

type ReconciliationAlert = {
  id: string;
  alertType: string;
  status: CamAlertStatus;
  slot: number | null;
  detectedAt: Date;
  duration: number;
};

type ReconciliationSession = {
  id: string;
  userId: string;
  alertCount: number;
  leftAt: Date | null;
  liveKitRoomSid: string;
  liveKitParticipantSid: string;
  liveKitCameraTrackSid: string | null;
  liveKitBindingAt: Date | null;
  user: {
    id: string;
    name: string;
    branchId: string;
    role: Role;
    isActive: boolean;
    startDate: Date | null;
    membershipEnd: Date | null;
  };
  alerts: ReconciliationAlert[];
};

class ReconciliationPromotionRaceError extends Error {}

@Injectable()
export class LiveKitReconciliationService {
  private readonly logger = new Logger(LiveKitReconciliationService.name);
  private running = false;
  private warnedAboutMissingConfiguration = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
    private readonly cameraBindings: LiveKitCameraBindingService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  public async reconcileActiveCameraBindings(): Promise<void> {
    if (this.running) {
      this.logger.warn('Skipping overlapping LiveKit reconciliation tick.');
      return;
    }

    this.running = true;
    try {
      await this.reconcile();
    } catch (error) {
      this.logger.error(
        `LiveKit reconciliation failed: ${this.errorMessage(error)}`,
      );
    } finally {
      this.running = false;
    }
  }

  private async reconcile(): Promise<void> {
    const rawSessions = await this.prisma.camSession.findMany({
      where: {
        slot: DAILY_WORK_ROOM_SLOT,
        liveKitRoomSid: { not: null },
        liveKitParticipantSid: { not: null },
      },
      select: {
        id: true,
        userId: true,
        alertCount: true,
        leftAt: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        liveKitBindingAt: true,
        user: {
          select: {
            id: true,
            name: true,
            branchId: true,
            role: true,
            isActive: true,
            startDate: true,
            membershipEnd: true,
          },
        },
        alerts: {
          where: {
            alertType: {
              startsWith: LIVEKIT_RECONCILIATION_ALERT_PREFIX,
            },
            OR: [
              { status: CamAlertStatus.OPEN },
              {
                status: CamAlertStatus.ACKNOWLEDGED,
                returnedAt: null,
              },
            ],
          },
          select: {
            id: true,
            alertType: true,
            status: true,
            slot: true,
            detectedAt: true,
            duration: true,
          },
          orderBy: { detectedAt: 'desc' },
        },
      },
    });

    const sessions = rawSessions.filter(
      (session): session is ReconciliationSession =>
        Boolean(
          session.liveKitRoomSid &&
          session.liveKitParticipantSid &&
          session.user.branchId,
        ),
    );
    if (sessions.length === 0) return;

    const eligibilityAt = this.liveKitTimestamp(new Date());
    const eligibleSessions: ReconciliationSession[] = [];
    const ineligibleSessions: {
      session: ReconciliationSession;
      leftAt: Date;
      bindingAt: Date;
    }[] = [];
    for (const session of sessions) {
      if (this.isEligibleMember(session.user, eligibilityAt)) {
        eligibleSessions.push(session);
        continue;
      }

      try {
        const deactivated =
          await this.cameraBindings.deactivateIneligibleReconciledCameraBinding(
            {
              sessionId: session.id,
              expectedLeftAt: session.leftAt,
              expectedBindingAt: session.liveKitBindingAt,
              expectedTrackSid: session.liveKitCameraTrackSid,
              userId: session.userId,
              branchId: session.user.branchId,
              roomSid: session.liveKitRoomSid,
              participantSid: session.liveKitParticipantSid,
              occurredAt: eligibilityAt,
            },
          );
        if (deactivated) {
          ineligibleSessions.push({
            session,
            leftAt: deactivated.leftAt,
            bindingAt: deactivated.bindingAt,
          });
        }
      } catch (error) {
        this.logger.error(
          `Could not deactivate ineligible camera session ${session.id}: ${this.errorMessage(error)}`,
        );
      }
    }

    const client = await this.createLiveKitClient();
    if (client) {
      for (const ineligible of ineligibleSessions) {
        await this.evictIneligibleParticipant(client, ineligible);
      }
    }
    if (eligibleSessions.length === 0) return;
    if (!client) return;

    const roomNames = [
      ...new Set(eligibleSessions.map((session) => session.user.branchId)),
    ];

    let rooms: LiveKitRoomSnapshot[];
    try {
      rooms = await client.listRooms(roomNames);
    } catch (error) {
      // A provider failure is never evidence that a student disconnected.
      this.logger.error(
        `Could not list LiveKit rooms; no bindings changed: ${this.errorMessage(error)}`,
      );
      return;
    }

    const roomByName = new Map(rooms.map((room) => [room.name, room]));
    const participantsByRoom = await this.loadParticipantsByRoom(
      client,
      roomNames,
      roomByName,
    );
    const studyBindingByTrack = await this.loadStudyBindings(eligibleSessions);

    // Missing bindings are exceptional and normally very few. Sequential
    // handling keeps a provider outage or mass disconnect from creating a
    // sudden database write burst.
    for (const session of eligibleSessions) {
      const now = this.liveKitTimestamp(new Date());
      const roomName = session.user.branchId;
      const participants = participantsByRoom.get(roomName);
      if (participants === undefined) continue;

      const room = roomByName.get(roomName);
      const roomMatches = room?.sid === session.liveKitRoomSid;
      const identityParticipants = participants.filter(
        (candidate) => candidate.identity === session.userId,
      );

      if (room && !roomMatches) {
        if (identityParticipants.length > 1) {
          this.logger.warn(
            `Skipped ambiguous LiveKit participants while switching room generation for camera session ${session.id}.`,
          );
          continue;
        }

        const nextParticipant = identityParticipants[0];
        const nextCameraTracks =
          nextParticipant?.tracks.filter((track) =>
            this.isActiveCameraTrack(track),
          ) ?? [];
        if (nextCameraTracks.length > 1) {
          this.logger.warn(
            `Skipped ambiguous LiveKit tracks while switching room generation for camera session ${session.id}.`,
          );
          continue;
        }

        const nextCameraTrack = nextCameraTracks[0];
        if (nextParticipant && nextCameraTrack) {
          try {
            const activatedAt =
              await this.cameraBindings.switchReconciledRoomBinding({
                sessionId: session.id,
                expectedLeftAt: session.leftAt,
                expectedBindingAt: session.liveKitBindingAt,
                userId: session.userId,
                branchId: session.user.branchId,
                previousRoomSid: session.liveKitRoomSid,
                nextRoomSid: room.sid,
                previousParticipantSid: session.liveKitParticipantSid,
                nextParticipantSid: nextParticipant.sid,
                previousTrackSid: session.liveKitCameraTrackSid,
                nextTrackSid: nextCameraTrack.sid,
                occurredAt: now,
              });
            if (activatedAt) {
              await this.resolveRecoveredIncidents(
                session,
                activatedAt,
                nextParticipant.sid,
                nextCameraTrack.sid,
                activatedAt,
                room.sid,
              );
            }
          } catch (error) {
            this.logger.error(
              `Could not switch LiveKit room generation for camera session ${session.id}: ${this.errorMessage(error)}`,
            );
          }
          continue;
        }
      }

      const sameRoomIdentityParticipants = roomMatches
        ? identityParticipants
        : [];
      const participant = roomMatches
        ? sameRoomIdentityParticipants.find(
            (candidate) => candidate.sid === session.liveKitParticipantSid,
          )
        : undefined;
      if (!participant && sameRoomIdentityParticipants.length > 1) {
        this.logger.warn(
          `Skipped ambiguous LiveKit participants for camera session ${session.id}.`,
        );
        continue;
      }
      const replacementParticipant = participant
        ? undefined
        : sameRoomIdentityParticipants[0];
      const replacementParticipantTracks =
        replacementParticipant?.tracks.filter((track) =>
          this.isActiveCameraTrack(track),
        ) ?? [];
      if (replacementParticipantTracks.length > 1) {
        this.logger.warn(
          `Skipped ambiguous LiveKit tracks for replacement participant on camera session ${session.id}.`,
        );
        continue;
      }
      const replacementParticipantTrack = replacementParticipantTracks[0];
      if (replacementParticipant && replacementParticipantTrack) {
        try {
          const activatedAt =
            await this.cameraBindings.switchReconciledParticipantBinding({
              sessionId: session.id,
              expectedLeftAt: session.leftAt,
              expectedBindingAt: session.liveKitBindingAt,
              userId: session.userId,
              branchId: session.user.branchId,
              roomSid: session.liveKitRoomSid,
              previousParticipantSid: session.liveKitParticipantSid,
              nextParticipantSid: replacementParticipant.sid,
              previousTrackSid: session.liveKitCameraTrackSid,
              nextTrackSid: replacementParticipantTrack.sid,
              occurredAt: now,
            });
          if (activatedAt) {
            await this.resolveRecoveredIncidents(
              session,
              activatedAt,
              replacementParticipant.sid,
              replacementParticipantTrack.sid,
              activatedAt,
            );
          }
        } catch (error) {
          this.logger.error(
            `Could not switch LiveKit participant for camera session ${session.id}: ${this.errorMessage(error)}`,
          );
        }
        continue;
      }
      const cameraTracks =
        participant?.tracks.filter((track) =>
          this.isActiveCameraTrack(track),
        ) ?? [];
      if (!session.liveKitCameraTrackSid) {
        if (cameraTracks.length > 1) {
          this.logger.warn(
            `Skipped ambiguous LiveKit camera tracks for unbound session ${session.id}.`,
          );
          continue;
        }
        const activeTrack = cameraTracks[0];
        if (activeTrack) {
          try {
            const activatedAt =
              await this.cameraBindings.adoptReconciledCameraTrack({
                sessionId: session.id,
                expectedLeftAt: session.leftAt,
                expectedBindingAt: session.liveKitBindingAt,
                userId: session.userId,
                branchId: session.user.branchId,
                roomSid: session.liveKitRoomSid,
                participantSid: session.liveKitParticipantSid,
                trackSid: activeTrack.sid,
                occurredAt: now,
              });
            if (activatedAt) {
              await this.resolveRecoveredIncidents(
                session,
                activatedAt,
                session.liveKitParticipantSid,
                activeTrack.sid,
                activatedAt,
              );
            }
          } catch (error) {
            this.logger.error(
              `Could not adopt camera track for session ${session.id}: ${this.errorMessage(error)}`,
            );
          }
        }
        continue;
      }

      const exactTrack = cameraTracks.find(
        (track) => track.sid === session.liveKitCameraTrackSid,
      );

      try {
        if (exactTrack) {
          const studyBinding = studyBindingByTrack.get(
            session.liveKitCameraTrackSid,
          );
          let activeBindingAt = session.liveKitBindingAt;
          let returnedAt = now;
          if (
            session.leftAt ||
            !this.isExactStudyBinding(session, studyBinding)
          ) {
            const restoredAt =
              await this.cameraBindings.restoreReconciledCameraBinding({
                sessionId: session.id,
                expectedLeftAt: session.leftAt,
                expectedBindingAt: session.liveKitBindingAt,
                userId: session.userId,
                branchId: session.user.branchId,
                roomSid: session.liveKitRoomSid,
                participantSid: session.liveKitParticipantSid,
                trackSid: session.liveKitCameraTrackSid,
                occurredAt: now,
              });
            if (!restoredAt) continue;
            activeBindingAt = restoredAt;
            returnedAt = restoredAt;
          }
          await this.resolveRecoveredIncidents(
            session,
            returnedAt,
            session.liveKitParticipantSid,
            session.liveKitCameraTrackSid,
            activeBindingAt,
          );
          continue;
        }

        const replacementTracks = cameraTracks.filter(
          (track) => track.sid !== session.liveKitCameraTrackSid,
        );
        if (replacementTracks.length > 1) {
          this.logger.warn(
            `Skipped ambiguous LiveKit replacement tracks for camera session ${session.id}.`,
          );
          continue;
        }
        const replacementTrack = replacementTracks[0];
        if (replacementTrack) {
          const activatedAt =
            await this.cameraBindings.switchReconciledCameraTrack({
              sessionId: session.id,
              expectedLeftAt: session.leftAt,
              expectedBindingAt: session.liveKitBindingAt,
              userId: session.userId,
              branchId: session.user.branchId,
              roomSid: session.liveKitRoomSid,
              participantSid: session.liveKitParticipantSid,
              previousTrackSid: session.liveKitCameraTrackSid,
              nextTrackSid: replacementTrack.sid,
              occurredAt: now,
            });
          if (activatedAt) {
            await this.resolveRecoveredIncidents(
              session,
              activatedAt,
              session.liveKitParticipantSid,
              replacementTrack.sid,
              activatedAt,
            );
          }
          continue;
        }

        await this.handleMissingBinding(session, now);
      } catch (error) {
        this.logger.error(
          `Could not reconcile camera session ${session.id}: ${this.errorMessage(error)}`,
        );
      }
    }
  }

  private async createLiveKitClient(): Promise<LiveKitRoomService | null> {
    const host = process.env.LIVEKIT_URL;
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;

    if (!host || !apiKey || !apiSecret) {
      if (!this.warnedAboutMissingConfiguration) {
        this.logger.warn(
          'LiveKit reconciliation is disabled because its configuration is incomplete.',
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

  private async evictIneligibleParticipant(
    client: LiveKitRoomService,
    input: {
      session: ReconciliationSession;
      leftAt: Date;
      bindingAt: Date;
    },
  ): Promise<void> {
    const { session } = input;
    const removedAt = this.liveKitTimestamp(new Date());

    try {
      await client.removeParticipant(session.user.branchId, session.userId, {
        // LiveKit revokes tokens whose nbf is strictly before this value.
        // Adding one second also covers tokens minted in the current second.
        revokeTokenTs: BigInt(Math.floor(removedAt.getTime() / 1000) + 1),
      });
    } catch (removeError) {
      this.logger.error(
        `Could not evict ineligible LiveKit participant ${session.userId}; retrying next tick: ${this.errorMessage(removeError)}`,
      );
      return;
    }

    try {
      const cleared =
        await this.cameraBindings.clearIneligibleReconciledParticipantBinding({
          sessionId: session.id,
          expectedLeftAt: input.leftAt,
          expectedBindingAt: input.bindingAt,
          userId: session.userId,
          roomSid: session.liveKitRoomSid,
          participantSid: session.liveKitParticipantSid,
          occurredAt: removedAt,
        });
      if (!cleared) {
        this.logger.warn(
          `Ineligible participant ${session.userId} was evicted, but its local binding changed before cleanup.`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Ineligible participant ${session.userId} was evicted, but local cleanup failed: ${this.errorMessage(error)}`,
      );
    }
  }

  private async loadParticipantsByRoom(
    client: LiveKitRoomService,
    roomNames: string[],
    roomByName: Map<string, LiveKitRoomSnapshot>,
  ): Promise<Map<string, LiveKitParticipantSnapshot[] | undefined>> {
    const snapshots = new Map<
      string,
      LiveKitParticipantSnapshot[] | undefined
    >();
    const activeRoomNames = roomNames.filter((name) => roomByName.has(name));

    // A room omitted by a successful listRooms response is authoritatively
    // absent. A listParticipants error is different and must be skipped.
    for (const roomName of roomNames) {
      if (!roomByName.has(roomName)) snapshots.set(roomName, []);
    }

    const results = await Promise.allSettled(
      activeRoomNames.map(async (roomName) => ({
        roomName,
        participants: await client.listParticipants(roomName),
      })),
    );

    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      const roomName = activeRoomNames[index];
      if (result.status === 'fulfilled') {
        snapshots.set(roomName, result.value.participants);
      } else {
        this.logger.error(
          `Could not list participants for LiveKit room ${roomName}; no bindings changed for that room: ${this.errorMessage(result.reason)}`,
        );
        snapshots.set(roomName, undefined);
      }
    }

    return snapshots;
  }

  private async loadStudyBindings(
    sessions: ReconciliationSession[],
  ): Promise<Map<string, StudyBinding>> {
    const trackSids = sessions
      .map((session) => session.liveKitCameraTrackSid)
      .filter((trackSid): trackSid is string => Boolean(trackSid));
    const bindings = await this.prisma.studySession.findMany({
      where: {
        endedAt: null,
        liveKitCameraTrackSid: { in: trackSids },
      },
      select: {
        userId: true,
        openUserKey: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        intervals: {
          where: {
            endedAt: null,
            openSessionKey: { not: null },
          },
          select: {
            source: true,
          },
        },
      },
    });

    return new Map(
      bindings
        .filter(
          (
            binding,
          ): binding is StudyBinding & {
            liveKitCameraTrackSid: string;
          } => Boolean(binding.liveKitCameraTrackSid),
        )
        .map((binding) => [binding.liveKitCameraTrackSid, binding]),
    );
  }

  private async handleMissingBinding(
    session: ReconciliationSession & { liveKitCameraTrackSid: string },
    now: Date,
  ): Promise<void> {
    const alertType = liveKitReconciliationAlertType(
      session.liveKitCameraTrackSid,
    );
    let incident = session.alerts.find(
      (alert) => alert.alertType === alertType,
    );

    if (!incident) {
      if (session.leftAt) return;
      const created = await this.createMissingIncident(session, alertType, now);
      if (!created) return;
      return;
    }

    if (incident.slot !== null) {
      await this.cameraBindings.pauseReconciledCameraBinding({
        sessionId: session.id,
        expectedLeftAt: session.leftAt,
        expectedBindingAt: session.liveKitBindingAt,
        userId: session.userId,
        branchId: session.user.branchId,
        roomSid: session.liveKitRoomSid,
        participantSid: session.liveKitParticipantSid,
        trackSid: session.liveKitCameraTrackSid,
        occurredAt: incident.detectedAt,
      });
      return;
    }

    const lastObservedAt = new Date(
      incident.detectedAt.getTime() + incident.duration * 1000,
    );
    if (
      now.getTime() - lastObservedAt.getTime() >
      MAX_MISSING_OBSERVATION_GAP_MS
    ) {
      await this.resetMissingObservation(incident, now);
      return;
    }

    const duration = Math.floor(
      (now.getTime() - incident.detectedAt.getTime()) / 1000,
    );
    if (duration * 1000 < MISSING_CONFIRMATION_MS) {
      await this.recordMissingObservation(incident, duration);
      return;
    }

    const paused = await this.cameraBindings.pauseReconciledCameraBinding({
      sessionId: session.id,
      expectedLeftAt: session.leftAt,
      expectedBindingAt: session.liveKitBindingAt,
      userId: session.userId,
      branchId: session.user.branchId,
      roomSid: session.liveKitRoomSid,
      participantSid: session.liveKitParticipantSid,
      trackSid: session.liveKitCameraTrackSid,
      occurredAt: incident.detectedAt,
    });
    if (!paused) return;

    const confirmed = await this.confirmMissingIncident(
      session,
      incident,
      duration,
    );
    if (!confirmed) return;
    incident = confirmed.alert;
    this.emitAlert(session, incident, confirmed.alertCount);
  }

  private async createMissingIncident(
    session: ReconciliationSession,
    alertType: string,
    detectedAt: Date,
  ): Promise<ReconciliationAlert | null> {
    return await this.prisma.$transaction(
      async (tx) => {
        const current = await tx.camSession.findUnique({
          where: { id: session.id },
          select: {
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
          current.userId !== session.userId ||
          current.slot !== DAILY_WORK_ROOM_SLOT ||
          current.leftAt ||
          current.liveKitRoomSid !== session.liveKitRoomSid ||
          current.liveKitParticipantSid !== session.liveKitParticipantSid ||
          current.liveKitCameraTrackSid !== session.liveKitCameraTrackSid ||
          current.liveKitBindingAt?.getTime() !==
            session.liveKitBindingAt?.getTime()
        ) {
          return null;
        }

        const existing = await tx.camAlert.findFirst({
          where: {
            camSessionId: session.id,
            alertType,
            status: CamAlertStatus.OPEN,
          },
          select: {
            id: true,
            alertType: true,
            status: true,
            slot: true,
            detectedAt: true,
            duration: true,
          },
          orderBy: { detectedAt: 'desc' },
        });
        if (existing) return null;

        const alert = await tx.camAlert.create({
          data: {
            camSessionId: session.id,
            alertType,
            status: CamAlertStatus.OPEN,
            slot: null,
            detectedAt,
          },
          select: {
            id: true,
            alertType: true,
            status: true,
            slot: true,
            detectedAt: true,
            duration: true,
          },
        });

        return alert;
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    );
  }

  private async confirmMissingIncident(
    session: ReconciliationSession,
    incident: ReconciliationAlert,
    duration: number,
  ): Promise<{
    alert: ReconciliationAlert;
    alertCount: number;
  } | null> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const updatedSession = await tx.camSession.updateMany({
            where: {
              id: session.id,
              userId: session.userId,
              slot: DAILY_WORK_ROOM_SLOT,
              leftAt: incident.detectedAt,
              liveKitRoomSid: session.liveKitRoomSid,
              liveKitParticipantSid: session.liveKitParticipantSid,
              liveKitCameraTrackSid: session.liveKitCameraTrackSid,
              liveKitBindingAt: session.liveKitBindingAt,
            },
            data: { alertCount: { increment: 1 } },
          });
          if (updatedSession.count === 0) return null;

          const confirmed = await tx.camAlert.updateMany({
            where: {
              id: incident.id,
              camSessionId: session.id,
              alertType: incident.alertType,
              status: CamAlertStatus.OPEN,
              slot: null,
              detectedAt: incident.detectedAt,
              duration: incident.duration,
            },
            data: {
              slot: DAILY_WORK_ROOM_SLOT,
              duration,
            },
          });
          if (confirmed.count === 0) {
            throw new ReconciliationPromotionRaceError();
          }

          const alert = await tx.camAlert.findUnique({
            where: { id: incident.id },
            select: {
              id: true,
              alertType: true,
              status: true,
              slot: true,
              detectedAt: true,
              duration: true,
            },
          });
          const currentSession = await tx.camSession.findUnique({
            where: { id: session.id },
            select: { alertCount: true },
          });
          if (!alert || !currentSession) {
            throw new ReconciliationPromotionRaceError();
          }

          return {
            alert,
            alertCount: currentSession.alertCount,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        },
      );
    } catch (error) {
      if (error instanceof ReconciliationPromotionRaceError) return null;
      throw error;
    }
  }

  private async recordMissingObservation(
    incident: ReconciliationAlert,
    duration: number,
  ): Promise<void> {
    await this.prisma.camAlert.updateMany({
      where: {
        id: incident.id,
        status: CamAlertStatus.OPEN,
        slot: null,
        detectedAt: incident.detectedAt,
        duration: incident.duration,
      },
      data: {
        duration: Math.max(incident.duration, duration),
      },
    });
  }

  private async resetMissingObservation(
    incident: ReconciliationAlert,
    detectedAt: Date,
  ): Promise<void> {
    await this.prisma.camAlert.updateMany({
      where: {
        id: incident.id,
        status: CamAlertStatus.OPEN,
        slot: null,
        detectedAt: incident.detectedAt,
        duration: incident.duration,
      },
      data: {
        detectedAt,
        duration: 0,
      },
    });
  }

  private async resolveRecoveredIncidents(
    session: ReconciliationSession,
    returnedAt: Date,
    participantSid: string,
    trackSid: string,
    expectedBindingAt: Date | null,
    roomSid: string = session.liveKitRoomSid,
  ): Promise<void> {
    await this.cameraBindings.resolveReconciledCameraAlerts({
      sessionId: session.id,
      userId: session.userId,
      userName: session.user.name,
      branchId: session.user.branchId,
      roomSid,
      participantSid,
      trackSid,
      expectedBindingAt,
      returnedAt,
    });
  }

  private emitAlert(
    session: ReconciliationSession,
    alert: ReconciliationAlert,
    alertCount: number,
  ): void {
    this.events.emitToManagers(
      'cam:alert',
      {
        id: alert.id,
        userId: session.userId,
        userName: session.user.name,
        branchId: session.user.branchId,
        slot: alert.slot ?? DAILY_WORK_ROOM_SLOT,
        alertType: LIVEKIT_RECONCILIATION_PUBLIC_ALERT_TYPE,
        status: alert.status,
        duration: alert.duration,
        detectedAt: alert.detectedAt,
        alertCount,
      },
      session.user.branchId,
    );
  }

  private isActiveCameraTrack(track: LiveKitTrackSnapshot): boolean {
    return (
      track.type === LIVEKIT_TRACK_TYPE_VIDEO &&
      track.source === LIVEKIT_TRACK_SOURCE_CAMERA &&
      track.muted === false
    );
  }

  private isExactStudyBinding(
    session: ReconciliationSession,
    binding: StudyBinding | undefined,
  ): boolean {
    return Boolean(
      binding &&
      binding.userId === session.userId &&
      binding.openUserKey === session.userId &&
      binding.liveKitRoomSid === session.liveKitRoomSid &&
      binding.liveKitParticipantSid === session.liveKitParticipantSid &&
      binding.liveKitCameraTrackSid === session.liveKitCameraTrackSid &&
      binding.intervals.some(
        (interval) => interval.source !== StudyTransitionSource.SYSTEM,
      ),
    );
  }

  private liveKitTimestamp(value: Date): Date {
    return new Date(Math.floor(value.getTime() / 1000) * 1000);
  }

  private isEligibleMember(
    member: ReconciliationSession['user'],
    occurredAt: Date,
  ): boolean {
    const startDate = member.startDate
      ? startOfSeoulDay(member.startDate)
      : null;
    const membershipEnd = member.membershipEnd
      ? startOfSeoulDay(member.membershipEnd)
      : null;

    return Boolean(
      member.role === Role.MEMBER &&
      member.isActive &&
      startDate &&
      startDate <= occurredAt &&
      membershipEnd &&
      membershipEnd > occurredAt,
    );
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    try {
      return JSON.stringify(error) ?? 'Unknown LiveKit error';
    } catch {
      return 'Unknown LiveKit error';
    }
  }
}
