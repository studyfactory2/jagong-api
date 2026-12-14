import { Role } from '@prisma/client';
import type { Server, Socket } from 'socket.io';
import { EventsGateway } from './events.gateway';
import { AuthService } from '../auth/auth.service';
import { PrismaService } from '../../database/prisma.service';

describe('EventsGateway', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('emits serverNow timestamp in the connected payload', async () => {
    const fixedNow = 1765334400123;
    jest.spyOn(Date, 'now').mockReturnValue(fixedNow);

    const authService = {
      admitSocket: jest.fn(async (_token, onAdmit) => {
        const current = {
          userId: 'user-1',
          name: '지민',
          role: Role.MEMBER,
          branchId: 'branch-1',
        };
        await onAdmit(current);
        return current;
      }),
    } as unknown as AuthService;

    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
    } as unknown as PrismaService;

    const gateway = new EventsGateway(authService, prisma);
    gateway.server = {
      emit: jest.fn(),
      in: jest.fn().mockReturnValue({
        fetchSockets: jest.fn().mockResolvedValue([]),
      }),
    } as unknown as Server;

    const client = {
      connected: true,
      data: {},
      handshake: { auth: { token: 'valid-jwt' }, headers: {} },
      join: jest.fn().mockResolvedValue(undefined),
      emit: jest.fn(),
      disconnect: jest.fn(),
    };

    await gateway.handleConnection(client as unknown as Socket);

    expect(client.emit).toHaveBeenCalledWith('connected', {
      userId: 'user-1',
      name: '지민',
      serverNow: fixedNow,
    });
  });
});
