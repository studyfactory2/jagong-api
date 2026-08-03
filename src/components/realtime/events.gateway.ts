import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../../database/prisma.service';
import { AuthService } from '../auth/auth.service';
import { isMemberEligibleAt } from '../membership/domain/member-eligibility';
import { websocketCorsOptions } from '../../config/cors';

@WebSocketGateway({ cors: websocketCorsOptions() })
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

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

      const user = await this.authService.verifyToken(token);
      const connectedAt = new Date();

      // Stash identity on the socket so later events know who's talking.
      client.data.userId = user.userId;
      client.data.name = user.name;
      client.data.role = user.role;
      client.data.branchId = user.branchId;

      // Rooms let us target pushes: a private room per user, a global admin
      // room, and branch-scoped staff rooms.
      await client.join(`user:${user.userId}`);
      if (user.role === 'ADMIN') {
        await client.join('admins');
      } else if (user.role === 'STAFF' && user.branchId) {
        await client.join(this.staffRoom(user.branchId));
      } else if (user.role === 'MEMBER' && user.branchId) {
        const member = await this.prisma.user.findUnique({
          where: { id: user.userId },
          select: {
            role: true,
            isActive: true,
            startDate: true,
            membershipEnd: true,
          },
        });
        if (member && isMemberEligibleAt(member, connectedAt)) {
          await client.join(this.memberRoom(user.branchId));
        }
      }

      if (!client.connected) return;
      this.addOnline(user.userId);
      client.data.onlineRegistered = true;
      console.log(
        `[socket] + ${user.name} connected (online: ${this.online.size})`,
      );

      client.emit('connected', { userId: user.userId, name: user.name });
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
