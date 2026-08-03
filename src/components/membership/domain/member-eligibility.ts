import { MemberStatus, Role } from '@prisma/client';
import { startOfSeoulDay } from '../../../libs/seoul-time';

export type MemberEligibilityRecord = Readonly<{
  role: Role;
  isActive: boolean;
  memberStatus: MemberStatus;
  startDate: Date | null;
  membershipEnd: Date | null;
}>;

export function isMemberEligibleAt(
  member: MemberEligibilityRecord,
  referenceAt: Date = new Date(),
): boolean {
  if (
    member.role !== Role.MEMBER ||
    !member.isActive ||
    member.memberStatus !== MemberStatus.ACTIVE
  ) {
    return false;
  }

  const startsAt = member.startDate ? startOfSeoulDay(member.startDate) : null;
  const endsAtExclusive = member.membershipEnd
    ? startOfSeoulDay(member.membershipEnd)
    : null;

  return Boolean(
    startsAt &&
    endsAtExclusive &&
    startsAt <= referenceAt &&
    referenceAt < endsAtExclusive,
  );
}
