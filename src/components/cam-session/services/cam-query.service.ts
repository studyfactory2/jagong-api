import { BadRequestException, Injectable } from '@nestjs/common';
import { MemberStatus, Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { GetSessionsInput } from '../../../libs/dto/cam-session/cam-session.input';
import {
  CamRoomMemberDto,
  CamSessionDto,
} from '../../../libs/dto/cam-session/cam-session';
import type { JwtPayload } from '../../../libs/dto/user/user';
import { seoulDateOnly } from '../../../libs/seoul-time';
import { managerBranchScope } from '../../auth/branch-scope';
import { isMemberEligibleAt } from '../../membership/domain/member-eligibility';
import { StudyStatisticsService } from '../../study-statistics/study-statistics.service';

const DAILY_WORK_ROOM_SLOT = 0;

@Injectable()
export class CamQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly studyStatistics: StudyStatisticsService,
  ) {}

  // Store the current Seoul calendar date as UTC midnight for @db.Date fields.
  private today(): Date {
    return seoulDateOnly();
  }

  // Compatibility endpoint for deployed clients. LiveKit camera webhooks are
  // the only authority allowed to open presence or study-time state.
  public async join(userId: string, _slot?: number) {
    const session = await this.prisma.camSession.findFirst({
      where: {
        userId,
        slot: DAILY_WORK_ROOM_SLOT,
        OR: [
          { liveKitParticipantSid: { not: null } },
          { liveKitCameraTrackSid: { not: null } },
        ],
      },
      select: {
        liveKitParticipantSid: true,
        liveKitCameraTrackSid: true,
        leftAt: true,
      },
      orderBy: { updatedAt: 'desc' },
    });

    return {
      ok: true,
      authoritative: 'livekit_webhook',
      participantBound: Boolean(session?.liveKitParticipantSid),
      cameraActive: Boolean(
        session?.liveKitCameraTrackSid && session.leftAt === null,
      ),
    };
  }

  // Same-branch member roster for the student group room.
  // Returns minimal public room data only; admin-level profile/payment details
  // stay behind the manager endpoints.
  public async getRoomMembers(userId: string): Promise<CamRoomMemberDto[]> {
    const generatedAt = new Date();
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { branchId: true },
    });

    if (!user?.branchId) {
      throw new BadRequestException(
        '소속 지점이 없어 작업장 목록을 볼 수 없습니다.',
      );
    }

    return await this.prisma.$transaction(async (tx) => {
      const [memberCandidates, liveSessions] = await Promise.all([
        tx.user.findMany({
          where: {
            role: Role.MEMBER,
            isActive: true,
            memberStatus: MemberStatus.ACTIVE,
            branchId: user.branchId,
          },
          select: {
            id: true,
            name: true,
            examType: true,
            role: true,
            isActive: true,
            memberStatus: true,
            startDate: true,
            membershipEnd: true,
          },
          orderBy: [{ name: 'asc' }],
        }),
        tx.camSession.findMany({
          where: {
            slot: DAILY_WORK_ROOM_SLOT,
            leftAt: null,
            liveKitCameraTrackSid: { not: null },
            user: {
              role: Role.MEMBER,
              isActive: true,
              memberStatus: MemberStatus.ACTIVE,
              branchId: user.branchId,
            },
          },
          select: {
            userId: true,
            joinedAt: true,
          },
        }),
      ]);
      const members = memberCandidates.filter((member) =>
        isMemberEligibleAt(member, generatedAt),
      );

      const todayStudy = await this.studyStatistics.getTodayTotalsInTransaction(
        tx,
        members.map((member) => member.id),
        generatedAt,
      );
      const liveByUser = new Map(
        liveSessions.map((session) => [session.userId, session]),
      );
      const studySecondsByUser = new Map(
        todayStudy.totals.map((total) => [total.userId, total.studySeconds]),
      );

      return members.map((member) => {
        const live = liveByUser.get(member.id);
        return {
          id: member.id,
          name: member.name,
          examType: member.examType?.trim() || null,
          isWorking: Boolean(live),
          joinedAt: live?.joinedAt ?? null,
          todayStudy: {
            startsAt: todayStudy.window.startsAt,
            endsAtExclusive: todayStudy.window.endsAtExclusive,
            studySeconds: studySecondsByUser.get(member.id) ?? 0,
          },
        };
      });
    });
  }

  public async getCameraRoster(
    authUser: JwtPayload,
    requestedBranchId?: string,
  ) {
    const branchId = managerBranchScope(authUser, requestedBranchId);
    return await this.prisma.user.findMany({
      where: { role: Role.MEMBER, branchId, accessClosure: null },
      select: {
        id: true,
        name: true,
        role: true,
        branchId: true,
        displayOrder: true,
        createdAt: true,
        phone: true,
        examType: true,
        residenceArea: true,
        age: true,
        membershipEnd: true,
      },
      orderBy: [
        { displayOrder: { sort: 'asc', nulls: 'last' } },
        { createdAt: 'asc' },
        { id: 'asc' },
      ],
    });
  }

  // The monitoring grid: who is currently present in the all-day work room.
  public async getSessions(
    input: GetSessionsInput,
    authUser: JwtPayload,
  ): Promise<CamSessionDto[]> {
    const { date } = input;
    const branchId = managerBranchScope(authUser, input.branchId);

    const where: Prisma.CamSessionWhereInput = {
      date: date ? new Date(date) : this.today(),
      slot: DAILY_WORK_ROOM_SLOT,
    };
    if (branchId) where.user = { branchId };

    const sessions = await this.prisma.camSession.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, branchId: true } },
      },
      orderBy: [{ joinedAt: 'asc' }],
    });

    return sessions.map((session) => this.withoutInternalAlertCount(session));
  }

  private withoutInternalAlertCount<T extends { alertCount: number }>(
    session: T,
  ): Omit<T, 'alertCount'> {
    const { alertCount: _alertCount, ...publicSession } = session;
    return publicSession;
  }
}
