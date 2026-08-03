import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import {
  type CamSession,
  MemberStatus,
  Prisma,
  Role,
  StudyTransitionSource,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { EventsGateway } from '../../realtime/events.gateway';
import { isMemberEligibleAt } from '../../membership/domain/member-eligibility';

const DAILY_WORK_ROOM_SLOT = 0;

@Injectable()
export class LiveKitCameraPresenceService implements OnApplicationBootstrap {
  private readonly logger = new Logger(LiveKitCameraPresenceService.name);
  private readonly presenceUpdates = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
  ) {}

  public async onApplicationBootstrap(): Promise<void> {
    const referenceAt = new Date();
    const { workingGenerations, inconsistentBindings } =
      await this.loadAuthoritativeWorkingGenerations(referenceAt);

    this.events.restoreWorkingGenerations(workingGenerations);
    this.logger.log(
      `Restored ${workingGenerations.size} active camera presence generation(s).`,
    );
    if (inconsistentBindings > 0) {
      this.logger.warn(
        `Skipped ${inconsistentBindings} inconsistent active camera binding(s) during presence restoration.`,
      );
    }
  }

  public async emitCameraJoinIfActive(
    session: CamSession,
    branchId: string | null,
  ): Promise<void> {
    await this.runPresenceUpdate(session.userId, async () => {
      if (!session.liveKitCameraTrackSid) return;

      const activeSession = await this.prisma.camSession.findFirst({
        where: {
          id: session.id,
          userId: session.userId,
          slot: DAILY_WORK_ROOM_SLOT,
          leftAt: null,
          liveKitRoomSid: session.liveKitRoomSid,
          liveKitParticipantSid: session.liveKitParticipantSid,
          liveKitCameraTrackSid: session.liveKitCameraTrackSid,
          liveKitBindingAt: session.liveKitBindingAt,
          user: {
            role: Role.MEMBER,
            isActive: true,
            memberStatus: MemberStatus.ACTIVE,
          },
        },
      });
      if (!activeSession) return;

      this.events.markWorking(
        activeSession.userId,
        activeSession.liveKitCameraTrackSid,
      );
      const publicSession = this.withoutInternalAlertCount(activeSession);
      this.events.emitToManagers('cam:join', publicSession, branchId);
      this.events.emitToBranchMembers('cam:join', publicSession, branchId);
    });
  }

  public async emitCameraLeaveIfInactive(
    userId: string,
    branchId: string | null,
    closedTrackSid: string | null,
  ): Promise<void> {
    await this.runPresenceUpdate(userId, async () => {
      const { workingGenerations } =
        await this.loadAuthoritativeWorkingGenerations(new Date(), userId);
      const activeTrackSid = workingGenerations.get(userId);
      if (activeTrackSid) {
        this.events.markWorking(userId, activeTrackSid);
        return;
      }

      this.emitCameraLeave(userId, branchId, closedTrackSid);
    });
  }

  private async loadAuthoritativeWorkingGenerations(
    referenceAt: Date,
    userId?: string,
  ): Promise<{
    workingGenerations: Map<string, string>;
    inconsistentBindings: number;
  }> {
    const { cameraBindings, studyBindings } = await this.prisma.$transaction(
      async (tx) => {
        const cameraBindings = await tx.camSession.findMany({
          where: {
            ...(userId ? { userId } : {}),
            slot: DAILY_WORK_ROOM_SLOT,
            leftAt: null,
            liveKitRoomSid: { not: null },
            liveKitParticipantSid: { not: null },
            liveKitCameraTrackSid: { not: null },
            liveKitBindingAt: { not: null },
          },
          select: {
            id: true,
            userId: true,
            joinedAt: true,
            updatedAt: true,
            liveKitRoomSid: true,
            liveKitParticipantSid: true,
            liveKitCameraTrackSid: true,
            liveKitBindingAt: true,
            user: {
              select: {
                role: true,
                isActive: true,
                memberStatus: true,
                startDate: true,
                membershipEnd: true,
              },
            },
          },
          orderBy: [
            { liveKitBindingAt: 'desc' },
            { updatedAt: 'desc' },
            { joinedAt: 'desc' },
            { id: 'asc' },
          ],
        });
        const studyBindings = await tx.studySession.findMany({
          where: {
            ...(userId ? { userId } : {}),
            endedAt: null,
            openUserKey: { not: null },
            liveKitRoomSid: { not: null },
            liveKitParticipantSid: { not: null },
            liveKitCameraTrackSid: { not: null },
            intervals: {
              some: {
                endedAt: null,
                openSessionKey: { not: null },
                source: { not: StudyTransitionSource.SYSTEM },
              },
            },
          },
          select: {
            userId: true,
            openUserKey: true,
            liveKitRoomSid: true,
            liveKitParticipantSid: true,
            liveKitCameraTrackSid: true,
          },
        });
        return { cameraBindings, studyBindings };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const studyByUser = new Map(
      studyBindings
        .filter((binding) => binding.openUserKey === binding.userId)
        .map((binding) => [binding.userId, binding]),
    );
    const workingGenerations = new Map<string, string>();
    let inconsistentBindings = 0;

    for (const binding of cameraBindings) {
      if (!isMemberEligibleAt(binding.user, referenceAt)) continue;

      const study = studyByUser.get(binding.userId);
      const cameraTrackSid = binding.liveKitCameraTrackSid;
      if (
        !study ||
        study.openUserKey !== binding.userId ||
        study.liveKitRoomSid !== binding.liveKitRoomSid ||
        study.liveKitParticipantSid !== binding.liveKitParticipantSid ||
        study.liveKitCameraTrackSid !== cameraTrackSid ||
        !cameraTrackSid
      ) {
        inconsistentBindings += 1;
        continue;
      }

      if (!workingGenerations.has(binding.userId)) {
        workingGenerations.set(binding.userId, cameraTrackSid);
      }
    }

    return { workingGenerations, inconsistentBindings };
  }

  private emitCameraLeave(
    userId: string,
    branchId: string | null,
    closedTrackSid: string | null,
  ): void {
    if (!this.events.markNotWorking(userId, closedTrackSid)) return;
    const payload = {
      userId,
      slot: DAILY_WORK_ROOM_SLOT,
    };
    this.events.emitToManagers('cam:leave', payload, branchId);
    this.events.emitToBranchMembers('cam:leave', payload, branchId);
  }

  private async runPresenceUpdate(
    userId: string,
    operation: () => Promise<void>,
  ): Promise<void> {
    const previous = this.presenceUpdates.get(userId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    this.presenceUpdates.set(userId, current);

    try {
      await current;
    } finally {
      if (this.presenceUpdates.get(userId) === current) {
        this.presenceUpdates.delete(userId);
      }
    }
  }

  private withoutInternalAlertCount<T extends { alertCount: number }>(
    session: T,
  ): Omit<T, 'alertCount'> {
    const { alertCount: _alertCount, ...publicSession } = session;
    return publicSession;
  }
}
