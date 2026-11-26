import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { MemberStatus, Role, type User } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { CamTokenInput } from '../../../libs/dto/cam-session/cam-session.input';
import { CamTokenDto } from '../../../libs/dto/cam-session/cam-session';
import {
  LIVEKIT_WORKROOM_MODE_ATTRIBUTE,
  WorkroomMode,
} from '../../../libs/enums/workroom-mode.enum';
import { startOfSeoulDay } from '../../../libs/seoul-time';
import { StudyRoomEntryService } from '../../study-room-entry/study-room-entry.service';
import { lockUserAccessRow } from '../../users/member-access-lock';

@Injectable()
export class LiveKitTokenService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly studyRoomEntry: StudyRoomEntryService,
  ) {}

  public async issueCamToken(
    userId: string,
    input: CamTokenInput = {},
  ): Promise<CamTokenDto> {
    console.log('issue cam token');

    const user = await this.prisma.user.findUnique({
      where: { id: userId, accessClosure: null },
      select: {
        id: true,
        name: true,
        role: true,
        branchId: true,
        isActive: true,
        memberStatus: true,
        startDate: true,
        membershipEnd: true,
      },
    });

    if (!user || !user.isActive) {
      throw new NotFoundException('사용자를 찾을 수 없습니다.');
    }

    const isAdmin = user.role === Role.ADMIN;
    const isStaff = user.role === Role.STAFF;
    const isManager = isAdmin || isStaff;
    const isPreview = input.preview === true;
    const workroomMode = input.workroomMode ?? WorkroomMode.LINE;
    let memberAccessTtlSeconds: number | null = null;
    let entryAccessTtlSeconds: number | null = null;

    if (
      user.role === Role.MEMBER &&
      user.memberStatus !== MemberStatus.ACTIVE
    ) {
      throw new ForbiddenException(
        '차단된 회원은 작업장에 입장할 수 없습니다.',
      );
    }

    const room = isAdmin ? (input.branchId ?? user.branchId) : user.branchId;
    if (!room) {
      throw new BadRequestException('소속 지점이 없어 입장할 수 없습니다.');
    }

    if (isStaff && input.branchId && input.branchId !== user.branchId) {
      throw new ForbiddenException('담당 지점의 작업장만 확인할 수 있습니다.');
    }

    const now = new Date();
    if (!isManager) {
      const startDate = user.startDate ? startOfSeoulDay(user.startDate) : null;
      const membershipEnd = user.membershipEnd
        ? startOfSeoulDay(user.membershipEnd)
        : null;
      const active =
        startDate && membershipEnd && startDate <= now && membershipEnd > now;
      if (!active) {
        throw new ForbiddenException('이용 시작일부터 입장할 수 있습니다.');
      }
      memberAccessTtlSeconds = Math.floor(
        (membershipEnd.getTime() - now.getTime()) / 1000,
      );
      if (memberAccessTtlSeconds < 1) {
        throw new ForbiddenException('이용권 기간이 종료되었습니다.');
      }

      if (!isPreview) {
        const access = await this.studyRoomEntry.assertCanEnter(
          user.id,
          room,
          now,
        );
        if (access.grantId && access.windowEndsAt) {
          entryAccessTtlSeconds = Math.max(
            1,
            Math.floor((access.windowEndsAt.getTime() - now.getTime()) / 1000),
          );
        }
      }
    }

    const identity = isPreview ? `preview:${user.id}:${Date.now()}` : user.id;
    const canPublish = !isManager && !isPreview;
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;
    const url = process.env.LIVEKIT_URL ?? '';
    const defaultTtlSeconds = isPreview ? 60 * 60 : 15 * 60 * 60;
    const tokenTtlSeconds = Math.min(
      defaultTtlSeconds,
      ...(memberAccessTtlSeconds === null ? [] : [memberAccessTtlSeconds]),
      ...(entryAccessTtlSeconds === null ? [] : [entryAccessTtlSeconds]),
    );

    if (!apiKey || !apiSecret || !url) {
      if (process.env.NODE_ENV === 'production') {
        throw new InternalServerErrorException(
          'LiveKit 설정이 누락되었습니다.',
        );
      }

      console.log(
        'LIVEKIT stub: set LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET to enable real tokens',
      );
      return {
        token: await this.signIfStillAuthorized(user, () =>
          Promise.resolve(`stub.${identity}.${room}`),
        ),
        url,
        room,
        identity,
        canPublish,
      };
    }

    const pkg: string = 'livekit-server-sdk';
    const { AccessToken, TrackSource } = (await import(pkg)) as {
      TrackSource: {
        CAMERA: number;
      };
      AccessToken: new (
        apiKey: string,
        apiSecret: string,
        options: {
          identity: string;
          name?: string;
          metadata?: string;
          attributes?: Record<string, string>;
          ttl?: number | string;
        },
      ) => {
        addGrant: (grant: {
          roomJoin: boolean;
          room: string;
          canPublish: boolean;
          canPublishSources: number[];
          canSubscribe: boolean;
          canPublishData: boolean;
        }) => void;
        toJwt: () => Promise<string>;
      };
    };

    const token = new AccessToken(apiKey, apiSecret, {
      identity,
      name: isPreview ? '작업장 미리보기' : user.name,
      metadata: JSON.stringify({
        role: user.role,
        mode: isPreview ? 'preview' : 'workroom',
        userId: user.id,
      }),
      attributes:
        user.role === Role.MEMBER && !isPreview
          ? { [LIVEKIT_WORKROOM_MODE_ATTRIBUTE]: workroomMode }
          : undefined,
      ttl: tokenTtlSeconds,
    });

    token.addGrant({
      roomJoin: true,
      room,
      canPublish,
      canPublishSources: canPublish ? [TrackSource.CAMERA] : [],
      canSubscribe: true,
      canPublishData: false,
    });

    return {
      token: await this.signIfStillAuthorized(user, () => token.toJwt()),
      url,
      room,
      identity,
      canPublish,
    };
  }

  private async signIfStillAuthorized(
    user: Pick<
      User,
      'id' | 'role' | 'branchId' | 'startDate' | 'membershipEnd'
    >,
    sign: () => Promise<string>,
  ): Promise<string> {
    return this.prisma.$transaction(async (tx) => {
      await lockUserAccessRow(tx, user.id);
      const authorized = await tx.user.findUnique({
        where: {
          id: user.id,
          role: user.role,
          branchId: user.branchId,
          isActive: true,
          accessClosure: null,
          ...(user.role === Role.MEMBER && {
            memberStatus: MemberStatus.ACTIVE,
            startDate: user.startDate,
            membershipEnd: user.membershipEnd,
          }),
        },
        select: { id: true },
      });
      if (!authorized) {
        throw new ForbiddenException('작업장 입장 권한이 없습니다.');
      }
      return sign();
    });
  }
}
