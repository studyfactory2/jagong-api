import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../database/prisma.service';
import { EventsGateway } from './events.gateway';

@Injectable()
export class BellService {
  private readonly logger = new Logger('BellService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsGateway,
  ) {}

  // Fires at the top of every minute. Compares the clock to the timetable and
  // rings the bell at period / break boundaries.
  // NOTE: uses the SERVER's local time — make sure the server runs in KST
  // (or set TZ=Asia/Seoul) so the bell matches the timetable.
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
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }
}
