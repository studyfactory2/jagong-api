import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import type { RoomServiceClient } from 'livekit-server-sdk';
import { PrismaService } from '../../../database/prisma.service';

type Rooms = Pick<
  RoomServiceClient,
  'listRooms' | 'listParticipants' | 'removeParticipant'
>;
type Seen = { room: string; identity: string; memberId: string };
type Census = { complete: boolean; seen: Seen[] };
type Presence = {
  state: 'PRESENT' | 'UNKNOWN' | 'ABSENT_AS_OF';
  checkedAt: string | null;
};
type Eviction = {
  cameraEviction: 'PENDING' | 'ABSENT_AS_OF';
  cameraVerifiedAt: string | null;
};

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PREVIEW = /^preview:([^:]+):[0-9]+$/;
const pending = (): Eviction => ({
  cameraEviction: 'PENDING',
  cameraVerifiedAt: null,
});

function owner(identity: string | undefined): string | null {
  if (!identity) return null;
  const id = PREVIEW.exec(identity)?.[1] ?? identity;
  return UUID.test(id) ? id : null;
}

@Injectable()
export class ClosedMemberCameraService {
  private readonly logger = new Logger(ClosedMemberCameraService.name);
  private retrying = false;

  constructor(private readonly prisma: PrismaService) {}

