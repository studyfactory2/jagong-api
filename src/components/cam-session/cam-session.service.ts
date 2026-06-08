import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import {
  AlertInput,
  GetSessionsInput,
} from '../../libs/dto/cam-session/cam-session.input';
import {
  CamSessionDto,
  CamAlertDto,
} from '../../libs/dto/cam-session/cam-session';

@Injectable()
export class CamSessionService {
  constructor(private readonly prisma: PrismaService) {}

  private today(): Date {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  }

  /** STUDENT(per period) **/
  public async join(userId: string, slot: number): Promise<CamSessionDto> {
    const date = this.today();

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
    return this.prisma.camSession.update({
      where: { id: session.id },
      data: { leftAt: new Date() },
    });
  }

  // The student's browser (MediaPipe) reports a 자리비움 alert.
  // Attendance stays PRESENT — this only notifies the manager (alertCount++).
  public async logAlert(
    userId: string,
    input: AlertInput,
  ): Promise<CamAlertDto> {
    const { slot, alertType, duration } = input;
    const date = this.today();

    const session = await this.prisma.camSession.findUnique({
      where: { userId_date_slot: { userId, date, slot } },
    });
    if (!session) {
      throw new NotFoundException('참여 중인 세션이 없습니다');
    }

    // Create the alert + bump the session's counter atomically.
    const [alert] = await this.prisma.$transaction([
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

    return this.prisma.camSession.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, branchId: true } },
        alerts: true,
      },
      orderBy: [{ slot: 'asc' }, { joinedAt: 'asc' }],
    });
  }
}
