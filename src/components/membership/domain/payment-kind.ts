import { BadRequestException } from '@nestjs/common';
import { PaymentKind } from '@prisma/client';

type PaymentPlan = {
  kind: PaymentKind;
  planMonths: number | null;
};

// Server-side purpose check, never an inference from a payment's amount or dates.
export function assertMembershipPayment<T extends PaymentPlan>(
  payment: T,
): asserts payment is T & {
  kind: typeof PaymentKind.MEMBERSHIP;
  planMonths: number;
} {
  if (
    payment.kind !== PaymentKind.MEMBERSHIP ||
    !Number.isInteger(payment.planMonths) ||
    payment.planMonths === null ||
    payment.planMonths < 1
  ) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'PAYMENT_NOT_MEMBERSHIP',
      message: '이용권 결제만 처리할 수 있습니다. 결제 내역을 확인해주세요.',
    });
  }
}