  /** Read-only provider observation, not an eviction or proof against re-entry. */
  public async observePresence(memberId: string): Promise<Presence> {
    const unknown: Presence = { state: 'UNKNOWN', checkedAt: null };
    if (!UUID.test(memberId)) return unknown;
    const budget = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.createLiveKitClient().then((client) =>
          this.census(client, true, budget.signal),
        ),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            budget.abort();
            resolve(null);
          }, 8000);
        }),
      ]);
      if (!result) return unknown;
      const present = result.seen.some((p) => p.memberId === memberId);
      if (!present && !result.complete) return unknown;
      return {
        state: present ? 'PRESENT' : 'ABSENT_AS_OF',
        checkedAt: new Date().toISOString(),
      };
    } catch {
      return unknown;
    } finally {
      clearTimeout(timer);
    }
  }

  public async evictAndVerify(memberId: string): Promise<Eviction> {
    try {
      if (!UUID.test(memberId) || !(await this.isClosed(memberId)))
        return pending();
      const client = await this.createLiveKitClient();
      const first = await this.census(client);
      const matches = first.seen.filter((p) => p.memberId === memberId);
      const removed = await this.remove(client, matches);
      if (!first.complete || !removed) return pending();
      const final = await this.census(client, true);
      if (!final.complete || final.seen.some((p) => p.memberId === memberId))
        return pending();
      return {
        cameraEviction: 'ABSENT_AS_OF',
        cameraVerifiedAt: new Date().toISOString(),
      };
    } catch {
      this.logger.warn(
        'Closed-member camera check incomplete; reconciliation will retry.',
      );
      return pending();
    }
  }

  public async evictClosedJoin(
    roomName: string | undefined,
    identity: string | undefined,
  ): Promise<boolean> {
    if (!identity) return false;
    const memberId = owner(identity);
    if (!memberId || !(await this.isClosed(memberId))) return false;
    if (!roomName) throw new Error('Missing room on closed-member join.');
    const client = await this.createLiveKitClient();
    await this.kick(client, roomName, identity);
    return true;
  }

  @Cron(CronExpression.EVERY_MINUTE)
  public async retryClosedCameras(): Promise<void> {
    if (this.retrying) return;
    this.retrying = true;
    try {
      if (!(await this.deniedMemberIds()).length) return;
      const client = await this.createLiveKitClient();
      const first = await this.census(client);
      const ids = [...new Set(first.seen.map((p) => p.memberId))];
      const closed = new Set<string>();
      for (let i = 0; i < ids.length; i += 150) {
        const rows = await this.deniedMemberIds(ids.slice(i, i + 150));
        for (const row of rows) closed.add(row.memberId);
      }
      const matches = first.seen.filter((p) => closed.has(p.memberId));
      let complete = first.complete;
      if (matches.length) {
        const removed = await this.remove(client, matches);
        const final = await this.census(client, true);
        complete =
          complete &&
          removed &&
          final.complete &&
          !final.seen.some((p) => closed.has(p.memberId));
      }
      if (!complete)
        this.logger.warn(
          'Incomplete closed-member camera sweep; retrying next tick.',
        );
    } catch {
      this.logger.warn(
        'Closed-member camera sweep unavailable; retrying next tick.',
      );
    } finally {
      this.retrying = false;
    }
  }

  private async isClosed(memberId: string): Promise<boolean> {
    return (await this.deniedMemberIds([memberId])).length > 0;
  }

  private async deniedMemberIds(
    ids?: string[],
  ): Promise<{ memberId: string }[]> {
    if (ids?.length === 0) return [];
    // A purge hands off closure to its receipt in one commit. Read both
    // anchors in one snapshot so a concurrent handoff never opens a gap.
    return this.prisma.$queryRaw(Prisma.sql`
      SELECT "memberId" FROM (
        SELECT "memberId" FROM "MemberAccessClosure"
        UNION ALL
        SELECT "memberId" FROM "MemberDeletionReceipt"
      ) AS denied
      ${ids ? Prisma.sql`WHERE "memberId" IN (${Prisma.join(ids)})` : Prisma.sql`LIMIT 1`}
    `);
  }

  private async census(
    client: Pick<Rooms, 'listRooms' | 'listParticipants'>,
    checkRoomChanges = false,
    observation?: AbortSignal,
  ): Promise<Census> {
    const readRooms = async () => {
      observation?.throwIfAborted();
      const rooms = await client.listRooms();
      if (
        observation &&
        (rooms.length > 32 ||
          rooms.some((r) => !r.name || !r.sid) ||
          new Set(rooms.map((r) => r.name)).size !== rooms.length)
      ) {
        throw new Error('Cannot verify camera room inventory');
      }
      return rooms;
    };
    const rooms = await readRooms();
    // Room names are reusable. Guard a verification census against new rooms
    // and room generations changing underneath listParticipants(name).
    const generation = (rs: typeof rooms) =>
      JSON.stringify(
        rs.map((r) => JSON.stringify([r.name, r.sid ?? ''])).sort(),
      );
    let complete = true;
    const seen: Seen[] = [];
    for (let i = 0; i < rooms.length; i += 4) {
      observation?.throwIfAborted();
      await Promise.all(
        rooms.slice(i, i + 4).map(async (room) => {
          try {
            if (!room.name) throw new Error('Missing room name');
            for (const p of await client.listParticipants(room.name)) {
              if (!p.identity) {
                complete = false;
                continue;
              }
              const memberId = owner(p.identity);
              if (memberId)
                seen.push({ room: room.name, identity: p.identity, memberId });
            }
          } catch {
            complete = false;
          }
        }),
      );
    }
    if (checkRoomChanges && generation(rooms) !== generation(await readRooms()))
      complete = false;
    return { complete, seen };
  }

  private async remove(client: Rooms, matches: Seen[]): Promise<boolean> {
    let complete = true;
    for (let i = 0; i < matches.length; i += 4) {
      const results = await Promise.allSettled(
        matches
          .slice(i, i + 4)
          .map((p) => this.kick(client, p.room, p.identity)),
      );
      if (results.some((r) => r.status === 'rejected')) complete = false;
    }
    return complete;
  }

  private async kick(
    client: Rooms,
    room: string,
    identity: string,
  ): Promise<void> {
    await client.removeParticipant(room, identity, {
      revokeTokenTs: BigInt(Math.floor(Date.now() / 1000) + 1),
    });
  }

  private async createLiveKitClient(): Promise<Rooms> {
    const host = process.env.LIVEKIT_URL,
      key = process.env.LIVEKIT_API_KEY,
      secret = process.env.LIVEKIT_API_SECRET;
    if (!host || !key || !secret)
      throw new Error('LiveKit unavailable for eviction.');
    const pkg: string = 'livekit-server-sdk';
    const { RoomServiceClient } = (await import(
      pkg
    )) as typeof import('livekit-server-sdk');
    return new RoomServiceClient(host, key, secret, { requestTimeout: 10 });
  }
}
