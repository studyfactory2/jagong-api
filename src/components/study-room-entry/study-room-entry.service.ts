import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Role, StudyIntervalState } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { LATE_ATTENDANCE_LIMIT_SECONDS } from '../attendance/domain/attendance-arrival-policy';
import { StudyRoomEntryAccessDto } from '../../libs/dto/study-room-entry/study-room-entry';
import {
  addSeoulDays,
  minuteInSeoul,
  startOfSeoulDay,
} from '../../libs/seoul-time';
import {
  isStudyTimetableWindow,
  resolveCurrentTimetableWindow,
  timetableTimeToMinute,
  type TimetableWindow,
} from '../timetable/domain/timetable-window';

const DAILY_WORK_ROOM_SLOT = 0;
const GUARANTEED_OPEN_START_MINUTE = 22 * 60;
const GUARANTEED_OPEN_END_MINUTE = 9 * 60;
// A period that starts at 09:00 accepts a first verified camera through
// 09:15:59. From 09:16:00, entry remains open but attendance is ABSENT.
const REGULAR_ENTRY_WINDOW_MINUTES = LATE_ATTENDANCE_LIMIT_SECONDS / 60;

type TimetableContext = {
  window: TimetableWindow | null;
  overlapping: boolean;
  startedAt: Date | null;
  endsAt: Date | null;
};

@Injectable()
export class StudyRoomEntryService {
  constructor(private readonly prisma: PrismaService) {}

