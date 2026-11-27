import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { MemberStatus, Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import type { JwtPayload } from '../../libs/dto/user/user';
import { MemberDeletionPreviewService } from './deletion-preview/member-deletion-preview.service';
import { lockUserAccessRow } from './member-access-lock';

type Clearance = { memberId: string; closedAt: string; validUntil: string };
export type MemberErasureClearance = {
  review(memberId: string, closedAt: Date): Promise<Clearance | null>;
};
export const MEMBER_ERASURE_CLEARANCE = Symbol('MEMBER_ERASURE_CLEARANCE');
// No trusted external-hold reviewer is configured yet. Never accept clearance from the request.
export const unavailableErasureClearance: MemberErasureClearance = {
  review: () => Promise.resolve(null),
};

const receiptFields = { memberId: true, deletedAt: true } as const;
const blocked = (...blockers: string[]) =>
  new ConflictException({
    code: 'MEMBER_DELETION_BLOCKED',
    message: '삭제 조건을 다시 확인해 주세요.',
    blockers,
  });
const replay = (receipt: { memberId: string; deletedAt: Date }) => ({
  ...receipt,
  status: 'ALREADY_DELETED' as const,
});

@Injectable()
export class MemberPermanentDeletionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly checks: MemberDeletionPreviewService,
    @Inject(MEMBER_ERASURE_CLEARANCE)
    private readonly clearance: MemberErasureClearance,
  ) {}

  public async erase(
    actor: JwtPayload,
    memberId: string,
    confirmedId: string,
    confirmation: string,
  ) {
    if (!actor?.userId || actor.role !== Role.ADMIN)
      throw new ForbiddenException();
    if (memberId !== confirmedId || confirmation !== 'DELETE_PERMANENTLY')
      throw new BadRequestException(
        '삭제할 회원과 영구삭제 확인이 일치하지 않습니다.',
      );

    const originalReceipt = () =>
      this.prisma.memberDeletionReceipt.findUnique({
        where: { memberId },
        select: receiptFields,
      });
    const saved = await originalReceipt();
    if (saved) return replay(saved);

    try {
      // This is a new DB snapshot and provider observation on every attempt,
      // not a readiness response or timestamp supplied by the admin screen.
      const first = await this.checks.readiness(actor, memberId);
      if (first.blockers.length) throw blocked(...first.blockers);
      if (
        !first.closedAt ||
        first.camera.state !== 'ABSENT_AS_OF' ||
        !first.camera.checkedAt
      )
        throw blocked('CAMERA_ABSENCE_NOT_VERIFIED');
      const observedAt = Date.parse(first.camera.checkedAt);
      const closedAt = first.closedAt;
      const approval = await this.clearance
        .review(memberId, closedAt)
        .catch(() => null);
      const verifyEvidence = () => {
        const now = Date.now();
        if (
          !approval ||
          approval.memberId !== memberId ||
          approval.closedAt !== closedAt.toISOString() ||
          !(Date.parse(approval.validUntil) > now)
        )
          throw blocked('EXTERNAL_RETENTION_CLEARANCE_REQUIRED');
        if (!(observedAt <= now && now - observedAt <= 15_000))
          throw blocked('CAMERA_OBSERVATION_EXPIRED');
      };
      verifyEvidence();

      return await this.prisma.$transaction(
        async (tx) => {
          await lockUserAccessRow(tx, memberId);
          const existing = await tx.memberDeletionReceipt.findUnique({
            where: { memberId },
            select: receiptFields,
          });
          if (existing) return replay(existing);
          const admin = await tx.user.findFirst({
            where: {
              id: actor.userId,
              role: Role.ADMIN,
              isActive: true,
              accessClosure: null,
            },
            select: { id: true },
          });
          if (!admin) throw new ForbiddenException();
          const fresh = await this.checks.databaseReadiness(
            actor,
            memberId,
            tx,
          );
          if (fresh.blockers.length) throw blocked(...fresh.blockers);
          if (fresh.closedAt?.getTime() !== closedAt.getTime())
            throw blocked('ACCESS_CLOSURE_CHANGED');
          verifyEvidence();

          const receipt = await tx.memberDeletionReceipt.create({
            data: { memberId, deletedById: actor.userId },
            select: receiptFields,
          });
          const owned = fresh.impact.proposedErasure;
          // Never follow another member's session, an open interval or a paid record.
          const intervals = await tx.studyInterval.deleteMany({
            where: {
              userId: memberId,
              session: { userId: memberId },
              endedAt: { not: null },
              openSessionKey: null,
            },
          });
          const sessions = await tx.studySession.deleteMany({
            where: {
              userId: memberId,
              endedAt: { not: null },
              openUserKey: null,
            },
          });
          const preferences = await tx.userPref.deleteMany({
            where: { userId: memberId },
          });
          if (
            intervals.count !== owned.studyIntervals ||
            sessions.count !== owned.studySessions ||
            preferences.count !== owned.preferences
          )
            throw blocked('MEMBER_RECORDS_CHANGED');
          const oldClosure = await tx.memberAccessClosure.deleteMany({
            where: { memberId, closedAt },
          });
          const profile = await tx.user.deleteMany({
            where: {
              id: memberId,
              role: Role.MEMBER,
              isActive: false,
              memberStatus: MemberStatus.BLOCKED,
              accessClosure: null,
            },
          });
          if (oldClosure.count !== 1 || profile.count !== 1)
            throw blocked('MEMBER_RECORDS_CHANGED');
          verifyEvidence();
          return { ...receipt, status: 'DELETED' as const };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          timeout: 15_000,
        },
      );
    } catch (error) {
      // A concurrent winner may have removed the profile while this attempt
      // was reading or waiting for its lock. Only a committed receipt is success.
      if (
        error instanceof NotFoundException ||
        error instanceof ConflictException ||
        error instanceof Prisma.PrismaClientKnownRequestError
      ) {
        const winner = await originalReceipt();
        if (winner) return replay(winner);
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (['P2002', 'P2003', 'P2014', 'P2025', 'P2034'].includes(error.code) ||
          (error.code === 'P2010' &&
            (error.meta?.code === '40001' || error.meta?.code === '40P01')))
      )
        throw blocked('MEMBER_RECORDS_CHANGED');
      throw error;
    }
  }
}
