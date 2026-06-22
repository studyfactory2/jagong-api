import { Injectable } from '@nestjs/common';

type GatewayResult = {
  ok: boolean;
  stub?: boolean;
  paymentKey?: string;
  orderId?: string;
  amount?: number;
  status?: string;
  method?: string;
  approvedAt?: string;
  receiptUrl?: string;
};

type VerifyParams = {
  orderId: string; // our Payment.id = PortOne paymentId
  amount: number;
  pgKey?: string; // just for compatibility, unused by PortOne
};

type CancelParams = {
  paymentId: string; // our Payment.id = PortOne paymentId
  amount: number;
  reason?: string;
};

type PortOnePayment = {
  id?: string;
  status?: string;
  transactionId?: string;
  pgTxId?: string;
  amount?: {
    total?: number;
    cancelled?: number;
  };
  method?: {
    type?: string;
  };
  paidAt?: string;
  receiptUrl?: string;
};

@Injectable()
export class PaymentGatewayService {
  private readonly apiBase = 'https://api.portone.io';

  public async verify(params: VerifyParams): Promise<GatewayResult> {
    const secret = process.env.PORTONE_API_SECRET;

    if (!secret) {
      if (!this.isStubAllowed()) {
        console.error('[PG] verify failed: missing PORTONE_API_SECRET');
        return { ok: false };
      }

      console.log('[PG STUB] auto-approve ->', params.orderId, params.amount);
      return {
        ok: true,
        stub: true,
        paymentKey: `stub-${params.orderId}`,
        orderId: params.orderId,
        amount: params.amount,
        status: 'PAID',
        method: 'CARD',
        approvedAt: new Date().toISOString(),
      };
    }

    try {
      console.log('[PG] verify ->', params.orderId);

      const res = await fetch(
        `${this.apiBase}/payments/${encodeURIComponent(params.orderId)}`,
        {
          method: 'GET',
          headers: {
            Authorization: `PortOne ${secret}`,
          },
        },
      );

      if (!res.ok) {
        console.error('[PG] verify failed', await this.safeError(res));
        return { ok: false };
      }

      const data = (await res.json()) as PortOnePayment;
      const paid = data.status === 'PAID';
      const amountOk = data.amount?.total === params.amount;
      const cardOk = this.isCardPayment(data);

      if (!paid || !amountOk || !cardOk) {
        console.error('[PG] verify failed: payment mismatch', {
          status: data.status,
          total: data.amount?.total,
          expected: params.amount,
          method: data.method?.type,
        });
        return { ok: false };
      }

      return {
        ok: true,
        paymentKey: data.pgTxId ?? data.transactionId ?? data.id,
        orderId: data.id,
        amount: data.amount?.total,
        status: data.status,
        method: data.method?.type,
        approvedAt: data.paidAt,
        receiptUrl: data.receiptUrl,
      };
    } catch (err) {
      console.error('[PG] verify failed', err);
      return { ok: false };
    }
  }

  public async cancel(params: CancelParams): Promise<GatewayResult> {
    const secret = process.env.PORTONE_API_SECRET;

    if (!secret) {
      if (!this.isStubAllowed()) {
        console.error('[PG] cancel failed: missing PORTONE_API_SECRET');
        return { ok: false };
      }

      console.log('[PG STUB] auto-cancel ->', params.paymentId, params.amount);
      return { ok: true, stub: true };
    }

    try {
      console.log('[PG] cancel ->', params.paymentId, params.amount);

      const res = await fetch(
        `${this.apiBase}/payments/${encodeURIComponent(params.paymentId)}/cancel`,
        {
          method: 'POST',
          headers: {
            Authorization: `PortOne ${secret}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': this.idempotencyKey(params),
          },
          body: JSON.stringify({
            reason: params.reason ?? '회원 환불',
            amount: params.amount,
          }),
        },
      );

      if (!res.ok) {
        console.error('[PG] cancel failed', await this.safeError(res));
        return { ok: false };
      }

      return { ok: true };
    } catch (err) {
      console.error('[PG] cancel failed', err);
      return { ok: false };
    }
  }

  private isStubAllowed(): boolean {
    return (
      process.env.PAYMENT_STUB_ENABLED === 'true' &&
      process.env.NODE_ENV !== 'production'
    );
  }

  private isCardPayment(payment: PortOnePayment): boolean {
    const type = payment.method?.type;

    return (
      type === 'PaymentMethodCard' ||
      type === 'CARD' ||
      type?.toLowerCase().includes('card') === true
    );
  }

  private idempotencyKey(params: CancelParams): string {
    return `"refund-${params.paymentId}-${params.amount}"`;
  }

  private async safeError(res: Response): Promise<string> {
    try {
      return JSON.stringify(await res.json());
    } catch {
      return `${res.status} ${res.statusText}`;
    }
  }
}