  public async getMyAccess(userId: string): Promise<StudyRoomEntryAccessDto> {
    const member = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, branchId: true },
    });
    if (!member || member.role !== Role.MEMBER || !member.branchId) {
      throw new NotFoundException('회원을 찾을 수 없습니다.');
    }

    return await this.getMemberAccess(member.id, member.branchId);
  }

  public async getMemberAccess(
    userId: string,
    branchId: string,
    referenceAt: Date = new Date(),
  ): Promise<StudyRoomEntryAccessDto> {
    const guaranteedOpenContext = this.guaranteedOpenEntryContext(referenceAt);
    if (guaranteedOpenContext) {
      return this.accessDecision(true, 'OPEN_WINDOW', guaranteedOpenContext);
    }

    const context = await this.currentTimetableContext(referenceAt);
    if (context.overlapping) {
      return this.accessDecision(false, 'TIMETABLE_UNAVAILABLE', context);
    }
    if (!isStudyTimetableWindow(context.window)) {
      return this.accessDecision(true, 'OPEN_WINDOW', context);
    }
    if (!context.startedAt || !context.endsAt) {
      return this.accessDecision(false, 'TIMETABLE_UNAVAILABLE', context);
    }

    const entryCutoff = new Date(
      Math.min(
        context.endsAt.getTime(),
        context.startedAt.getTime() + REGULAR_ENTRY_WINDOW_MINUTES * 60_000,
      ),
    );
    if (referenceAt < entryCutoff) {
      return this.accessDecision(true, 'OPEN_WINDOW', {
        ...context,
        // The client already refreshes access at windowEndsAt. Return the
        // admission cutoff here so it closes the button at the exact minute.
        endsAt: entryCutoff,
      });
    }

    // A session admitted before the cutoff keeps its original attendance fact
    // when the member reconnects later in the same period.
    const admittedSession = await this.prisma.studySession.findFirst({
      where: {
        userId,
        branchId,
        startedAt: { lt: entryCutoff },
        AND: [
          {
            OR: [{ endedAt: null }, { endedAt: { gt: context.startedAt } }],
          },
          {
            OR: [
              { startedAt: { gte: context.startedAt } },
              {
                intervals: {
                  some: {
                    state: StudyIntervalState.STUDY,
                    startedAt: { lt: entryCutoff },
                    OR: [
                      { endedAt: null },
                      { endedAt: { gte: context.startedAt } },
                    ],
                  },
                },
              },
            ],
          },
        ],
      },
      select: { id: true },
      orderBy: { startedAt: 'asc' },
    });
    if (admittedSession) {
      return this.accessDecision(true, 'ALREADY_IN_ROOM', context);
    }

    return this.accessDecision(true, 'ABSENT_ENTRY_ALLOWED', context);
  }

  public async getLiveKitAccess(
    userId: string,
    branchId: string,
    roomSid: string,
    participantSid: string,
    referenceAt: Date = new Date(),
  ): Promise<StudyRoomEntryAccessDto> {
    const access = await this.getMemberAccess(userId, branchId, referenceAt);
    if (access.canEnter || access.reason !== 'STUDY_WINDOW_LOCKED') {
      return access;
    }
    if (!access.windowStartedAt) return access;

    const existingParticipant = await this.prisma.camSession.findUnique({
      where: { liveKitParticipantSid: participantSid },
      select: {
        userId: true,
        slot: true,
        leftAt: true,
        liveKitRoomSid: true,
        liveKitCameraTrackSid: true,
      },
    });
    const participantStillBound = Boolean(
      existingParticipant &&
      existingParticipant.userId === userId &&
      existingParticipant.slot === DAILY_WORK_ROOM_SLOT &&
      existingParticipant.liveKitRoomSid === roomSid,
    );
    if (!participantStillBound) return access;

    const isCurrentlyWorking = Boolean(
      existingParticipant?.leftAt === null &&
      existingParticipant.liveKitCameraTrackSid,
    );
    if (isCurrentlyWorking) {
      return {
        ...access,
        canEnter: true,
        reason: 'ALREADY_IN_ROOM',
      };
    }

    return access;
  }

  public async assertCanEnter(
    userId: string,
    branchId: string,
    referenceAt: Date = new Date(),
  ): Promise<StudyRoomEntryAccessDto> {
    const access = await this.getMemberAccess(userId, branchId, referenceAt);
    if (!access.canEnter) {
      throw new ForbiddenException(
        access.reason === 'TIMETABLE_UNAVAILABLE'
          ? '시간표를 확인할 수 없어 작업장에 입장할 수 없습니다.'
          : '현재 작업장에 입장할 수 없습니다.',
      );
    }
    return access;
  }

  private guaranteedOpenEntryContext(
    referenceAt: Date,
  ): TimetableContext | null {
    const currentMinute = minuteInSeoul(referenceAt);
    const isGuaranteedOpen =
      currentMinute >= GUARANTEED_OPEN_START_MINUTE ||
      currentMinute < GUARANTEED_OPEN_END_MINUTE;
    if (!isGuaranteedOpen) return null;

    const today = startOfSeoulDay(referenceAt);
    if (currentMinute >= GUARANTEED_OPEN_START_MINUTE) {
      const tomorrow = addSeoulDays(today, 1);
      return {
        window: null,
        overlapping: false,
        startedAt: new Date(
          today.getTime() + GUARANTEED_OPEN_START_MINUTE * 60_000,
        ),
        endsAt: new Date(
          tomorrow.getTime() + GUARANTEED_OPEN_END_MINUTE * 60_000,
        ),
      };
    }

    const yesterday = addSeoulDays(today, -1);
    return {
      window: null,
      overlapping: false,
      startedAt: new Date(
        yesterday.getTime() + GUARANTEED_OPEN_START_MINUTE * 60_000,
      ),
      endsAt: new Date(today.getTime() + GUARANTEED_OPEN_END_MINUTE * 60_000),
    };
  }

  private async currentTimetableContext(
    referenceAt: Date,
  ): Promise<TimetableContext> {
    const windows = await this.prisma.timetable.findMany({
      select: {
        slot: true,
        startTime: true,
        endTime: true,
        isBreak: true,
      },
    });
    const matchingWindows = windows.filter((window) =>
      this.containsSeoulMinute(window, referenceAt),
    );
    const window = resolveCurrentTimetableWindow(windows, referenceAt);
    const bounds = window
      ? this.timetableWindowBounds(window, referenceAt)
      : null;

    return {
      window,
      overlapping: matchingWindows.length > 1,
      startedAt: bounds?.startedAt ?? null,
      endsAt: bounds?.endsAt ?? null,
    };
  }

  private containsSeoulMinute(
    window: TimetableWindow,
    referenceAt: Date,
  ): boolean {
    const currentMinute = minuteInSeoul(referenceAt);
    const startMinute = timetableTimeToMinute(window.startTime);
    const endMinute = timetableTimeToMinute(window.endTime);
    if (!Number.isFinite(startMinute) || !Number.isFinite(endMinute)) {
      return false;
    }
    if (startMinute <= endMinute) {
      return startMinute <= currentMinute && currentMinute < endMinute;
    }
    return currentMinute >= startMinute || currentMinute < endMinute;
  }

  private timetableWindowBounds(
    window: TimetableWindow,
    referenceAt: Date,
  ): { startedAt: Date; endsAt: Date } | null {
    const currentMinute = minuteInSeoul(referenceAt);
    const startMinute = timetableTimeToMinute(window.startTime);
    const endMinute = timetableTimeToMinute(window.endTime);
    if (!Number.isFinite(startMinute) || !Number.isFinite(endMinute)) {
      return null;
    }

    const today = startOfSeoulDay(referenceAt);
    if (startMinute <= endMinute) {
      return {
        startedAt: new Date(today.getTime() + startMinute * 60_000),
        endsAt: new Date(today.getTime() + endMinute * 60_000),
      };
    }
    if (currentMinute >= startMinute) {
      const tomorrow = addSeoulDays(today, 1);
      return {
        startedAt: new Date(today.getTime() + startMinute * 60_000),
        endsAt: new Date(tomorrow.getTime() + endMinute * 60_000),
      };
    }

    const yesterday = addSeoulDays(today, -1);
    return {
      startedAt: new Date(yesterday.getTime() + startMinute * 60_000),
      endsAt: new Date(today.getTime() + endMinute * 60_000),
    };
  }

  private accessDecision(
    canEnter: boolean,
    reason: StudyRoomEntryAccessDto['reason'],
    context: TimetableContext,
  ): StudyRoomEntryAccessDto {
    return {
      canEnter,
      reason,
      slot: context.window?.slot ?? null,
      windowStartedAt: context.startedAt,
      windowEndsAt: context.endsAt,
      grantId: null,
    };
  }
}
