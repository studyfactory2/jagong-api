import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import {
  AttendanceStatus,
  CamAlertStatus,
  Prisma,
  Role,
  StudySessionEndReason,
} from '@prisma/client';
import type { IncomingHttpHeaders } from 'http';
import { PrismaService } from '../../database/prisma.service';
import {
  AlertInput,
  CamTokenInput,
  GetActiveAlertsInput,
  GetSessionsInput,
  WarnStudentInput,
} from '../../libs/dto/cam-session/cam-session.input';
import {
  CamSessionDto,
  CamAlertDto,
  ActiveCamAlertDto,
  CamWarningDto,
  CamTokenDto,
  CamRoomMemberDto,
} from '../../libs/dto/cam-session/cam-session';
import { seoulDateOnly, startOfSeoulDay } from '../../libs/seoul-time';
import { EventsGateway } from '../realtime/events.gateway';
import type { JwtPayload } from '../../libs/dto/user/user';
import {
  assertManagerCanAccessBranch,
  managerBranchScope,
} from '../auth/branch-scope';
import { StudyTimeService } from '../study-time/study-time.service';

const ALLOWED_ALERT_TYPES = [
  'FACE_MISSING',
  'CAMERA_OFF',
  'AWAY',
  'LOOKING_AWAY',
  'MULTIPLE_PEOPLE',
] as const;

