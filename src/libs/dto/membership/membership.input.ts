import {
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
} from 'class-validator';
import { PaymentStatus } from '@prisma/client';
import { PaginationQuery } from '../common/pagination';

export class CheckoutInput {
  @IsInt()
  @IsIn([1, 2, 3], { message: '플랜은 1, 2, 3개월만 가능합니다.' })
  planMonths: number;
}

export class ConsultationCheckoutInput {
  @IsInt()
  @IsIn([1, 2, 3], { message: '플랜은 1, 2, 3개월만 가능합니다.' })
  planMonths: number;

  @IsDateString()
  startDate: string;
}

export class ConfirmPaymentInput {
  @IsString()
  paymentId: string;

  @IsOptional()
  @IsString()
  pgKey?: string; // PG paymentKey / 거래 ID
}

export class PortOneWebhookInput {
  @IsOptional()
  @IsString()
  type?: string;

  @IsOptional()
  @IsString()
  paymentId?: string;

  @IsOptional()
  @IsObject()
  data?: Record<string, unknown>;
}

// 관리자: 계좌이체 등 수동 결제 기록
export class ManualPaymentInput {
  @IsString()
  userId: string;

  @IsInt()
  @IsIn([1, 2, 3])
  planMonths: number;

  @IsString()
  depositorName: string;

  @IsDateString()
  paidAt: string;

  @IsOptional()
  @IsString()
  adminMemo?: string;

  @IsOptional()
  @IsString()
  receiptUrl?: string; // Optional uploaded image key or external receipt URL.
}

// 관리자: 영수증 사진 첨부
export class AttachReceiptInput {
  @IsString()
  receiptUrl: string;
}

// 관리자: 결제 목록 필터
export class GetPaymentsInput extends PaginationQuery {
  @IsOptional()
  @IsEnum(PaymentStatus)
  status?: PaymentStatus;

  @IsOptional()
  @IsString()
  userId?: string;

  @IsOptional()
  @IsString()
  text?: string;
}
