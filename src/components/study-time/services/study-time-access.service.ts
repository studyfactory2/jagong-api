import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MemberStatus,
  Prisma,
  Role,
  type StudyInterval,
  type StudySession,
  type User,
} from '@prisma/client';
import { startOfSeoulDay } from '../../../libs/seoul-time';

type StudyTimeAccessMember = Pick<User, 'id' | 'branchId'>;

type StudyTimeClosureSession = Readonly<
  Pick<StudySession, 'id' | 'userId' | 'startedAt'> & {
    intervals: ReadonlyArray<
      Pick<StudyInterval, 'startedAt' | 'endedAt' | 'openSessionKey'>
    >;
  }
>;

@Injectable()
export class StudyTimeAccessService {
  public async getMember(
    tx: Prisma.TransactionClient,
    userId: string,
    referenceAt: Date,
  ): Promise<StudyTimeAccessMember> {
    const member = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        branchId: true,
        isActive: true,
        memberStatus: true,
        role: true,
        startDate: true,
        membershipEnd: true,
      },
    });
    if (!member) throw new NotFoundException('사용자를 찾을 수 없습니다.');
    if (!member.isActive || member.role !== Role.MEMBER) {
      throw new BadRequestException(
        '활성 회원만 공부시간을 기록할 수 있습니다.',
      );
    }
    if (member.memberStatus !== MemberStatus.ACTIVE) {
      throw new BadRequestException(
        '차단된 회원은 공부시간을 기록할 수 없습니다.',
      );
    }
    const startDate = member.startDate
      ? startOfSeoulDay(member.startDate)
      : null;
    const membershipEnd = member.membershipEnd
      ? startOfSeoulDay(member.membershipEnd)
      : null;
    if (!startDate || startDate > referenceAt) {
      throw new BadRequestException(
        '이용 시작일부터 공부시간을 기록할 수 있습니다.',
      );
    }
    if (!membershipEnd || membershipEnd <= referenceAt) {
      throw new BadRequestException(
        '이용권 기간에만 공부시간을 기록할 수 있습니다.',
      );
    }
    return member;
  }

  public async accessClosureTime(
    tx: Prisma.TransactionClient,
    session: StudyTimeClosureSession,
    referenceAt: Date,
  ): Promise<{ endedAt: Date; membershipEnded: boolean }> {
    const user = await tx.user.findUnique({
      where: { id: session.userId },
      select: { membershipEnd: true },
    });
    const membershipEnd = user?.membershipEnd
      ? startOfSeoulDay(user.membershipEnd)
      : null;

    if (!membershipEnd || membershipEnd > referenceAt) {
      return { endedAt: referenceAt, membershipEnded: false };
    }

    const latestStart = session.intervals
      .filter(
        (interval) =>
          !interval.endedAt && interval.openSessionKey === session.id,
      )
      .reduce(
        (latest, interval) =>
          interval.startedAt > latest ? interval.startedAt : latest,
        session.startedAt,
      );
    return {
      endedAt: new Date(
        Math.min(
          referenceAt.getTime(),
          Math.max(membershipEnd.getTime(), latestStart.getTime()),
        ),
      ),
      membershipEnded: true,
    };
  }
}