const DAILY_WORK_ROOM_SLOT = 0;
const LIVEKIT_TRACK_TYPE_VIDEO = 1;
const LIVEKIT_TRACK_SOURCE_CAMERA = 1;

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
export class CamSessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
    private readonly studyTime: StudyTimeService,
  ) {}

  // Store the current Seoul calendar date as UTC midnight for @db.Date fields.
  private today(): Date {
    return seoulDateOnly();
  }

  // ════════════ USER (student) ════════════

  public async handleLiveKitWebhook(
    rawBody: string,
    headers: IncomingHttpHeaders,
  ) {
    console.log('handle livekit webhook');
    const event = await this.verifyLiveKitWebhook(rawBody, headers);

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

  // Compatibility endpoint for deployed clients. LiveKit camera webhooks are
  // the only authority allowed to open presence or study-time state.
  public async join(userId: string, _slot?: number) {
    const session = await this.prisma.camSession.findFirst({
      where: {
        userId,
        slot: DAILY_WORK_ROOM_SLOT,
        OR: [
          { liveKitParticipantSid: { not: null } },
          { liveKitCameraTrackSid: { not: null } },
        ],
      },
      select: {
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        leftAt: true,
      },
      orderBy: { updatedAt: 'desc' },
    });

    return {
      ok: true,
      authoritative: 'livekit_webhook',
      participantBound: Boolean(session?.liveKitParticipantSid),
      cameraActive: Boolean(
        session?.liveKitCameraTrackSid && session.leftAt === null,
      ),
    };
  }

  // The frontend calls this when the active study period changes while the
  // student's all-day camera session is still connected. This keeps attendance
  // correct without asking students to leave/re-enter every period.
  public async syncAttendance(
    userId: string,
    slot?: number,
  ): Promise<CamSessionDto> {
    const date = this.today();
    const session = await this.prisma.camSession.findFirst({
      where: {
        userId,
        slot: DAILY_WORK_ROOM_SLOT,
        leftAt: null,
        liveKitCameraTrackSid: { not: null },
      },
      orderBy: { joinedAt: 'desc' },
    });

    if (!session || session.leftAt || !session.liveKitCameraTrackSid) {
      throw new BadRequestException(
        '작업장 입장 후 출석을 기록할 수 있습니다.',
      );
    }

    await this.markAttendanceIfStudySlot(userId, date, slot);
    return session;
  }

  // Compatibility endpoint. A caller must prove which LiveKit participant it
  // is closing; requests without an exact SID cannot affect current presence.
  public async leave(userId: string, participantSid?: string, _slot?: number) {
    if (!participantSid) {
      return {
        ok: true,
        ignored: true,
        reason: 'missing_participant_sid',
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
        user: { select: { branchId: true } },
      },
    });

    if (
      !session ||
      session.userId !== userId ||
      session.slot !== DAILY_WORK_ROOM_SLOT
    ) {
      return {
        ok: true,
        ignored: true,
        reason: 'stale_or_unknown_participant',
      };
    }

    const occurredAt = new Date();
    const roomSid = session.liveKitRoomSid;
    if (!roomSid) {
      return {
        ok: true,
        ignored: true,
        reason: 'missing_room_binding',
      };
    }

    if (!session.liveKitCameraTrackSid) {
      const cleared = await this.prisma.camSession.updateMany({
        where: {
          userId,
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
        reason: cleared.count === 0 ? 'stale_participant' : 'no_camera_track',
      };
    }

    const closed = await this.closeExactCameraBinding({
      userId,
      branchId: session.user.branchId,
      roomSid,
      participantSid,
      trackSid: session.liveKitCameraTrackSid,
      reason: StudySessionEndReason.USER_LEFT,
      clearParticipant: true,
      occurredAt,
    });

    return {
      ok: true,
      ignored: !closed,
      reason: closed ? undefined : 'stale_camera_binding',
    };
  }

  // The student's browser (MediaPipe) reports a 자리비움 alert.
  // Attendance stays PRESENT — this only notifies the manager (alertCount++).
  public async logAlert(
    userId: string,
    input: AlertInput,
  ): Promise<CamAlertDto> {
    const { slot, alertType, duration } = input;
    if (!ALLOWED_ALERT_TYPES.includes(alertType as never)) {
      throw new BadRequestException('지원하지 않는 카메라 알림 유형입니다.');
    }

    const session = await this.prisma.camSession.findFirst({
      where: {
        userId,
        slot: DAILY_WORK_ROOM_SLOT,
        leftAt: null,
        liveKitCameraTrackSid: { not: null },
      },
      include: {
        user: { select: { id: true, name: true, branchId: true } },
      },
      orderBy: { joinedAt: 'desc' },
    });
    if (!session || session.leftAt || !session.liveKitCameraTrackSid) {
      throw new NotFoundException('참여 중인 세션이 없습니다');
    }

    const existingOpen = await this.prisma.camAlert.findFirst({
      where: {
        camSessionId: session.id,
        alertType,
        status: CamAlertStatus.OPEN,
      },
      orderBy: { detectedAt: 'desc' },
    });

    if (existingOpen) {
      const updatedAlert = await this.prisma.camAlert.update({
        where: { id: existingOpen.id },
        data: {
          slot: slot ?? existingOpen.slot,
          duration: Math.max(existingOpen.duration, duration ?? 0),
        },
      });

      this.events.emitToManagers(
        'cam:alert',
        {
          id: updatedAlert.id,
          userId,
          userName: session.user.name,
          branchId: session.user.branchId,
          slot: updatedAlert.slot ?? DAILY_WORK_ROOM_SLOT,
          alertType,
          status: updatedAlert.status,
          duration: updatedAlert.duration,
          detectedAt: updatedAlert.detectedAt,
          alertCount: session.alertCount,
        },
        session.user.branchId,
      );

      return updatedAlert;
    }

    // Create the alert + bump the session's counter atomically. Repeated
    // MediaPipe reports reuse an OPEN alert above, so the counter stays useful.
    const [alert, updated] = await this.prisma.$transaction([
      this.prisma.camAlert.create({
        data: {
          camSessionId: session.id,
          alertType,
          status: CamAlertStatus.OPEN,
          slot: slot ?? null,
          detectedAt: new Date(),
          duration: duration ?? 0,
        },
      }),
      this.prisma.camSession.update({
        where: { id: session.id },
        data: { alertCount: { increment: 1 } },
      }),
    ]);

    // Push the 자리비움 alert to managers in real time (attendance stays PRESENT).
    this.events.emitToManagers(
      'cam:alert',
      {
        id: alert.id,
        userId,
        userName: session.user.name,
        branchId: session.user.branchId,
        slot: alert.slot ?? DAILY_WORK_ROOM_SLOT,
        alertType,
        status: alert.status,
        duration: alert.duration,
        detectedAt: alert.detectedAt,
        alertCount: updated.alertCount,
      },
      session.user.branchId,
    );

    return alert;
  }

  public async resolveMyAlert(
    userId: string,
    alertType?: string,
  ): Promise<CamAlertDto> {
    const session = await this.prisma.camSession.findFirst({
      where: {
        userId,
        slot: DAILY_WORK_ROOM_SLOT,
        leftAt: null,
        liveKitCameraTrackSid: { not: null },
      },
      include: {
        user: { select: { id: true, name: true, branchId: true } },
      },
      orderBy: { joinedAt: 'desc' },
    });

    if (!session || session.leftAt || !session.liveKitCameraTrackSid) {
      throw new NotFoundException('참여 중인 세션이 없습니다');
    }

    const alert = await this.prisma.camAlert.findFirst({
      where: {
        camSessionId: session.id,
        status: CamAlertStatus.OPEN,
        ...(alertType ? { alertType } : {}),
      },
      orderBy: { detectedAt: 'desc' },
    });

    if (!alert) {
      throw new NotFoundException('복귀 처리할 알림이 없습니다.');
    }

    const updated = await this.prisma.camAlert.update({
      where: { id: alert.id },
      data: {
        status: CamAlertStatus.RETURNED,
        returnedAt: new Date(),
      },
    });

    this.events.emitToManagers(
      'cam:alert-returned',
      {
        id: updated.id,
        userId,
        userName: session.user.name,
        branchId: session.user.branchId,
        slot: updated.slot ?? DAILY_WORK_ROOM_SLOT,
        alertType: updated.alertType,
        status: updated.status,
        returnedAt: updated.returnedAt,
      },
      session.user.branchId,
    );

    return updated;
  }

  // Same-branch member roster for the student group room.
  // Returns minimal public room data only; admin-level profile/payment details
  // stay behind the manager endpoints.
  public async getRoomMembers(userId: string): Promise<CamRoomMemberDto[]> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { branchId: true },
    });

    if (!user?.branchId) {
      throw new BadRequestException(
        '소속 지점이 없어 작업장 목록을 볼 수 없습니다.',
      );
    }

    const [members, liveSessions] = await this.prisma.$transaction([
      this.prisma.user.findMany({
        where: {
          role: Role.MEMBER,
          isActive: true,
          branchId: user.branchId,
        },
        select: {
          id: true,
          name: true,
        },
        orderBy: [{ name: 'asc' }],
      }),
      this.prisma.camSession.findMany({
        where: {
          slot: DAILY_WORK_ROOM_SLOT,
          leftAt: null,
          liveKitCameraTrackSid: { not: null },
          user: {
            role: Role.MEMBER,
            isActive: true,
            branchId: user.branchId,
          },
        },
        select: {
          userId: true,
          joinedAt: true,
        },
      }),
    ]);

    const liveByUser = new Map(
      liveSessions.map((session) => [session.userId, session]),
    );

    return members.map((member) => {
      const live = liveByUser.get(member.id);
      return {
        id: member.id,
        name: member.name,
        isWorking: Boolean(live),
        joinedAt: live?.joinedAt ?? null,
      };
    });
  }

  // ════════════ ADMIN / STAFF (manager) ════════════

  public async issueCamToken(
    userId: string,
    input: CamTokenInput = {},
  ): Promise<CamTokenDto> {
    console.log('issue cam token');

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        role: true,
        branchId: true,
        isActive: true,
        startDate: true,
        membershipEnd: true,
      },
    });

    if (!user || !user.isActive) {
      throw new NotFoundException('사용자를 찾을 수 없습니다.');
    }

    const isAdmin = user.role === Role.ADMIN;
    const isStaff = user.role === Role.STAFF;
    const isManager = isAdmin || isStaff;

    const room = isAdmin ? (input.branchId ?? user.branchId) : user.branchId;
    if (!room) {
      throw new BadRequestException('소속 지점이 없어 입장할 수 없습니다.');
    }

    if (isStaff && input.branchId && input.branchId !== user.branchId) {
      throw new ForbiddenException('담당 지점의 작업장만 확인할 수 있습니다.');
    }

    if (!isManager) {
      const now = new Date();
      const startDate = user.startDate ? startOfSeoulDay(user.startDate) : null;
      const membershipEnd = user.membershipEnd
        ? startOfSeoulDay(user.membershipEnd)
        : null;
      const active =
        startDate && membershipEnd && startDate <= now && membershipEnd > now;
      if (!active) {
        throw new ForbiddenException('이용 시작일부터 입장할 수 있습니다.');
      }
    }

    const isPreview = input.preview === true;
    const identity = isPreview ? `preview:${user.id}:${Date.now()}` : user.id;
    const canPublish = !isManager && !isPreview;
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;
    const url = process.env.LIVEKIT_URL ?? '';

    if (!apiKey || !apiSecret || !url) {
      if (process.env.NODE_ENV === 'production') {
        throw new InternalServerErrorException(
          'LiveKit 설정이 누락되었습니다.',
        );
      }

      console.log(
        'LIVEKIT stub: set LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET to enable real tokens',
      );
      return {
        token: `stub.${identity}.${room}`,
        url,
        room,
        identity,
        canPublish,
      };
    }

    const pkg: string = 'livekit-server-sdk';
    const { AccessToken } = (await import(pkg)) as {
      AccessToken: new (
        apiKey: string,
        apiSecret: string,
        options: {
          identity: string;
          name?: string;
          metadata?: string;
          ttl?: string;
        },
      ) => {
        addGrant: (grant: {
          roomJoin: boolean;
          room: string;
          canPublish: boolean;
          canSubscribe: boolean;
          canPublishData: boolean;
        }) => void;
        toJwt: () => Promise<string>;
      };
    };

    const token = new AccessToken(apiKey, apiSecret, {
      identity,
      name: isPreview ? '작업장 미리보기' : user.name,
      metadata: JSON.stringify({
        role: user.role,
        mode: isPreview ? 'preview' : 'workroom',
        userId: user.id,
      }),
      ttl: isPreview ? '1h' : '15h',
    });

    token.addGrant({
      roomJoin: true,
      room,
      canPublish,
      canSubscribe: true,
      canPublishData: !isPreview,
    });

    return {
      token: await token.toJwt(),
      url,
      room,
      identity,
      canPublish,
    };
  }

  // The monitoring grid: who is currently present in the all-day work room.
  public async getSessions(
    input: GetSessionsInput,
    authUser: JwtPayload,
  ): Promise<CamSessionDto[]> {
    const { date } = input;
    const branchId = managerBranchScope(authUser, input.branchId);

    const where: Prisma.CamSessionWhereInput = {
      date: date ? new Date(date) : this.today(),
      slot: DAILY_WORK_ROOM_SLOT,
    };
    if (branchId) where.user = { branchId };

    return await this.prisma.camSession.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, branchId: true } },
        alerts: {
          where: {
            status: { not: CamAlertStatus.ACKNOWLEDGED },
          },
        },
      },
      orderBy: [{ joinedAt: 'asc' }],
    });
  }

  public async getActiveAlerts(
    input: GetActiveAlertsInput,
    authUser: JwtPayload,
  ): Promise<ActiveCamAlertDto[]> {
    const date = input.date ? new Date(input.date) : this.today();
    const branchId = managerBranchScope(authUser, input.branchId);

    const where: Prisma.CamAlertWhereInput = {
      status: {
        in: [CamAlertStatus.OPEN, CamAlertStatus.RETURNED],
      },
      camSession: {
        date,
        slot: DAILY_WORK_ROOM_SLOT,
        ...(branchId
          ? {
              user: {
                branchId,
              },
            }
          : {}),
      },
    };

    return await this.prisma.camAlert.findMany({
      where,
      include: {
        camSession: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                branchId: true,
              },
            },
          },
        },
      },
      orderBy: [{ status: 'asc' }, { detectedAt: 'desc' }],
    });
  }

  public async acknowledgeAlert(
    authUser: JwtPayload,
    id: string,
  ): Promise<CamAlertDto> {
    const alert = await this.prisma.camAlert.findUnique({
      where: { id },
      include: {
        camSession: {
          include: {
            user: { select: { branchId: true } },
          },
        },
      },
    });

    if (!alert) {
      throw new NotFoundException('알림을 찾을 수 없습니다.');
    }
    assertManagerCanAccessBranch(authUser, alert.camSession.user.branchId);

    if (alert.status === CamAlertStatus.ACKNOWLEDGED) {
      return alert;
    }

    const updated = await this.prisma.camAlert.update({
      where: { id },
      data: {
        status: CamAlertStatus.ACKNOWLEDGED,
        acknowledgedAt: new Date(),
        acknowledgedById: authUser.userId,
      },
    });

    this.events.emitToManagers(
      'cam:alert-acknowledged',
      {
        id: updated.id,
        status: updated.status,
        acknowledgedAt: updated.acknowledgedAt,
        acknowledgedById: updated.acknowledgedById,
      },
      alert.camSession.user.branchId,
    );

    return updated;
  }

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

  private async markAttendanceIfStudySlot(
    userId: string,
    date: Date,
    slot?: number,
  ): Promise<void> {
    if (!slot || slot <= DAILY_WORK_ROOM_SLOT) {
      return;
    }

    const timetable = await this.prisma.timetable.findUnique({
      where: { slot },
      select: { isBreak: true },
    });

    if (!timetable || timetable.isBreak) {
      return;
    }

    // Auto-attendance: camera presence can mark the current study period as
    // PRESENT, but we do not overwrite a manager's manual correction.
    await this.prisma.attendance.upsert({
      where: { userId_date_slot: { userId, date, slot } },
      create: { userId, date, slot, status: AttendanceStatus.PRESENT },
      update: {},
    });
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
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'unknown_or_non_member_participant',
      };
    }

    const now = this.liveKitEventTime(event);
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
      now.getTime() < existing.liveKitBindingAt.getTime()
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

    if (existing?.liveKitParticipantSid === participantSid) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'participant_room_mismatch',
      };
    }

    if (existing) {
      const previousRoomSid = existing.liveKitRoomSid;
      const previousParticipantSid = existing.liveKitParticipantSid;
      const previousTrackSid = existing.liveKitCameraTrackSid;
      const previousWasWorking = Boolean(previousTrackSid && !existing.leftAt);
      if (previousRoomSid && previousParticipantSid && previousTrackSid) {
        await this.studyTime.endForCamera(
          user.id,
          previousRoomSid,
          previousParticipantSid,
          previousTrackSid,
          StudySessionEndReason.DISCONNECTED,
          now,
        );
      }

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
          leftAt: now,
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

      if (previousWasWorking) {
        await this.emitCameraLeaveIfInactive(user.id, user.branchId);
      }
    }

    const bound = await this.bindParticipantForToday(
      user.id,
      roomSid,
      participantSid,
      now,
    );
    if (!bound) {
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
        userId: true,
        slot: true,
        liveKitRoomSid: true,
        liveKitBindingAt: true,
      },
    });
    if (
      participantBinding &&
      (participantBinding.userId !== user.id ||
        participantBinding.slot !== DAILY_WORK_ROOM_SLOT ||
        participantBinding.liveKitRoomSid !== roomSid)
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
        select: { id: true },
      });
      if (
        competingBinding ||
        !(await this.bindParticipantForToday(
          user.id,
          roomSid,
          participantSid,
          occurredAt,
        ))
      ) {
        return {
          ok: true,
          ignored: true,
          event: event.event,
          userId: user.id,
          reason: 'stale_camera_publish',
        };
      }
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

    const opened = await this.prisma.camSession.updateMany({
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
        joinedAt: occurredAt,
        leftAt: null,
        attendanceStatus: 'PRESENT',
        liveKitCameraTrackSid: trackSid,
        liveKitBindingAt: occurredAt,
      },
    });

    if (opened.count === 0) {
      const current = await this.prisma.camSession.findUnique({
        where: { liveKitParticipantSid: participantSid },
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
      const alreadyCurrent = Boolean(
        current &&
        current.userId === user.id &&
        current.slot === DAILY_WORK_ROOM_SLOT &&
        current.leftAt === null &&
        current.liveKitRoomSid === roomSid &&
        current.liveKitParticipantSid === participantSid &&
        current.liveKitCameraTrackSid === trackSid &&
        (!current.liveKitBindingAt ||
          current.liveKitBindingAt.getTime() <= occurredAt.getTime()),
      );
      if (alreadyCurrent) {
        // Repair a prior partial attempt where the camera row committed but
        // starting the exact keyed study session failed before the 2xx reply.
        const study = await this.studyTime.startForCamera(
          user.id,
          roomSid,
          participantSid,
          trackSid,
          occurredAt,
        );
        if (!study.active) {
          await this.clearRejectedCameraTrack(
            user.id,
            roomSid,
            participantSid,
            trackSid,
            occurredAt,
          );
        }
      }

      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: alreadyCurrent
          ? 'camera_already_published'
          : 'stale_camera_publish',
      };
    }

    const session = await this.prisma.camSession.findUnique({
      where: { liveKitCameraTrackSid: trackSid },
    });

    const study = await this.studyTime.startForCamera(
      user.id,
      roomSid,
      participantSid,
      trackSid,
      occurredAt,
    );
    if (!study.active) {
      await this.clearRejectedCameraTrack(
        user.id,
        roomSid,
        participantSid,
        trackSid,
        occurredAt,
      );
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'ended_camera_track',
      };
    }

    this.events.markWorking(user.id);
    if (session) {
      this.events.emitToManagers('cam:join', session, user.branchId);
      this.events.emitToBranchMembers('cam:join', session, user.branchId);
    }

    return {
      ok: true,
      event: event.event,
      userId: user.id,
      room: event.room?.name ?? null,
      status: 'camera_published',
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
    const closed = await this.closeExactCameraBinding({
      userId: user.id,
      branchId: user.branchId,
      roomSid,
      participantSid,
      trackSid,
      reason: StudySessionEndReason.DISCONNECTED,
      clearParticipant: false,
      occurredAt,
    });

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

    const closed = await this.closeExactCameraBinding({
      userId: user.id,
      branchId: user.branchId,
      roomSid,
      participantSid,
      trackSid: session.liveKitCameraTrackSid,
      reason: StudySessionEndReason.DISCONNECTED,
      clearParticipant: true,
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
        const didClose = await this.closeExactCameraBinding({
          userId: session.userId,
          branchId: roomName,
          roomSid,
          participantSid,
          trackSid,
          reason: StudySessionEndReason.ROOM_FINISHED,
          clearParticipant: true,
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

  private async bindParticipantForToday(
    userId: string,
    roomSid: string,
    participantSid: string,
    boundAt: Date,
  ): Promise<boolean> {
    const date = this.today();
    const session = await this.prisma.camSession.upsert({
      where: {
        userId_date_slot: {
          userId,
          date,
          slot: DAILY_WORK_ROOM_SLOT,
        },
      },
      create: {
        userId,
        date,
        slot: DAILY_WORK_ROOM_SLOT,
        joinedAt: boundAt,
        leftAt: boundAt,
        liveKitRoomSid: roomSid,
        liveKitParticipantSid: participantSid,
        liveKitBindingAt: boundAt,
      },
      update: {},
      select: {
        id: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        liveKitBindingAt: true,
      },
    });

    if (
      session.liveKitRoomSid === roomSid &&
      session.liveKitParticipantSid === participantSid &&
      (!session.liveKitBindingAt ||
        session.liveKitBindingAt.getTime() <= boundAt.getTime())
    ) {
      return true;
    }
    if (session.liveKitParticipantSid || session.liveKitCameraTrackSid) {
      return false;
    }

    const bound = await this.prisma.camSession.updateMany({
      where: {
        id: session.id,
        liveKitRoomSid: null,
        liveKitParticipantSid: null,
        liveKitCameraTrackSid: null,
        OR: [
          { liveKitBindingAt: null },
          { liveKitBindingAt: { lte: boundAt } },
        ],
      },
      data: {
        leftAt: boundAt,
        liveKitRoomSid: roomSid,
        liveKitParticipantSid: participantSid,
        liveKitBindingAt: boundAt,
      },
    });
    return bound.count === 1;
  }

  private async closeExactCameraBinding(input: {
    userId: string;
    branchId: string | null;
    roomSid: string;
    participantSid: string;
    trackSid: string;
    reason: StudySessionEndReason;
    clearParticipant: boolean;
    occurredAt: Date;
  }): Promise<boolean> {
    const current = await this.prisma.camSession.findUnique({
      where: { liveKitCameraTrackSid: input.trackSid },
      select: {
        userId: true,
        slot: true,
        leftAt: true,
        liveKitRoomSid: true,
        liveKitParticipantSid: true,
        liveKitBindingAt: true,
      },
    });
    if (
      !current ||
      current.userId !== input.userId ||
      current.slot !== DAILY_WORK_ROOM_SLOT ||
      current.leftAt ||
      current.liveKitRoomSid !== input.roomSid ||
      current.liveKitParticipantSid !== input.participantSid ||
      (current.liveKitBindingAt &&
        input.occurredAt.getTime() < current.liveKitBindingAt.getTime())
    ) {
      return false;
    }

    // Close the immutable study epoch first. If the mutable camera update then
    // fails, a webhook retry can still find this exact binding and finish the
    // cleanup without ever touching a newer participant or track.
    await this.studyTime.endForCamera(
      input.userId,
      input.roomSid,
      input.participantSid,
      input.trackSid,
      input.reason,
      input.occurredAt,
    );

    const closed = await this.prisma.camSession.updateMany({
      where: {
        userId: input.userId,
        slot: DAILY_WORK_ROOM_SLOT,
        leftAt: null,
        liveKitRoomSid: input.roomSid,
        liveKitParticipantSid: input.participantSid,
        liveKitCameraTrackSid: input.trackSid,
        OR: [
          { liveKitBindingAt: null },
          { liveKitBindingAt: { lte: input.occurredAt } },
        ],
      },
      data: {
        leftAt: input.occurredAt,
        liveKitCameraTrackSid: null,
        liveKitBindingAt: input.occurredAt,
        ...(input.clearParticipant
          ? { liveKitRoomSid: null, liveKitParticipantSid: null }
          : {}),
      },
    });

    if (closed.count === 0) return false;
    await this.emitCameraLeaveIfInactive(input.userId, input.branchId);
    return true;
  }

  private async clearRejectedCameraTrack(
    userId: string,
    roomSid: string,
    participantSid: string,
    trackSid: string,
    occurredAt: Date,
  ): Promise<void> {
    await this.prisma.camSession.updateMany({
      where: {
        userId,
        slot: DAILY_WORK_ROOM_SLOT,
        liveKitRoomSid: roomSid,
        liveKitParticipantSid: participantSid,
        liveKitCameraTrackSid: trackSid,
        OR: [
          { liveKitBindingAt: null },
          { liveKitBindingAt: { lte: occurredAt } },
        ],
      },
      data: {
        leftAt: occurredAt,
        liveKitCameraTrackSid: null,
        liveKitBindingAt: occurredAt,
      },
    });
  }

  private async emitCameraLeaveIfInactive(
    userId: string,
    branchId: string | null,
  ): Promise<void> {
    const activeCamera = await this.prisma.camSession.findFirst({
      where: {
        userId,
        slot: DAILY_WORK_ROOM_SLOT,
        leftAt: null,
        liveKitCameraTrackSid: { not: null },
      },
      select: { id: true },
    });
    if (!activeCamera) this.emitCameraLeave(userId, branchId);
  }

  private emitCameraLeave(userId: string, branchId: string | null): void {
    this.events.markNotWorking(userId);
    const payload = {
      userId,
      slot: DAILY_WORK_ROOM_SLOT,
    };
    this.events.emitToManagers('cam:leave', payload, branchId);
    this.events.emitToBranchMembers('cam:leave', payload, branchId);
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
    const seconds = Number(event.createdAt);
    if (Number.isFinite(seconds) && seconds > 0) {
      return new Date(seconds * 1000);
    }
    return new Date();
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
