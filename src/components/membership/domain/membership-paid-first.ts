import {
  MembershipGrantPurpose,
  MembershipGrantType,
  PaymentKind,
  PaymentStatus,
} from '@prisma/client';
import type { MembershipTimelinePeriod } from '../../../libs/dto/membership/membership-timeline.response';
import { hasValidGrantReflowEvidence } from './membership-grant-reflow-evidence';
import type { GrantReflowEvidenceItem } from './membership-grant-reflow-evidence';
import {
  addSeoulDays,
  addSeoulMonths,
  seoulDateOnly,
  startOfSeoulDay,
} from '../../../libs/seoul-time';

const DAY_MS = 86_400_000;
const MIN_REFERENCE_AT = Date.parse('0100-01-01T00:00:00+09:00');
const MAX_REFERENCE_AT = Date.parse('+010000-01-01T00:00:00+09:00');

export type PaidFirstPayment = {
  id: string;
  kind: PaymentKind;
  status: PaymentStatus;
  periodStart: Date | null;
  periodEnd: Date | null;
  createdAt: Date;
  challengeLinked: boolean;
  reviewRequired: boolean;
  hasRefundRecord: boolean;
};

export type PaidFirstGrant = {
  id: string;
  userId?: string;
  reflowItems?: ReadonlyArray<GrantReflowEvidenceItem>;
  type: MembershipGrantType;
  purpose: MembershipGrantPurpose;
  days: number;
  periodStart: Date;
  periodEnd: Date;
  originalPeriodStart: Date | null;
  originalPeriodEnd: Date | null;
  originalPeriodCapturedAt: Date | null;
  createdAt: Date;
  cancelledAt: Date | null;
  sourceChallengeId: string | null;
  eligibilityChallengeId: string | null;
};

export type PaidFirstBlockerCode =
  | 'INVALID_REQUEST'
  | 'BACKDATED_START'
  | 'INVALID_SOURCE'
  | 'DUPLICATE_SOURCE'
  | 'INVALID_PERIOD'
  | 'PAYMENT_REVIEW_REQUIRED'
  | 'CHALLENGE_PROTECTED'
  | 'PROTECTED_FUTURE_GRANT'
  | 'GRANT_SNAPSHOT_REQUIRED'
  | 'GRANT_AUDIT_REVIEW_REQUIRED'
  | 'EXISTING_OVERLAP'
  | 'INTERLEAVED_PROMOTION'
  | 'EARLIER_PROMOTION_REVIEW'
  | 'ACCESS_WINDOW_GAP';

type Blocker = {
  code: PaidFirstBlockerCode;
  message: string;
  paymentId?: string;
  grantId?: string;
};
type Period = MembershipTimelinePeriod & { days: number };
type Movement = { grantId: string; before: Period; after: Period };
type UsageRange = {
  grantId: string;
  kind: 'BEFORE' | 'AFTER';
  startAt: string;
  endAtExclusive: string;
};
export type PaidFirstProposal = {
  status: 'PROPOSED' | 'BLOCKED';
  readOnly: true;
  applySupported: false;
  requiresRevalidation: true;
  requiresUsageCheck: true;
  policyVersion: 1;
  newPaidPeriod: Period | null;
  grantMovements: Movement[];
  accessWindow: Period | null;
  requiredUsageRanges: UsageRange[];
  blockers: Blocker[];
};

type Range = { start: Date; end: Date; days: number };
type Segment = Range & {
  paymentId?: string;
  grantId?: string;
  createdAt: Date;
};

function validInstant(value: Date | null): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function canonicalDay(value: Date | null): value is Date {
  if (!validInstant(value)) return false;
  const year = seoulDateOnly(value).getUTCFullYear();
  return (
    year >= 100 &&
    year <= 9999 &&
    startOfSeoulDay(value).getTime() === value.getTime()
  );
}

function range(start: Date | null, end: Date | null): Range | null {
  if (!canonicalDay(start) || !canonicalDay(end) || end <= start) return null;
  const days = (end.getTime() - start.getTime()) / DAY_MS;
  return Number.isSafeInteger(days) ? { start, end, days } : null;
}

function display(value: Range): Period {
  return {
    startAt: value.start.toISOString(),
    endAtExclusive: value.end.toISOString(),
    startDate: seoulDateOnly(value.start).toISOString().slice(0, 10),
    endDateInclusive: seoulDateOnly(addSeoulDays(value.end, -1))
      .toISOString()
      .slice(0, 10),
    days: value.days,
  };
}

const lexical = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;
const byPeriod = (left: Segment, right: Segment) =>
  left.start.getTime() - right.start.getTime() ||
  left.createdAt.getTime() - right.createdAt.getTime() ||
  lexical(left.paymentId ?? left.grantId, right.paymentId ?? right.grantId);

/**
 * Pure planning only: no database, clock reads, pricing or payment/retry writes.
 * PROPOSED is not usage-verified and must never be treated as an apply receipt.
 * Consumed only by the advisory R4F3 preview, never a payment writer.
 */
