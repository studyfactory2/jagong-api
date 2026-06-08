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
import { AuthService } from '../auth/auth.service';

// cors: '*' is fine for local dev / the test client. Lock it down before production.
@WebSocketGateway({ cors: { origin: '*' } })
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private online = new Map<string, number>();

  constructor(private readonly authService: AuthService) {}

  // Runs when a client connects. We authenticate using the JWT the client
  // puts in the handshake — same token your HTTP guards already verify.
  async handleConnection(client: Socket): Promise<void> {
    try {
      const token =
        client.handshake.auth?.token ||
        client.handshake.headers?.authorization?.split(' ')[1];

      const user = await this.authService.verifyToken(token);

      // Stash identity on the socket so later events know who's talking.
      client.data.userId = user.userId;
      client.data.name = user.name;
      client.data.role = user.role;

      this.addOnline(user.userId);
      console.log(
        `[socket] + ${user.name} connected (online: ${this.online.size})`,
      );

      client.emit('connected', { userId: user.userId, name: user.name });
      this.broadcastOnlineCount();
    } catch {
      console.log('[socket] rejected: invalid token');
      client.emit('unauthorized', '인증 실패');
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket): void {
    const userId = client.data?.userId;
    if (!userId) return;
    this.removeOnline(userId);
    console.log(
      `[socket] - ${client.data.name} disconnected (online: ${this.online.size})`,
    );
    this.broadcastOnlineCount();
  }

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

  private addOnline(userId: string): void {
    this.online.set(userId, (this.online.get(userId) ?? 0) + 1);
  }

  private removeOnline(userId: string): void {
    const n = (this.online.get(userId) ?? 1) - 1;
    if (n <= 0) this.online.delete(userId);
    else this.online.set(userId, n);
  }

  private broadcastOnlineCount(): void {
    this.server.emit('onlineCount', { count: this.online.size });
  }
}
