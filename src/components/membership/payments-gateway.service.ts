import { Injectable } from '@nestjs/common';

// PG 래퍼 (토스페이먼츠 예정). 키 없으면 stub — 알림톡과 동일 패턴.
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

type TossPaymentResponse = {
  paymentKey?: string;
  orderId?: string;
  totalAmount?: number;
  status?: string;
  method?: string;
  approvedAt?: string;
  receipt?: { url?: string };
};

@Injectable()
export class PaymentGatewayService {
  private readonly confirmUrl =
    'https://api.tosspayments.com/v1/payments/confirm';
  private readonly apiUrl = 'https://api.tosspayments.com/v1/payments';

  // 카드 결제 승인 검증
  public async verify(params: {
    pgKey?: string;
    orderId: string;
    amount: number;
  }): Promise<GatewayResult> {
    const secret = process.env.PG_SECRET_KEY;

    if (!secret) {
      if (process.env.NODE_ENV === 'production') {
        console.error('[PG] verify failed: missing PG_SECRET_KEY');
        return { ok: false };
      }
      console.log('[PG STUB] auto-approve →', params.orderId, params.amount);
      return { ok: true, stub: true };
    }

    if (!params.pgKey) {
      console.error('[PG] verify failed: missing payment key');
      return { ok: false };
    }

    try {
      console.log('[PG] verify →', params.orderId);
      const res = await fetch(this.confirmUrl, {
        method: 'POST',
        headers: {
          Authorization: this.basicAuth(secret),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          paymentKey: params.pgKey,
          orderId: params.orderId,
          amount: params.amount,
        }),
      });

      if (!res.ok) {
        console.error('[PG] verify failed', await this.safeError(res));
        return { ok: false };
      }

      const data = (await res.json()) as TossPaymentResponse;
      if (!this.isValidConfirm(data, params)) {
        console.error('[PG] verify failed: payment data mismatch', data);
        return { ok: false };
      }

      return {
        ok: true,
        paymentKey: data.paymentKey,
        orderId: data.orderId,
        amount: data.totalAmount,
        status: data.status,
        method: data.method,
        approvedAt: data.approvedAt,
        receiptUrl: data.receipt?.url,
      };
    } catch (err) {
      console.error('[PG] verify failed', err);
      return { ok: false };
    }
  }

  // 결제 취소/환불 (부분 환불 가능)
  public async cancel(params: {
    pgTxId?: string | null;
    amount: number;
    reason?: string;
  }): Promise<GatewayResult> {
    const secret = process.env.PG_SECRET_KEY;

    if (!secret) {
      if (process.env.NODE_ENV === 'production') {
        console.error('[PG] cancel failed: missing PG_SECRET_KEY');
        return { ok: false };
      }
      console.log('[PG STUB] auto-cancel →', params.pgTxId, params.amount);
      return { ok: true, stub: true };
    }

    if (!params.pgTxId) {
      console.error('[PG] cancel failed: missing payment key');
      return { ok: false };
    }

    try {
      console.log('[PG] cancel →', params.pgTxId, params.amount);
      const res = await fetch(
        `${this.apiUrl}/${encodeURIComponent(params.pgTxId)}/cancel`,
        {
          method: 'POST',
          headers: {
            Authorization: this.basicAuth(secret),
            'Content-Type': 'application/json',
            'Idempotency-Key': this.idempotencyKey(params),
          },
          body: JSON.stringify({
            cancelReason: params.reason ?? '회원 환불',
            cancelAmount: params.amount,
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

  private basicAuth(secret: string): string {
    return `Basic ${Buffer.from(`${secret}:`).toString('base64')}`;
  }

  private isValidConfirm(
    data: TossPaymentResponse,
    params: { pgKey?: string; orderId: string; amount: number },
  ): boolean {
    return (
      data.paymentKey === params.pgKey &&
      data.orderId === params.orderId &&
      data.totalAmount === params.amount &&
      data.status === 'DONE' &&
      data.method === '카드'
    );
  }

  private idempotencyKey(params: {
    pgTxId?: string | null;
    amount: number;
  }): string {
    return `refund-${params.pgTxId ?? 'manual'}-${params.amount}`;
  }

  private async safeError(res: Response): Promise<string> {
    try {
      return await res.text();
    } catch {
      return `${res.status} ${res.statusText}`;
    }
  }
}
