import { MembershipGrantType } from '@prisma/client';
import type {
  MembershipPeriodPreviewBlocker,
  MembershipPeriodPreviewChange,
} from '../../../libs/dto/membership/membership-period-preview.response';
import type { MembershipTimelinePeriod } from '../../../libs/dto/membership/membership-timeline.response';
import {
  addSeoulDays,
  seoulDateOnly,
  startOfSeoulDay,
} from '../../../libs/seoul-time';

const DAY_MS = 86_400_000;

export type PreviewPaymentPeriod = {
  id: string;
  periodStart: Date | null;
  periodEnd: Date | null;
  createdAt: Date;
  challengeLinked: boolean;
  reviewRequired: boolean;
  hasRefundRecord: boolean;
};

export type PreviewGrantPeriod = {
  id: string;
  type: MembershipGrantType;
  periodStart: Date;
  periodEnd: Date;
};

type Range = { start: Date; end: Date; days: number };
type PlannedPeriod = {
  payment: PreviewPaymentPeriod;
  kind: 'DIRECT' | 'REFLOW';
  before: Range;
  after: Range;
};

function canonicalDay(value: Date | null): boolean {
  if (!value || !Number.isFinite(value.getTime())) return false;
  const year = seoulDateOnly(value).getUTCFullYear();
  // Date.UTC treats 0..99 as 1900..1999. Keep all displayed dates four-digit.
  return (
    year >= 100 &&
    year <= 9999 &&
    startOfSeoulDay(value).getTime() === value.getTime()
  );
}

function range(start: Date | null, end: Date | null): Range | null {
  if (!canonicalDay(start) || !canonicalDay(end) || end <= start) return null;
  const days = (end.getTime() - start.getTime()) / DAY_MS;
  return Number.isSafeInteger(days) && days > 0 ? { start, end, days } : null;
}

function overlaps(left: Range, right: Range): boolean {
  return left.start < right.end && right.start < left.end;
}

function displayPeriod(value: Range): MembershipTimelinePeriod {
  return {
    startAt: value.start.toISOString(),
    endAtExclusive: value.end.toISOString(),
    startDate: seoulDateOnly(value.start).toISOString().slice(0, 10),
    endDateInclusive: seoulDateOnly(addSeoulDays(value.end, -1))
      .toISOString()
      .slice(0, 10),
  };
}

