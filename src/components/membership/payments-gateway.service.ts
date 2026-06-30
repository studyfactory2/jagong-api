import { Injectable } from '@nestjs/common';

type GatewayResult = {
  ok: boolean;
  stub?: boolean;
  paymentKey?: string;
  orderId?: string;
  amount?: number;
  status?: string;
  method?: string;
  currency?: string;
  approvedAt?: string;
  receiptUrl?: string;
};

type VerifyParams = {
  orderId: string; // our Payment.id = PortOne paymentId
  amount: number;
  pgKey?: string; // just for compatibility, unused by PortOne
};

type PortOnePayment = {
  id?: string;
  status?: string;
  transactionId?: string;
  pgTxId?: string;
  currency?: string;
  amount?: {
    total?: number;
    cancelled?: number;
    currency?: string;
  };
  method?: {
    type?: string;
    provider?: string;
    easyPayMethod?: {
      type?: string;
    };
  };
  paidAt?: string;
  receiptUrl?: string;
};

@Injectable()
export class PaymentGatewayService {
  private readonly apiBase = 'https://api.portone.io';
  private readonly verifyTimeoutMs = 10_000;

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
          signal: AbortSignal.timeout(this.verifyTimeoutMs),
        },
      );

      if (!res.ok) {
        console.error('[PG] verify failed', await this.safeError(res));
        return { ok: false };
      }

      const data = (await res.json()) as PortOnePayment;
      const currency = data.currency ?? data.amount?.currency;
      const idOk = data.id === params.orderId;
      const paid = data.status === 'PAID';
      const amountOk = data.amount?.total === params.amount;
      const currencyOk = currency === 'KRW';
      const cardOk = this.isAllowedCardPayment(data);

      if (!idOk || !paid || !amountOk || !currencyOk || !cardOk) {
        console.error('[PG] verify failed: payment mismatch', {
          id: data.id,
          expectedId: params.orderId,
          status: data.status,
          total: data.amount?.total,
          expected: params.amount,
          currency,
          method: data.method?.type,
          easyPayProvider: data.method?.provider,
          easyPayMethod: data.method?.easyPayMethod?.type,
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
        currency,
        approvedAt: data.paidAt,
        receiptUrl: data.receiptUrl,
      };
    } catch (err) {
      console.error('[PG] verify failed', err);
      return { ok: false };
    }
  }

  private isStubAllowed(): boolean {
    return (
      process.env.PAYMENT_STUB_ENABLED === 'true' &&
      process.env.NODE_ENV !== 'production'
    );
  }

  private isAllowedCardPayment(payment: PortOnePayment): boolean {
    const type = payment.method?.type;

    return type === 'PaymentMethodCard' || type === 'CARD';
  }

  private async safeError(res: Response): Promise<string> {
    try {
      return JSON.stringify(await res.json());
    } catch {
      return `${res.status} ${res.statusText}`;
    }
  }
}
