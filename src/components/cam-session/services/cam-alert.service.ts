import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CamAlertStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import {
  AlertInput,
  GetActiveAlertsInput,
  WarnStudentInput,
} from '../../../libs/dto/cam-session/cam-session.input';
import {
  ActiveCamAlertDto,
  CamAlertDto,
  CamWarningDto,
} from '../../../libs/dto/cam-session/cam-session';
import type { JwtPayload } from '../../../libs/dto/user/user';
import { seoulDateOnly } from '../../../libs/seoul-time';
import {
  assertManagerCanAccessBranch,
  managerBranchScope,
} from '../../auth/branch-scope';
import { EventsGateway } from '../../realtime/events.gateway';
import {
  LIVEKIT_RECONCILIATION_ALERT_PREFIX,
  LIVEKIT_RECONCILIATION_PUBLIC_ALERT_TYPE,
  isLiveKitReconciliationAlert,
} from '../domain/livekit-reconciliation.constants';

const ALLOWED_ALERT_TYPES = [
  'FACE_MISSING',
  'CAMERA_OFF',
  'AWAY',
  'LOOKING_AWAY',
  'MULTIPLE_PEOPLE',
] as const;

const DAILY_WORK_ROOM_SLOT = 0;

@Injectable()
export class CamAlertService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
  ) {}

  // Store the current Seoul calendar date as UTC midnight for @db.Date fields.
  private today(): Date {
    return seoulDateOnly();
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
        NOT: {
          alertType: {
            startsWith: LIVEKIT_RECONCILIATION_ALERT_PREFIX,
          },
        },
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

    const alerts = await this.prisma.camAlert.findMany({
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

    return alerts
      .filter(
        (alert) =>
          !isLiveKitReconciliationAlert(alert.alertType) || alert.slot !== null,
      )
      .map((alert) => this.toPublicAlert(alert));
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
      return this.toPublicAlert(alert);
    }

    const acknowledgedAt = new Date();
    const acknowledged = await this.prisma.camAlert.updateMany({
      where: {
        id,
        status: alert.status,
      },
      data: {
        status: CamAlertStatus.ACKNOWLEDGED,
        acknowledgedAt,
        acknowledgedById: authUser.userId,
      },
    });
    if (acknowledged.count === 0) {
      const current = await this.prisma.camAlert.findUnique({
        where: { id },
      });
      if (!current) {
        throw new NotFoundException('알림을 찾을 수 없습니다.');
      }
      return this.toPublicAlert(current);
    }

    const updated = await this.prisma.camAlert.findUnique({
      where: { id },
    });
    if (!updated) {
      throw new NotFoundException('알림을 찾을 수 없습니다.');
    }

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

    return this.toPublicAlert(updated);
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

  private toPublicAlert<T extends { alertType: string }>(alert: T): T {
    if (!isLiveKitReconciliationAlert(alert.alertType)) return alert;
    return {
      ...alert,
      alertType: LIVEKIT_RECONCILIATION_PUBLIC_ALERT_TYPE,
    };
  }
}