export function planMembershipPeriodPreview(input: {
  targetPaymentId: string;
  payments: ReadonlyArray<PreviewPaymentPeriod>;
  grants: ReadonlyArray<PreviewGrantPeriod>;
  requestedStart: Date;
  requestedEndExclusive: Date | null;
  referenceAt: Date;
}): {
  resolvedEndExclusive: Date | null;
  changes: MembershipPeriodPreviewChange[];
  blockers: MembershipPeriodPreviewBlocker[];
} {
  const blockers: MembershipPeriodPreviewBlocker[] = [];
  const addBlocker = (blocker: MembershipPeriodPreviewBlocker) => {
    if (
      !blockers.some(
        (existing) =>
          existing.code === blocker.code &&
          existing.paymentId === blocker.paymentId &&
          existing.grantId === blocker.grantId,
      )
    ) {
      blockers.push(blocker);
    }
  };
  let resolvedEndExclusive = canonicalDay(input.requestedEndExclusive)
    ? new Date(input.requestedEndExclusive.getTime())
    : null;
  const finish = (changes: MembershipPeriodPreviewChange[] = []) => ({
    resolvedEndExclusive,
    changes: blockers.length ? [] : changes,
    blockers: blockers.sort(
      (left, right) =>
        left.code.localeCompare(right.code) ||
        (left.paymentId ?? '').localeCompare(right.paymentId ?? '') ||
        (left.grantId ?? '').localeCompare(right.grantId ?? ''),
    ),
  });
  const payments = input.payments
    .map((payment) => ({
      payment,
      period: range(payment.periodStart, payment.periodEnd),
    }))
    .sort(
      (left, right) =>
        (left.period?.start.getTime() ?? Infinity) -
          (right.period?.start.getTime() ?? Infinity) ||
        left.payment.createdAt.getTime() - right.payment.createdAt.getTime() ||
        left.payment.id.localeCompare(right.payment.id),
    );
  const grants = input.grants.map((grant) => ({
    grant,
    period: range(grant.periodStart, grant.periodEnd),
  }));
  const mayBeActive = (end: Date | null) =>
    !end || !Number.isFinite(end.getTime()) || end > input.referenceAt;
  for (const { payment, period } of payments) {
    if (
      !period &&
      (payment.id === input.targetPaymentId || mayBeActive(payment.periodEnd))
    ) {
      addBlocker({
        code: 'INVALID_PERIOD',
        message: '유료 이용기간이 없거나 올바른 서울 기준 날짜가 아닙니다.',
        paymentId: payment.id,
      });
    }
  }
  for (const { grant, period } of grants) {
    if (!period && mayBeActive(grant.periodEnd)) {
      addBlocker({
        code: 'INVALID_PERIOD',
        message: '무료 이용기간을 안전하게 확인할 수 없습니다.',
        grantId: grant.id,
      });
    }
  }

  const target = payments.find(
    ({ payment }) => payment.id === input.targetPaymentId,
  );
  if (!target?.period) {
    addBlocker({
      code: 'INVALID_PERIOD',
      message: '대상 결제의 이용기간을 확인할 수 없습니다.',
      paymentId: input.targetPaymentId,
    });
    return finish();
  }
  if (
    !canonicalDay(input.requestedStart) ||
    !Number.isFinite(input.referenceAt.getTime())
  ) {
    addBlocker({
      code: 'DATE_RANGE_UNSUPPORTED',
      message: '변경할 이용기간을 지원하는 날짜 범위로 입력해주세요.',
      paymentId: input.targetPaymentId,
    });
    return finish();
  }
  if (input.requestedEndExclusive === null) {
    const preservedEnd = addSeoulDays(input.requestedStart, target.period.days);
    resolvedEndExclusive = canonicalDay(preservedEnd) ? preservedEnd : null;
  }
  const proposed = range(input.requestedStart, resolvedEndExclusive);
  if (!proposed) {
    addBlocker({
      code: 'DATE_RANGE_UNSUPPORTED',
      message: '종료일은 시작일 이후의 올바른 이용기간이어야 합니다.',
      paymentId: input.targetPaymentId,
    });
    return finish();
  }

  const today = startOfSeoulDay(input.referenceAt);
  const tomorrow = addSeoulDays(today, 1);
  if (target.period.end <= input.referenceAt) {
    addBlocker({
      code: 'PERIOD_ENDED',
      message: '이미 종료된 이용기간은 변경할 수 없습니다.',
      paymentId: input.targetPaymentId,
    });
  }
  const startChanged =
    target.period.start.getTime() !== proposed.start.getTime();
  if (
    (startChanged && (target.period.start < today || proposed.start < today)) ||
    (target.period.start <= today && proposed.end < tomorrow)
  ) {
    addBlocker({
      code: 'HISTORY_PROTECTED',
      message: '이미 지난 이용일을 이동하거나 삭제할 수 없습니다.',
      paymentId: input.targetPaymentId,
    });
  }

  const planned: PlannedPeriod[] = [
    {
      payment: target.payment,
      kind: 'DIRECT',
      before: target.period,
      after: proposed,
    },
  ];
  // Find adjacency in the stored timeline, never by the newly proposed dates.
  if (target.period.end.getTime() !== proposed.end.getTime()) {
    let previous = planned[0];
    while (true) {
      const next = payments.filter(
        ({ payment, period }) =>
          period &&
          payment.id !== previous.payment.id &&
          period.start.getTime() === previous.before.end.getTime(),
      );
      if (!next.length) break;
      if (next.length > 1) {
        addBlocker({
          code: 'EXISTING_OVERLAP',
          message: '같은 날짜에 시작하는 유료 이용기간이 중복되어 있습니다.',
          paymentId: previous.payment.id,
        });
        break;
      }
      const current = next[0];
      const after = range(
        previous.after.end,
        addSeoulDays(previous.after.end, current.period.days),
      );
      if (!after) {
        addBlocker({
          code: 'DATE_RANGE_UNSUPPORTED',
          message: '이후 이용기간을 지원하는 날짜 범위에 배치할 수 없습니다.',
          paymentId: current.payment.id,
        });
        break;
      }
      previous = {
        payment: current.payment,
        kind: 'REFLOW',
        before: current.period,
        after,
      };
      planned.push(previous);
    }
  }

  const plannedIds = new Set(planned.map(({ payment }) => payment.id));
  for (const candidate of planned) {
    const { payment, before, after } = candidate;
    if (
      candidate.kind === 'REFLOW' &&
      (before.start < today || after.start < today)
    ) {
      addBlocker({
        code: 'HISTORY_PROTECTED',
        message: '이미 시작된 과거 이용기간은 자동으로 이동할 수 없습니다.',
        paymentId: payment.id,
      });
    }
    if (payment.challengeLinked) {
      addBlocker({
        code: 'CHALLENGE_PROTECTED',
        message: '도전에 연결된 유료 이용기간은 별도 확인이 필요합니다.',
        paymentId: payment.id,
      });
    }
    if (payment.reviewRequired) {
      addBlocker({
        code: 'PAYMENT_REVIEW_REQUIRED',
        message: '결제 확인이 필요한 내역은 이용기간을 변경할 수 없습니다.',
        paymentId: payment.id,
      });
    }
    if (payment.hasRefundRecord) {
      addBlocker({
        code: 'REFUND_REVIEW_REQUIRED',
        message: '환불 기록이 있는 결제는 별도 확인이 필요합니다.',
        paymentId: payment.id,
      });
    }
    for (const other of payments) {
      if (!other.period || other.payment.id === payment.id) continue;
      if (overlaps(before, other.period)) {
        addBlocker({
          code: 'EXISTING_OVERLAP',
          message: '기존 유료 이용기간이 겹쳐 있어 먼저 확인이 필요합니다.',
          paymentId: payment.id,
        });
      }
      if (!plannedIds.has(other.payment.id) && overlaps(after, other.period)) {
        addBlocker({
          code: 'PAID_PERIOD_CONFLICT',
          message: '변경할 이용기간이 다른 유료 이용기간과 겹칩니다.',
          paymentId: other.payment.id,
        });
      }
    }
    for (const { grant, period } of grants) {
      if (!period || (!overlaps(before, period) && !overlaps(after, period)))
        continue;
      const ordinary = grant.type === MembershipGrantType.TRIAL;
      addBlocker({
        code: ordinary ? 'FREE_CREDIT_CONFLICT' : 'CHALLENGE_BENEFIT_CONFLICT',
        message: ordinary
          ? '무료 이용기간과 겹칩니다. 무료 이용권은 자동으로 이동하지 않습니다.'
          : '도전 혜택 이용기간과 겹쳐 별도 확인이 필요합니다.',
        paymentId: payment.id,
        grantId: grant.id,
      });
    }
  }

  // The access cache represents one contiguous window, not separate future
  // components. A leading wait until the sole future window is safe, but any
  // remaining internal gap would strand a later entitlement without promotion.
  // Include unchanged grants; do not manufacture access by bridging a gap.
  const changedPeriods = new Map(
    planned.map(({ payment, after }) => [payment.id, after]),
  );
  const survivingPeriods = [
    ...payments.map(
      ({ payment, period }) => changedPeriods.get(payment.id) ?? period,
    ),
    ...grants.map(({ period }) => period),
  ]
    .filter(
      (period): period is Range =>
        period !== null && period.end > input.referenceAt,
    )
    .sort((left, right) => left.start.getTime() - right.start.getTime());
  let windowEnd: Date | null = null;
  for (const period of survivingPeriods) {
    if (windowEnd && period.start > windowEnd) {
      addBlocker({
        code: 'ACCESS_WINDOW_GAP',
        message:
          '남아 있는 이용기간 사이에 공백이 생기는 변경은 아직 지원하지 않습니다. 이용기간을 연속되게 설정해주세요.',
      });
      break;
    }
    if (!windowEnd || period.end > windowEnd) windowEnd = period.end;
  }

  return finish(
    planned
      .filter(
        ({ before, after }) =>
          before.start.getTime() !== after.start.getTime() ||
          before.end.getTime() !== after.end.getTime(),
      )
      .map(({ payment, kind, before, after }) => ({
        paymentId: payment.id,
        kind,
        before: displayPeriod(before),
        after: displayPeriod(after),
        beforeDays: before.days,
        afterDays: after.days,
      })),
  );
}
