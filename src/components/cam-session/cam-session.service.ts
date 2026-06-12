import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  AlertInput,
  GetSessionsInput,
  WarnStudentInput,
} from '../../libs/dto/cam-session/cam-session.input';
import {
  CamSessionDto,
  CamAlertDto,
  CamWarningDto,
} from '../../libs/dto/cam-session/cam-session';
import { EventsGateway } from '../realtime/events.gateway';

const ALLOWED_ALERT_TYPES = [
  'FACE_MISSING',
  'CAMERA_OFF',
  'MIC_OFF',
  'AWAY',
  'MULTIPLE_PEOPLE',
] as const;

@Injectable()
export class CamSessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
  ) {}

  // Local midnight — matches the @db.Date columns used for date.
  private today(): Date {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  }

  // ════════════ USER (student) ════════════

  // Join the study room for a period.
  public async join(userId: string, slot: number): Promise<CamSessionDto> {
    await this.ensureJoinableSlot(slot);

    const date = this.today();

    // Open (or re-open) the cam session for this period.
    const session = await this.prisma.camSession.upsert({
      where: { userId_date_slot: { userId, date, slot } },
      create: {
        userId,
        date,
        slot,
        joinedAt: new Date(),
        attendanceStatus: 'PRESENT',
      },
      update: { leftAt: null }, // rejoined → mark them back in
    });

    // Auto-attendance: being on cam = PRESENT (대표님 rule: 출석 자동 기록).
    // Only set on first create so a manager's manual edit is never overwritten.
    await this.prisma.attendance.upsert({
      where: { userId_date_slot: { userId, date, slot } },
      create: { userId, date, slot, status: 'PRESENT' },
      update: {},
    });

    // Push the live "joined the room" event to every manager's grid.
    this.events.markWorking(userId);
    this.events.emitToAdmins('cam:join', session);

    return session;
  }

  // Leave the study room for a period.
  public async leave(userId: string, slot: number): Promise<CamSessionDto> {
    const date = this.today();
    const session = await this.prisma.camSession.findUnique({
      where: { userId_date_slot: { userId, date, slot } },
    });
    if (!session) {
      throw new NotFoundException('참여 중인 세션이 없습니다');
    }
    const updated = await this.prisma.camSession.update({
      where: { id: session.id },
      data: { leftAt: new Date() },
    });

    this.events.markNotWorking(userId);
    this.events.emitToAdmins('cam:leave', { userId, slot });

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
      where: { userId_date_slot: { userId, date, slot } },
    });
    if (!session) {
      throw new NotFoundException('참여 중인 세션이 없습니다');
    }

    // Create the alert + bump the session's counter atomically.
    const [alert, updated] = await this.prisma.$transaction([
      this.prisma.camAlert.create({
        data: {
          camSessionId: session.id,
          alertType,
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
    this.events.emitToAdmins('cam:alert', {
      userId,
      slot,
      alertType,
      alertCount: updated.alertCount,
    });

    return alert;
  }

  // ════════════ ADMIN / STAFF (manager) ════════════

  // The monitoring grid: who's in each period, with their alert counts.
  public async getSessions(input: GetSessionsInput): Promise<CamSessionDto[]> {
    const { date, branchId } = input;

    const where: Prisma.CamSessionWhereInput = {
      date: date ? new Date(date) : this.today(),
    };
    if (branchId) where.user = { branchId };

    return await this.prisma.camSession.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, branchId: true } },
        alerts: true,
      },
      orderBy: [{ slot: 'asc' }, { joinedAt: 'asc' }],
    });
  }

  public async warnStudent(
    adminId: string,
    input: WarnStudentInput,
  ): Promise<CamWarningDto> {
    const message = input.message.trim();

    if (!message) {
      throw new BadRequestException('경고 메시지를 입력해주세요.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: input.userId },
      select: { id: true, name: true },
    });

    if (!user) {
      throw new NotFoundException('경고를 보낼 회원을 찾을 수 없습니다.');
    }

    const warning = await this.prisma.camWarning.create({
      data: {
        userId: input.userId,
        adminId,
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

    this.events.emitToAdmins('cam:warning-sent', {
      id: warning.id,
      userId: input.userId,
      userName: user.name,
      type: warning.type,
      message: warning.message,
      createdAt: warning.createdAt,
    });

    return warning;
  }

  private async ensureJoinableSlot(slot: number): Promise<void> {
    const timetable = await this.prisma.timetable.findUnique({
      where: { slot },
      select: { isBreak: true },
    });

    if (!timetable) {
      throw new BadRequestException('존재하지 않는 교시입니다.');
    }

    if (timetable.isBreak) {
      throw new BadRequestException('쉬는시간에는 입장할 수 없습니다.');
    }
  }
}
