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
import { seoulDateOnly } from '../../libs/seoul-time';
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

type LiveKitWebhookEvent = {
  event?: string;
  room?: {
    name?: string;
  };
  participant?: {
    identity?: string;
    metadata?: string;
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

  // Join the work room for the day. The camera session is no longer tied to
  // a single period; slot 0 means "daily work-room presence".
  public async join(userId: string, slot?: number): Promise<CamSessionDto> {
    const date = this.today();
    const now = new Date();

    // Open (or re-open) today's all-day cam session.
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
        joinedAt: now,
        attendanceStatus: 'PRESENT',
      },
      update: {
        leftAt: null,
        attendanceStatus: 'PRESENT',
      },
    });

    await this.studyTime.startForRoom(userId);
    await this.markAttendanceIfStudySlot(userId, date, slot);

    // Push the live "joined the room" event to every manager's grid.
    this.events.markWorking(userId);
    const branchId = await this.userBranchId(userId);
    this.events.emitToManagers('cam:join', session, branchId);
    this.events.emitToBranchMembers('cam:join', session, branchId);

    return session;
  }

  // The frontend calls this when the active study period changes while the
  // student's all-day camera session is still connected. This keeps attendance
  // correct without asking students to leave/re-enter every period.
  public async syncAttendance(
    userId: string,
    slot?: number,
  ): Promise<CamSessionDto> {
    const date = this.today();
    const session = await this.prisma.camSession.findUnique({
      where: {
        userId_date_slot: {
          userId,
          date,
          slot: DAILY_WORK_ROOM_SLOT,
        },
      },
    });

    if (!session || session.leftAt) {
      throw new BadRequestException(
        '작업장 입장 후 출석을 기록할 수 있습니다.',
      );
    }

    await this.markAttendanceIfStudySlot(userId, date, slot);
    return session;
  }

  // Leave the all-day work room.
  public async leave(userId: string, slot?: number): Promise<CamSessionDto> {
    const date = this.today();
    const session = await this.prisma.camSession.findUnique({
      where: {
        userId_date_slot: {
          userId,
          date,
          slot: DAILY_WORK_ROOM_SLOT,
        },
      },
    });
    if (!session) {
      throw new NotFoundException('참여 중인 세션이 없습니다');
    }
    const updated = await this.prisma.camSession.update({
      where: { id: session.id },
      data: { leftAt: new Date() },
    });
    await this.studyTime.endForRoom(userId, StudySessionEndReason.USER_LEFT);

    this.events.markNotWorking(userId);
    const branchId = await this.userBranchId(userId);
    this.events.emitToManagers(
      'cam:leave',
      {
        userId,
        slot: slot ?? DAILY_WORK_ROOM_SLOT,
      },
      branchId,
    );
    this.events.emitToBranchMembers(
      'cam:leave',
      {
        userId,
        slot: slot ?? DAILY_WORK_ROOM_SLOT,
      },
      branchId,
    );

    return updated;
  }

  // The student's browser (MediaPipe) reports a 자리비움 alert.
  // Attendance stays PRESENT — this only notifies the manager (alertCount++).
  public async logAlert(
    userId: string,
    input: AlertInput,
  ): Promise<CamAlertDto> {
    const { slot, alertType, duration } = input;
    const date = this.today();

    if (!ALLOWED_ALERT_TYPES.includes(alertType as never)) {
      throw new BadRequestException('지원하지 않는 카메라 알림 유형입니다.');
    }

    const session = await this.prisma.camSession.findUnique({
      where: {
        userId_date_slot: {
          userId,
          date,
          slot: DAILY_WORK_ROOM_SLOT,
        },
      },
      include: {
        user: { select: { id: true, name: true, branchId: true } },
      },
    });
    if (!session || session.leftAt) {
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
    const date = this.today();

    const session = await this.prisma.camSession.findUnique({
      where: {
        userId_date_slot: {
          userId,
          date,
          slot: DAILY_WORK_ROOM_SLOT,
        },
      },
      include: {
        user: { select: { id: true, name: true, branchId: true } },
      },
    });

    if (!session || session.leftAt) {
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
          date: this.today(),
          slot: DAILY_WORK_ROOM_SLOT,
          leftAt: null,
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
      const active =
        user.startDate &&
        user.membershipEnd &&
        user.startDate <= now &&
        user.membershipEnd > now;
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

  private async userBranchId(userId: string): Promise<string | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { branchId: true },
    });

    if (!user) {
      throw new NotFoundException('사용자를 찾을 수 없습니다.');
    }

    return user.branchId ?? null;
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
    const user = await this.liveKitMemberFromEvent(event, true);
    if (!user) {
      return {
        ok: true,
        ignored: true,
        event: event.event ?? null,
        reason: 'unknown_or_non_member_participant',
      };
    }

    const date = this.today();
    const now = new Date();
    const session = await this.prisma.camSession.upsert({
      where: {
        userId_date_slot: {
          userId: user.id,
          date,
          slot: DAILY_WORK_ROOM_SLOT,
        },
      },
      create: {
        userId: user.id,
        date,
        slot: DAILY_WORK_ROOM_SLOT,
        joinedAt: now,
        attendanceStatus: 'PRESENT',
      },
      update: {
        leftAt: null,
        attendanceStatus: 'PRESENT',
      },
    });

    await this.studyTime.startForRoom(user.id);
    this.events.markWorking(user.id);
    this.events.emitToManagers('cam:join', session, user.branchId);
    this.events.emitToBranchMembers('cam:join', session, user.branchId);

    return {
      ok: true,
      event: event.event,
      userId: user.id,
      room: event.room?.name ?? null,
      status: 'joined',
    };
  }

  private async handleLiveKitParticipantLeft(event: LiveKitWebhookEvent) {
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
      where: {
        userId_date_slot: {
          userId: user.id,
          date: this.today(),
          slot: DAILY_WORK_ROOM_SLOT,
        },
      },
    });

    if (!session || session.leftAt) {
      await this.studyTime.endForRoom(
        user.id,
        StudySessionEndReason.DISCONNECTED,
      );
      return {
        ok: true,
        ignored: true,
        event: event.event,
        userId: user.id,
        reason: 'no_open_session',
      };
    }

    await this.prisma.camSession.update({
      where: { id: session.id },
      data: { leftAt: new Date() },
    });
    await this.studyTime.endForRoom(
      user.id,
      StudySessionEndReason.DISCONNECTED,
    );

    this.events.markNotWorking(user.id);
    this.events.emitToManagers(
      'cam:leave',
      {
        userId: user.id,
        slot: DAILY_WORK_ROOM_SLOT,
      },
      user.branchId,
    );
    this.events.emitToBranchMembers(
      'cam:leave',
      {
        userId: user.id,
        slot: DAILY_WORK_ROOM_SLOT,
      },
      user.branchId,
    );

    return {
      ok: true,
      event: event.event,
      userId: user.id,
      room: event.room?.name ?? null,
      status: 'left',
    };
  }

  private async handleLiveKitRoomFinished(event: LiveKitWebhookEvent) {
    const roomName = event.room?.name;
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
        date: this.today(),
        slot: DAILY_WORK_ROOM_SLOT,
        leftAt: null,
        user: {
          role: Role.MEMBER,
          branchId: roomName,
        },
      },
      select: { id: true, userId: true },
    });

    if (sessions.length === 0) {
      return {
        ok: true,
        ignored: true,
        event: event.event,
        room: roomName,
        reason: 'no_open_sessions',
      };
    }

    const now = new Date();
    await this.prisma.camSession.updateMany({
      where: { id: { in: sessions.map((session) => session.id) } },
      data: { leftAt: now },
    });
    await Promise.all(
      sessions.map((session) =>
        this.studyTime.endForRoom(
          session.userId,
          StudySessionEndReason.ROOM_FINISHED,
        ),
      ),
    );

    for (const session of sessions) {
      this.events.markNotWorking(session.userId);
      this.events.emitToManagers(
        'cam:leave',
        {
          userId: session.userId,
          slot: DAILY_WORK_ROOM_SLOT,
        },
        roomName,
      );
      this.events.emitToBranchMembers(
        'cam:leave',
        {
          userId: session.userId,
          slot: DAILY_WORK_ROOM_SLOT,
        },
        roomName,
      );
    }

    return {
      ok: true,
      event: event.event,
      room: roomName,
      closed: sessions.length,
    };
  }

  private async liveKitMemberFromEvent(
    event: LiveKitWebhookEvent,
    requireEligibleMembership = false,
  ): Promise<{
    id: string;
    branchId: string | null;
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

    if (!user) return null;
    if (requireEligibleMembership) {
      const now = new Date();
      if (
        !user.isActive ||
        user.role !== Role.MEMBER ||
        !user.startDate ||
        user.startDate > now ||
        !user.membershipEnd ||
        user.membershipEnd <= now
      ) {
        return null;
      }
      if (event.room?.name && user.branchId !== event.room.name) return null;
    }

    return {
      id: user.id,
      branchId: event.room?.name ?? user.branchId,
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
