import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../database/prisma.service';
import { seoulDateOnly, toSeoulHHMM } from '../../libs/seoul-time';
import { StudyTimeService } from '../study-time/study-time.service';
import {
  isStudyTimetableWindow,
  resolveCurrentTimetableWindow,
} from '../timetable/domain/timetable-window';
import { EventsGateway } from './events.gateway';

type WorkdayAnnouncementKind = 'WORKDAY_START' | 'WORKDAY_END';

const WORKDAY_ANNOUNCEMENT_COPY = {
  WORKDAY_START: {
    title: '공장 출근 성공을 축하합니다!',
    body: [
      '매일 같은 노력을 정확하게 반복하는 자가 운명을 뚫는 막대한 힘을 가집니다.',
      '우리 오늘도 화이팅 해요🙋‍♀️',
    ],
    note: '*교시가 끝나면 공부기록이 자동으로 멈춥니다. 계속공부시, 공부시작 버튼을 눌러주세요',
  },
  WORKDAY_END: {
    title: '오늘의 업무가 모두 종료되었습니다',
    body: ['수고 하셨습니다.'],
    note: '*야간근무시 공부시작 버튼을 눌러 주세요.',
  },
} as const;

function workdayAnnouncement(kind: WorkdayAnnouncementKind, referenceAt: Date) {
  const copy = WORKDAY_ANNOUNCEMENT_COPY[kind];
  const seoulDate = seoulDateOnly(referenceAt).toISOString().slice(0, 10);
  const suffix = kind === 'WORKDAY_START' ? 'workday-start' : 'workday-end';

  return {
    id: `schedule:${seoulDate}:${suffix}`,
    kind,
    title: copy.title,
    body: [...copy.body],
    note: copy.note,
  };
}

@Injectable()
export class BellService {
  private readonly logger = new Logger('BellService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
    private readonly studyTime: StudyTimeService,
  ) {}

  // Fires at the top of every minute. Timetable values are Korea-local wall
  // clock times, so compare them against an explicit Asia/Seoul clock rather
  // than relying on the EC2 host time zone.
  @Cron(CronExpression.EVERY_MINUTE)
  public async tick(): Promise<void> {
    const now = new Date();
    const hhmm = toSeoulHHMM(now); // "09:00"
    const inOneMin = toSeoulHHMM(new Date(now.getTime() + 60_000)); // "09:01"

    const timetable = await this.prisma.timetable.findMany({
      orderBy: { slot: 'asc' },
    });

    const workdayStartWindow =
      hhmm === '09:00' ? resolveCurrentTimetableWindow(timetable, now) : null;

    let syncedSlot: number | null = null;
    let hasScheduleBoundary = hhmm === '22:00';

    // Broadcast bell events immediately before running batch study-time
    // reconciliation so clients hear the chime at :00 without waiting for
    // per-member SERIALIZABLE DB transactions.
    for (const t of timetable) {
      if (t.endTime === hhmm) {
        hasScheduleBoundary = true;
      }

      // 1 minute before a study period starts → countdown popup (screen 4)
      if (!t.isBreak && t.startTime === inOneMin) {
        this.events.broadcast('bell', {
          type: 'countdown',
          slot: t.slot,
          label: t.label,
          startsAt: t.startTime,
        });
        this.logger.log(`🔔 countdown → slot ${t.slot} (${t.label})`);
      }

      // Exactly at a slot's start → a period or a break begins
      if (t.startTime === hhmm) {
        syncedSlot = t.slot;
        hasScheduleBoundary = true;
        const type = t.isBreak ? 'breakStart' : 'periodStart';
        const announcement =
          t === workdayStartWindow && isStudyTimetableWindow(workdayStartWindow)
            ? workdayAnnouncement('WORKDAY_START', now)
            : null;
        this.events.broadcast('bell', {
          type,
          slot: t.slot,
          label: t.label,
          messages: t.messages,
          ...(announcement ? { announcement } : {}),
        });
        this.logger.log(`🔔 ${type} → slot ${t.slot} (${t.label})`);
      }
    }

    if (hhmm === '22:00') {
      this.events.broadcast('bell', {
        type: 'workdayEnd',
        announcement: workdayAnnouncement('WORKDAY_END', now),
      });
      this.logger.log('🔔 workdayEnd → overnight study window');
    }

    // Reconcile against the same timetable snapshot used for bell events so
    // accounting and UI boundaries cannot observe different schedule rows.
    await this.studyTime.syncScheduleState(timetable, now);

    if (hasScheduleBoundary) {
      this.events.broadcast('schedule:synced', {
        at: now.toISOString(),
        slot: syncedSlot,
      });
    }
  }
}