export function planPaidFirstMembership(input: {
  referenceAt: Date;
  preferredStart: Date;
  planMonths: number;
  payments: ReadonlyArray<PaidFirstPayment>;
  grants: ReadonlyArray<PaidFirstGrant>;
}): PaidFirstProposal {
  const blockers: Blocker[] = [];
  const block = (
    code: PaidFirstBlockerCode,
    message: string,
    source: { paymentId?: string; grantId?: string } = {},
  ) => blockers.push({ code, message, ...source });
  const finish = (
    paid: Range | null = null,
    movements: Movement[] = [],
    access: Range | null = null,
  ): PaidFirstProposal => ({
    status: blockers.length ? 'BLOCKED' : 'PROPOSED',
    readOnly: true,
    applySupported: false,
    requiresRevalidation: true,
    requiresUsageCheck: true,
    policyVersion: 1,
    newPaidPeriod: blockers.length || !paid ? null : display(paid),
    grantMovements: blockers.length ? [] : movements,
    accessWindow: blockers.length || !access ? null : display(access),
    requiredUsageRanges: blockers.length
      ? []
      : movements.flatMap(({ grantId, before, after }) => [
          {
            grantId,
            kind: 'BEFORE' as const,
            startAt: before.startAt,
            endAtExclusive: before.endAtExclusive,
          },
          {
            grantId,
            kind: 'AFTER' as const,
            startAt: after.startAt,
            endAtExclusive: after.endAtExclusive,
          },
        ]),
    blockers: [...blockers].sort(
      (a, b) =>
        lexical(a.code, b.code) ||
        lexical(a.paymentId ?? '', b.paymentId ?? '') ||
        lexical(a.grantId ?? '', b.grantId ?? ''),
    ),
  });
  if (
    !validInstant(input.referenceAt) ||
    input.referenceAt.getTime() < MIN_REFERENCE_AT ||
    input.referenceAt.getTime() >= MAX_REFERENCE_AT ||
    !canonicalDay(input.preferredStart) ||
    ![1, 2, 3].includes(input.planMonths)
  ) {
    block(
      'INVALID_REQUEST',
      '기준 시각, 시작일과 이용권 개월 수를 확인해주세요.',
    );
    return finish();
  }
  if (input.preferredStart < startOfSeoulDay(input.referenceAt)) {
    block(
      'BACKDATED_START',
      '과거 시작일은 별도의 이용기간 확인이 필요합니다.',
    );
    return finish();
  }

  const fixed: Segment[] = [];
  const movable: Segment[] = [];
  const seen = new Set<string>();
  const acceptSource = (kind: 'paymentId' | 'grantId', id: string) => {
    const source = { [kind]: id };
    if (typeof id !== 'string' || !id.trim()) {
      block('INVALID_SOURCE', '이용기간의 원본 기록을 확인할 수 없습니다.');
      return false;
    }
    const key = `${kind}:${id}`;
    if (seen.has(key)) {
      block(
        'DUPLICATE_SOURCE',
        '동일한 이용기간 기록이 중복되었습니다.',
        source,
      );
      return false;
    }
    seen.add(key);
    return true;
  };
  const acceptPeriod = (
    source: { paymentId?: string; grantId?: string },
    start: Date | null,
    end: Date | null,
    createdAt: Date,
  ): Range | null => {
    // Ended history is not repaired or rescheduled, even if old metadata is absent.
    if (validInstant(end) && end <= input.referenceAt) return null;
    const period = range(start, end);
    if (!period || !validInstant(createdAt) || createdAt > input.referenceAt) {
      block(
        'INVALID_PERIOD',
        '현재·예정 이용기간의 날짜를 확인해주세요.',
        source,
      );
      return null;
    }
    return period;
  };

  for (const payment of input.payments) {
    if (
      !Object.values(PaymentKind).includes(payment.kind) ||
      !Object.values(PaymentStatus).includes(payment.status)
    ) {
      block('INVALID_SOURCE', '결제 종류와 상태를 확인해주세요.', {
        paymentId: payment.id,
      });
      continue;
    }
    if (payment.kind !== 'MEMBERSHIP' || payment.status !== 'PAID') continue;
    if (!acceptSource('paymentId', payment.id)) continue;
    const source = { paymentId: payment.id };
    const period = acceptPeriod(
      source,
      payment.periodStart,
      payment.periodEnd,
      payment.createdAt,
    );
    if (!period) continue;
    if (payment.challengeLinked !== false) {
      block(
        'CHALLENGE_PROTECTED',
        '도전에 연결된 결제는 별도 확인이 필요합니다.',
        source,
      );
    }
    if (payment.reviewRequired !== false || payment.hasRefundRecord !== false) {
      block(
        'PAYMENT_REVIEW_REQUIRED',
        '확인 또는 환불 기록이 있는 결제입니다.',
        source,
      );
    }
    fixed.push({ ...period, ...source, createdAt: payment.createdAt });
  }

  for (const grant of input.grants) {
    if (grant.cancelledAt !== null) {
      if (!validInstant(grant.cancelledAt))
        block('INVALID_SOURCE', '무료 이용권 취소 상태를 확인해주세요.', {
          grantId: grant.id,
        });
      continue;
    }
    if (!acceptSource('grantId', grant.id)) continue;
    const source = { grantId: grant.id };
    const period = acceptPeriod(
      source,
      grant.periodStart,
      grant.periodEnd,
      grant.createdAt,
    );
    if (!period) continue;
    if (
      !Object.values(MembershipGrantType).includes(grant.type) ||
      !Object.values(MembershipGrantPurpose).includes(grant.purpose)
    ) {
      block(
        'INVALID_SOURCE',
        '무료 이용권의 종류와 구분을 확인해주세요.',
        source,
      );
      continue;
    }
    const segment = { ...period, ...source, createdAt: grant.createdAt };
    const promotional =
      grant.type === 'TRIAL' &&
      grant.purpose === 'PROMOTIONAL' &&
      grant.sourceChallengeId === null &&
      grant.eligibilityChallengeId === null;
    // A day that has already begun is not proven unused by zero study seconds.
    if (!promotional || period.start <= input.referenceAt) {
      fixed.push(segment);
      if (period.start > input.referenceAt) {
        block(
          'PROTECTED_FUTURE_GRANT',
          '분류되지 않았거나 보호된 예정 무료 이용기간은 별도 확인이 필요합니다.',
          source,
        );
      }
      continue;
    }
    const original = range(grant.originalPeriodStart, grant.originalPeriodEnd);
    if (
      !original ||
      !validInstant(grant.originalPeriodCapturedAt) ||
      grant.originalPeriodCapturedAt > input.referenceAt ||
      !Number.isSafeInteger(grant.days) ||
      grant.days <= 0 ||
      original.days !== grant.days ||
      period.days !== grant.days
    ) {
      block(
        'GRANT_SNAPSHOT_REQUIRED',
        '무료 이용권의 원래 기간과 일수를 확인할 수 없습니다.',
        source,
      );
      continue;
    }
    if (!hasValidGrantReflowEvidence(grant, input.referenceAt)) {
      block(
        'GRANT_AUDIT_REVIEW_REQUIRED',
        '무료 이용권의 원래 기간부터 현재까지 변경 기록을 확인할 수 없습니다.',
        source,
      );
      continue;
    }
    movable.push(segment);
  }
  if (blockers.length) return finish();

  const existing = [...fixed, ...movable].sort(byPeriod);
  for (let i = 1; i < existing.length; i++) {
    if (existing[i].start < existing[i - 1].end) {
      block(
        'EXISTING_OVERLAP',
        '기존 이용기간이 겹쳐 먼저 확인이 필요합니다.',
        {
          paymentId: existing[i].paymentId,
          grantId: existing[i].grantId,
        },
      );
    }
  }
  fixed.sort(byPeriod);
  movable.sort(byPeriod);
  const fixedEnd = fixed.at(-1)?.end;
  for (const credit of movable) {
    if (fixedEnd && credit.start < fixedEnd) {
      block(
        'INTERLEAVED_PROMOTION',
        '무료 이용권이 기존 고정 이용기간 앞이나 사이에 있어 별도 확인이 필요합니다.',
        { grantId: credit.grantId },
      );
    }
  }
  if (blockers.length) return finish();

  const paidStart = new Date(
    Math.max(input.preferredStart.getTime(), fixedEnd?.getTime() ?? -Infinity),
  );
  for (const credit of movable) {
    if (credit.end <= paidStart) {
      block(
        'EARLIER_PROMOTION_REVIEW',
        '새 결제 시작 전에 끝나는 예정 무료 이용권은 별도 확인이 필요합니다.',
        { grantId: credit.grantId },
      );
    }
  }
  if (blockers.length) return finish();
  const paid = range(paidStart, addSeoulMonths(paidStart, input.planMonths));
  if (!paid) {
    block('INVALID_PERIOD', '새 유료 이용기간을 안전하게 계산할 수 없습니다.');
    return finish();
  }
  let tail = paid.end;
  const movements: Movement[] = [];
  const result: Range[] = [...fixed, paid];
  for (const credit of movable) {
    // Delay only. Never pull an explicitly scheduled promotion earlier.
    const start = new Date(Math.max(tail.getTime(), credit.start.getTime()));
    const after = range(start, addSeoulDays(start, credit.days));
    if (!after) {
      block('INVALID_PERIOD', '무료 이용기간을 안전하게 계산할 수 없습니다.', {
        grantId: credit.grantId,
      });
      continue;
    }
    if (start.getTime() !== credit.start.getTime()) {
      movements.push({
        grantId: credit.grantId,
        before: display(credit),
        after: display(after),
      });
    }
    result.push(after);
    tail = after.end;
  }
  if (blockers.length) return finish();

  // One cache can represent one contiguous current/future window only.
  result.sort((a, b) => a.start.getTime() - b.start.getTime());
  let end = result[0].end;
  for (const period of result.slice(1)) {
    if (period.start > end) {
      block(
        'ACCESS_WINDOW_GAP',
        '남아 있는 이용기간 사이에 공백이 생기는 일정은 지원하지 않습니다.',
      );
      return finish();
    }
    if (period.end > end) end = period.end;
  }
  return finish(paid, movements, range(result[0].start, end));
}
