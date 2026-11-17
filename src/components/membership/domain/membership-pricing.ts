import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  CURRENT_REFUND_MONTHLY_BASE,
  DAY_MS,
} from '../../../libs/dto/membership/plans';
import { startOfSeoulDay } from '../../../libs/seoul-time';

export type RefundCalculation = {
  amount: number;
  refundAmount: number;
  refundCharge: number;
  refundUsedDays: number;
};

export type PaymentPricing = {
  amount: number;
  baseAmount: number;
  extraAmount: number;
  discountAmount: number;
  discountReason: string | null;
  discountedById: string | null;
  refundMonthlyBase: number;
};

type DiscountRequest = {
  discountAmount?: number;
  discountReason?: string;
};

type DiscountPolicy = Readonly<{ requireReason: boolean }>;

// Compare only: never use the client acknowledgment to set a payment's amount.
export function assertPaymentPriceConfirmation(
  amount: number,
  expectedAmount?: number,
): void {
  if (expectedAmount === undefined) return;
  if (
    !Number.isSafeInteger(expectedAmount) ||
    expectedAmount < 1 ||
    expectedAmount > 2147483647
  ) {
    throw new BadRequestException(
      '확인한 결제 금액은 1원 이상 2147483647원 이하의 정수로 입력해주세요.',
    );
  }
  if (expectedAmount !== amount) {
    throw new ConflictException({
      statusCode: 409,
      code: 'PAYMENT_PRICE_CHANGED',
      message:
        '확인한 결제 금액과 처리할 금액이 다릅니다. 결제 내역 또는 최신 금액을 확인한 후 다시 시도해주세요.',
    });
  }
}

export function calculateRefund(
  amount: number,
  refundMonthlyBase: number,
  periodStart: Date | null,
  periodEnd: Date | null,
  referenceAt: Date = new Date(),
): RefundCalculation {
  const normalizedStart = periodStart ? startOfSeoulDay(periodStart) : null;
  const normalizedEnd = periodEnd ? startOfSeoulDay(periodEnd) : null;
  if (!normalizedStart || !normalizedEnd || referenceAt <= normalizedStart) {
    return {
      amount,
      refundUsedDays: 0,
      refundCharge: 0,
      refundAmount: amount,
    };
  }

  const effectiveEnd =
    normalizedEnd < referenceAt ? normalizedEnd : referenceAt;
  const usedDays = Math.max(
    0,
    Math.ceil((effectiveEnd.getTime() - normalizedStart.getTime()) / DAY_MS),
  );
  const charge = Math.min(
    amount,
    Math.round((refundMonthlyBase * usedDays) / 30),
  );

  return {
    amount,
    refundUsedDays: usedDays,
    refundCharge: charge,
    refundAmount: Math.max(0, amount - charge),
  };
}

// Stable request facts for replay checks; catalog limits apply only to new quotes.
export function normalizePaymentDiscount(
  input: DiscountRequest = {},
  adminId?: string,
  policy: DiscountPolicy = { requireReason: true },
): Pick<
  PaymentPricing,
  'discountAmount' | 'discountReason' | 'discountedById'
> {
  const discountAmount = input.discountAmount ?? 0;
  if (!Number.isInteger(discountAmount) || discountAmount < 0) {
    throw new BadRequestException('할인 금액은 0원 이상의 정수여야 합니다.');
  }

  const discountReason = input.discountReason?.trim() || null;
  if (discountAmount > 0 && !discountReason && policy.requireReason) {
    throw new BadRequestException('할인 적용 시 할인 사유를 입력해주세요.');
  }
  if (discountAmount > 0 && !adminId) {
    throw new BadRequestException('할인 처리 관리자 정보가 필요합니다.');
  }

  return {
    discountAmount,
    discountReason: discountAmount > 0 ? discountReason : null,
    discountedById: discountAmount > 0 ? (adminId ?? null) : null,
  };
}

export function createPaymentPricing(
  plan: { total: number },
  input: DiscountRequest = {},
  adminId?: string,
  policy: DiscountPolicy = { requireReason: true },
): PaymentPricing {
  const discount = normalizePaymentDiscount(input, adminId, policy);
  if (discount.discountAmount >= plan.total) {
    throw new BadRequestException(
      '할인 금액은 이용권 정상가보다 작아야 합니다. 무료 이용은 체험권으로 등록해주세요.',
    );
  }

  return {
    amount: plan.total - discount.discountAmount,
    baseAmount: plan.total,
    extraAmount: 0,
    ...discount,
    refundMonthlyBase: CURRENT_REFUND_MONTHLY_BASE,
  };
}

// Stable request validation only; catalog-based total limits belong to new orders.
export function normalizeManualPaymentExtraAmount(value?: number): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0 || value > 2147483647) {
    throw new BadRequestException(
      '추가 금액은 0원 이상 2147483647원 이하의 정수로 입력해주세요.',
    );
  }
  return value;
}

export function createManualPaymentPricing(
  plan: { total: number },
  input: DiscountRequest & { extraAmount?: number },
  adminId: string,
): PaymentPricing {
  const extraAmount = normalizeManualPaymentExtraAmount(input.extraAmount);
  const pricing = createPaymentPricing(plan, input, adminId, {
    requireReason: false,
  });
  if (extraAmount > 0 && pricing.discountAmount > 0) {
    throw new BadRequestException(
      '할인과 추가 금액은 한 결제에 동시에 적용할 수 없습니다.',
    );
  }
  if (extraAmount > 0 && !adminId) {
    throw new BadRequestException('추가 금액 처리 관리자 정보가 필요합니다.');
  }
  const amount = pricing.amount + extraAmount;
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 2147483647) {
    throw new BadRequestException(
      '최종 결제 금액은 1원 이상 2147483647원 이하여야 합니다.',
    );
  }
  return { ...pricing, amount, extraAmount };
}
