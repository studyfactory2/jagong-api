import { Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { MemberStatus, Role } from '@prisma/client';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../../database/prisma.service';
import { AuthService } from '../auth/auth.service';
import { isMemberEligibleAt } from '../membership/domain/member-eligibility';
import { websocketCorsOptions } from '../../config/cors';

const SESSION_REVOKED_ACK_TIMEOUT_MS = 750;
const MEMBER_BLOCKED_SESSION_PAYLOAD = {
  code: 'MEMBER_BLOCKED',
  message: '관리자에 의해 이용이 제한되었습니다.',
} as const;

@WebSocketGateway({ cors: websocketCorsOptions() })
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(EventsGateway.name);
  private readonly socketMaintenanceTails = new Map<string, Promise<void>>();

  // userId -> number of open sockets (one user may have several tabs open).
  private online = new Map<string, number>();
  // userId -> authoritative LiveKit camera track generation.
  private working = new Map<string, string>();

  constructor(
    private readonly authService: AuthService,
    private readonly prisma: PrismaService,
  ) {}

  // Runs when a client connects. We authenticate using the JWT the client
  // puts in the handshake — same token your HTTP guards already verify.
  public async handleConnection(client: Socket): Promise<void> {
    try {
      const token =
        client.handshake.auth?.token ||
        client.handshake.headers?.authorization?.split(' ')[1];

      const user = await this.authService.admitSocket(
        token,
        async (current) => {
          client.data.userId = current.userId;
          client.data.name = current.name;
          client.data.role = current.role;
          client.data.branchId = current.branchId;
          await client.join(`user:${current.userId}`);
          if (!client.connected) return;
          this.addOnline(current.userId);
          client.data.onlineRegistered = true;
        },
      );

      if (!client.connected) return;
      await this.refreshUserSockets(user.userId);
      if (!client.connected) return;

      console.log(
        `[socket] + ${user.name} connected (online: ${this.online.size})`,
      );

      client.emit('connected', {
        userId: user.userId,
        name: user.name,
        serverNow: Date.now(),
      });
      this.broadcastOnlineCount();
      this.broadcastWorkStatus();
    } catch {
      console.log('[socket] rejected: invalid token');
      client.emit('unauthorized', '인증 실패');
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket): void {
    const userId = client.data?.userId;
    if (!userId || client.data?.onlineRegistered !== true) return;
    client.data.onlineRegistered = false;
    this.removeOnline(userId);
    console.log(
      `[socket] - ${client.data.name} disconnected (online: ${this.online.size})`,
    );
    this.broadcastOnlineCount();
    this.broadcastWorkStatus();
  }

  public async refreshUserSockets(userId: string): Promise<void> {
    await this.runUserSocketMaintenance(userId, 'refresh user sockets', () =>
      this.revalidateSockets(userId),
    );
  }

  public async revokeBlockedMemberSockets(userId: string): Promise<void> {
    await this.runUserSocketMaintenance(
      userId,
      'revoke blocked member sockets',
      () => this.disconnectBlockedMemberSockets(userId),
    );
  }

  public async revokeBlockedMemberWorkingPresence(
    userId: string,
  ): Promise<void> {
    await this.runUserSocketMaintenance(
      userId,
      'revoke blocked member working presence',
      () => this.clearBlockedMemberWorkingPresence(userId),
    );
  }

  @Cron('10 * * * * *')
  public async revalidateConnectedSockets(): Promise<void> {
    try {
      if (!this.server) return;

      const sockets = await this.server.fetchSockets();
      const userIds = [
        ...new Set(
          sockets
            .filter(
              (socket) =>
                typeof socket.data?.userId === 'string' &&
                socket.data.onlineRegistered === true,
            )
            .map((socket) => socket.data.userId as string),
        ),
      ];

      await Promise.all(
        userIds.map((userId) => this.refreshUserSockets(userId)),
      );
    } catch (error) {
      this.logSocketMaintenanceError('revalidate connected sockets', error);
    }
  }

  // Test event: client emits "ping", we reply with "pong". Proves the pipe works.
  @SubscribeMessage('ping')
  handlePing(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: unknown,
  ): void {
    client.emit('pong', {
      message: 'pong 🎉 the socket works',
      echo: data,
      from: client.data?.name,
      at: new Date().toISOString(),
    });
  }

  // ── Push helpers that other services (e.g. ChatService) call ──
  // Send an event to one specific user (all their open tabs).
  emitToUser(userId: string, event: string, payload: unknown): void {
    this.server.to(`user:${userId}`).emit(event, payload);
  }

  // Send an event to every admin. Prefer emitToManagers when student data is
  // branch-scoped.
  emitToAdmins(event: string, payload: unknown): void {
    this.server.to('admins').emit(event, payload);
  }

  // Send an event to all admins and only the staff for the affected branch.
  // A null branchId intentionally means admins only, never all staff.
  emitToManagers(
    event: string,
    payload: unknown,
    branchId?: string | null,
  ): void {
    this.server.to('admins').emit(event, payload);
    if (branchId) {
      this.server.to(this.staffRoom(branchId)).emit(event, payload);
    }
  }

  // Send room-presence updates to members in the same branch work room.
  emitToBranchMembers(
    event: string,
    payload: unknown,
    branchId?: string | null,
  ): void {
    if (!branchId) return;
    this.server.to(this.memberRoom(branchId)).emit(event, payload);
  }

  // Send an event to EVERYONE connected (e.g. the bell).
  broadcast(event: string, payload: unknown): void {
    this.server.emit(event, payload);
  }

  // Register the exact LiveKit track generation that made the user active.
  markWorking(userId: string, cameraTrackSid: string): void {
    this.working.set(userId, cameraTrackSid);
    this.broadcastWorkStatus();
  }

  // Rebuild persisted camera state before the application accepts sockets.
  // No broadcast is needed because clients have not connected yet.
  restoreWorkingGenerations(generations: ReadonlyMap<string, string>): void {
    this.working = new Map(generations);
  }

  // Clear only the generation that actually closed. A delayed close for an
  // older track must not overwrite a newer camera join.
  markNotWorking(userId: string, cameraTrackSid: string | null): boolean {
    const currentTrackSid = this.working.get(userId);
    if (currentTrackSid !== undefined && currentTrackSid !== cameraTrackSid) {
      return false;
    }

    this.working.delete(userId);
    this.broadcastWorkStatus();
    return true;
  }

  private async revalidateSockets(userId: string): Promise<void> {
    if (!this.server) return;

    const sockets = await this.server.in(`user:${userId}`).fetchSockets();
    const authenticatedSockets = sockets.filter(
      (socket) =>
        socket.data?.userId === userId && socket.data.onlineRegistered === true,
    );
    if (authenticatedSockets.length === 0) return;

    const user = await this.prisma.user.findUnique({
      where: { id: userId, accessClosure: null },
      select: {
        role: true,
        branchId: true,
        isActive: true,
        memberStatus: true,
        startDate: true,
        membershipEnd: true,
      },
    });
    const referenceAt = new Date();

    if (
      !user &&
      authenticatedSockets.some((socket) => socket.data.role === Role.STAFF)
    ) {
      // Closed staff are absent from the authorized account query. Notify all
      // their tabs before disconnecting, including on the periodic retry.
      await this.disconnectWithNotice(authenticatedSockets, {
        code: 'STAFF_ACCESS_CLOSED',
        message: '관리자에 의해 직원 이용이 종료되었습니다.',
      });
      return;
    }

    for (const socket of authenticatedSockets) {
      if (
        !user ||
        !user.isActive ||
        (user.role === Role.MEMBER && user.memberStatus !== MemberStatus.ACTIVE)
      ) {
        socket.disconnect(true);
        continue;
      }

      let authorizedRoom: string | null = null;
      if (user.role === Role.ADMIN) {
        authorizedRoom = 'admins';
      } else if (user.role === Role.STAFF && user.branchId) {
        authorizedRoom = this.staffRoom(user.branchId);
      } else if (
        user.role === Role.MEMBER &&
        user.branchId &&
        isMemberEligibleAt(user, referenceAt)
      ) {
        authorizedRoom = this.memberRoom(user.branchId);
      }

      for (const room of [...socket.rooms]) {
        if (this.isAuthorityRoom(room) && room !== authorizedRoom) {
          socket.leave(room);
        }
      }

      if (authorizedRoom) socket.join(authorizedRoom);
      socket.data.role = user.role;
      socket.data.branchId = user.branchId;
    }
  }

  private async disconnectBlockedMemberSockets(userId: string): Promise<void> {
    if (!this.server) return;

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, memberStatus: true },
    });
    if (
      !user ||
      user.role !== Role.MEMBER ||
      user.memberStatus !== MemberStatus.BLOCKED
    ) {
      return;
    }

    const sockets = await this.server.in(`user:${userId}`).fetchSockets();
    const authenticatedSockets = sockets.filter(
      (socket) =>
        socket.data?.userId === userId && socket.data.onlineRegistered === true,
    );

    await this.disconnectWithNotice(
      authenticatedSockets,
      MEMBER_BLOCKED_SESSION_PAYLOAD,
    );
  }

  private async disconnectWithNotice(
    sockets: Awaited<ReturnType<Server['fetchSockets']>>,
    payload: { code: string; message: string },
  ): Promise<void> {
    await Promise.all(
      sockets.map(async (socket) => {
        for (const room of [...socket.rooms]) {
          if (this.isAuthorityRoom(room)) socket.leave(room);
        }

        await new Promise<void>((resolve) => {
          let settled = false;
          const settle = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve();
          };

          const timeout = setTimeout(settle, SESSION_REVOKED_ACK_TIMEOUT_MS);
          socket.emit('session:revoked', payload, settle);
        });
        socket.disconnect(true);
      }),
    );
  }

  private async clearBlockedMemberWorkingPresence(
    userId: string,
  ): Promise<void> {
    const member = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, branchId: true, memberStatus: true },
    });
    if (
      !member ||
      member.role !== Role.MEMBER ||
      member.memberStatus !== MemberStatus.BLOCKED
    ) {
      return;
    }

    this.working.delete(userId);
    this.broadcastWorkStatus();

    const payload = { userId, slot: 0 };
    this.emitToManagers('cam:leave', payload, member.branchId);
    this.emitToBranchMembers('cam:leave', payload, member.branchId);
  }

  private async runUserSocketMaintenance(
    userId: string,
    action: string,
    operation: () => Promise<void>,
  ): Promise<void> {
    const previous =
      this.socketMaintenanceTails.get(userId) ?? Promise.resolve();
    const maintenance = previous.then(operation);
    const settled = maintenance.catch(() => undefined);
    this.socketMaintenanceTails.set(userId, settled);

    try {
      await maintenance;
    } catch (error) {
      this.logSocketMaintenanceError(action, error);
    } finally {
      if (this.socketMaintenanceTails.get(userId) === settled) {
        this.socketMaintenanceTails.delete(userId);
      }
    }
  }

  private logSocketMaintenanceError(action: string, error: unknown): void {
    this.logger.error(
      `Failed to ${action}`,
      error instanceof Error
        ? error.stack
        : typeof error === 'string'
          ? error
          : undefined,
    );
  }

  private isAuthorityRoom(room: string): boolean {
    return (
      room === 'admins' ||
      room.startsWith('staff:') ||
      room.startsWith('members:')
    );
  }

  private addOnline(userId: string): void {
    this.online.set(userId, (this.online.get(userId) ?? 0) + 1);
  }

  private removeOnline(userId: string): void {
    const n = (this.online.get(userId) ?? 1) - 1;
    if (n <= 0) this.online.delete(userId);
    else this.online.set(userId, n);
  }

  private staffRoom(branchId: string): string {
    return `staff:${branchId}`;
  }

  private memberRoom(branchId: string): string {
    return `members:${branchId}`;
  }

  // Tell everyone the current number of distinct online users (전국 근무현황).
  private broadcastOnlineCount(): void {
    this.server.emit('onlineCount', { count: this.online.size });
  }

  // 근무중 = 작업장 캠 ON, 대기중 = 접속했지만 미참여.
  private broadcastWorkStatus(): void {
    const online = this.online.size;
    let working = 0;
    for (const userId of this.working.keys()) {
      if (this.online.has(userId)) working += 1;
    }
    const waiting = Math.max(0, online - working);

    this.server.emit('workStatus', {
      online,
      working,
      waiting,
    });
  }
}
