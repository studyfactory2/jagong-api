import { BellService } from './bell.service';
import { EventsGateway } from './events.gateway';
import { PrismaService } from '../../database/prisma.service';
import { StudyTimeService } from '../study-time/study-time.service';

describe('BellService', () => {
  const sampleTimetable = [
    {
      id: 'slot-1',
      slot: 1,
      label: '1교시',
      startTime: '09:00',
      endTime: '09:50',
      isBreak: false,
      messages: ['집중 시작'],
    },
    {
      id: 'slot-2',
      slot: 2,
      label: '쉬는시간',
      startTime: '09:50',
      endTime: '10:00',
      isBreak: true,
      messages: ['잠깐 쉬어가세요'],
    },
  ];

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function createService(syncImpl?: () => Promise<void>) {
    const prisma = {
      timetable: {
        findMany: jest.fn().mockResolvedValue(sampleTimetable),
      },
    } as unknown as PrismaService;

    const events = {
      broadcast: jest.fn(),
    };

    const studyTime = {
      syncScheduleState: jest
        .fn()
        .mockImplementation(syncImpl ?? (() => Promise.resolve())),
    };

    return {
      service: new BellService(
        prisma,
        events as unknown as EventsGateway,
        studyTime as unknown as StudyTimeService,
      ),
      prisma,
      events,
      studyTime,
    };
  }

  it('broadcasts bell before syncScheduleState completes and emits schedule:synced after', async () => {
    jest.useFakeTimers();
    // 09:00:00 KST = 00:00:00 UTC
    jest.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    let resolveSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      resolveSync = resolve;
    });

    const callOrder: string[] = [];
    const { service, events, studyTime } = createService(async () => {
      callOrder.push('sync:start');
      await syncGate;
      callOrder.push('sync:end');
    });

    events.broadcast.mockImplementation((event: string) => {
      callOrder.push(`broadcast:${event}`);
    });

    const tickPromise = service.tick();

    // Flush microtasks so findMany resolves and tick enters syncScheduleState
    await Promise.resolve();
    await Promise.resolve();

    // Bell must have already been broadcast while syncScheduleState is still pending
    expect(events.broadcast).toHaveBeenCalledWith(
      'bell',
      expect.objectContaining({
        type: 'periodStart',
        slot: 1,
        label: '1교시',
      }),
    );
    expect(events.broadcast).not.toHaveBeenCalledWith(
      'schedule:synced',
      expect.anything(),
    );

    resolveSync();
    await tickPromise;

    expect(studyTime.syncScheduleState).toHaveBeenCalledTimes(1);
    expect(events.broadcast).toHaveBeenCalledWith('schedule:synced', {
      at: '2026-12-10T00:00:00.000Z',
      slot: 1,
    });
    expect(callOrder).toEqual([
      'broadcast:bell',
      'sync:start',
      'sync:end',
      'broadcast:schedule:synced',
    ]);
  });

  it('does not broadcast schedule:synced on non-boundary countdown minutes', async () => {
    jest.useFakeTimers();
    // 08:59:00 KST = 23:59:00 UTC previous day
    jest.setSystemTime(new Date('2026-12-09T23:59:00.000Z'));

    const { service, events, studyTime } = createService();
    await service.tick();

    expect(events.broadcast).toHaveBeenCalledTimes(1);
    expect(events.broadcast).toHaveBeenCalledWith('bell', {
      type: 'countdown',
      slot: 1,
      label: '1교시',
      startsAt: '09:00',
    });
    expect(studyTime.syncScheduleState).toHaveBeenCalledTimes(1);
  });

  it('broadcasts workdayEnd bell first and schedule:synced after syncScheduleState at 22:00 KST', async () => {
    jest.useFakeTimers();
    // 22:00:00 KST = 13:00:00 UTC
    jest.setSystemTime(new Date('2026-12-10T13:00:00.000Z'));

    const callOrder: string[] = [];
    const { service, events } = createService(() => {
      callOrder.push('sync');
      return Promise.resolve();
    });
    events.broadcast.mockImplementation((event: string) => {
      callOrder.push(`broadcast:${event}`);
    });

    await service.tick();

    expect(callOrder).toEqual([
      'broadcast:bell',
      'sync',
      'broadcast:schedule:synced',
    ]);
    expect(events.broadcast).toHaveBeenCalledWith(
      'bell',
      expect.objectContaining({ type: 'workdayEnd' }),
    );
    expect(events.broadcast).toHaveBeenCalledWith('schedule:synced', {
      at: '2026-12-10T13:00:00.000Z',
      slot: null,
    });
  });
});
