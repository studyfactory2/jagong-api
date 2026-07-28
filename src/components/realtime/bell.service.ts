import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { StudyIntervalState } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { StudyTimeService } from '../study-time/study-time.service';
import { EventsGateway } from './events.gateway';

const SEOUL_TIME_ZONE = 'Asia/Seoul';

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
    const hhmm = this.toHHMM(now); // "09:00"
    const inOneMin = this.toHHMM(new Date(now.getTime() + 60_000)); // "09:01"

    const timetable = await this.prisma.timetable.findMany({
      orderBy: { slot: 'asc' },
    });

    for (const t of timetable) {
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
        await this.studyTime.applyScheduleState(
          t.isBreak ? StudyIntervalState.BREAK : StudyIntervalState.STUDY,
        );
        const type = t.isBreak ? 'breakStart' : 'periodStart';
        this.events.broadcast('bell', {
          type,
          slot: t.slot,
          label: t.label,
          messages: t.messages,
        });
        this.logger.log(`🔔 ${type} → slot ${t.slot} (${t.label})`);
      }
    }
  }

  private toHHMM(d: Date): string {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: SEOUL_TIME_ZONE,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d);
    const hour = parts.find((part) => part.type === 'hour')?.value ?? '00';
    const minute = parts.find((part) => part.type === 'minute')?.value ?? '00';
    return `${hour}:${minute}`;
  }
}
