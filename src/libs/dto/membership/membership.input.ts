import {
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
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

  @IsOptional()
  @IsInt()
  @Min(0)
  discountAmount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  discountReason?: string;
}

export class ReplaceConsultationCheckoutInput extends ConsultationCheckoutInput {
  @IsString()
  @IsUUID()
  paymentId: string;
}

export class ConfirmPaymentInput {
  @IsString()
  @IsUUID()
  paymentId: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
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
  @IsUUID('4')
  requestId: string;

  @IsString()
  @IsUUID()
  userId: string;

  @IsInt()
  @IsIn([1, 2, 3])
  planMonths: number;

  @IsString()
  @Matches(/\S/, { message: '입금자명을 입력해주세요.' })
  @MaxLength(30)
  depositorName: string;

  @IsDateString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '결제일은 YYYY-MM-DD 형식이어야 합니다.',
  })
  paidAt: string;

  @IsDateString()
  startDate: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  discountAmount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  discountReason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  adminMemo?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  receiptUrl?: string; // Optional uploaded image key or external receipt URL.
}

// 관리자: 외부에서 완료한 환불 기록
export class ManualRefundInput {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  externalReference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  evidence?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  memo?: string;
}

// 관리자: 무료 이용권/보상 기간 부여
export class GrantFreeTrialInput {
  @IsString()
  @IsUUID()
  userId: string;

  @IsInt()
  @IsIn([1, 3, 5, 7], { message: '무료 이용일은 1, 3, 5, 7일만 가능합니다.' })
  days: number;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  adminMemo?: string;
}

// 관리자: 영수증 사진 첨부
export class AttachReceiptInput {
  @IsString()
  @MaxLength(500)
  receiptUrl: string;
}

// 관리자: 결제 목록 필터
export class GetPaymentsInput extends PaginationQuery {
  @IsOptional()
  @IsEnum(PaymentStatus)
  status?: PaymentStatus;

  @IsOptional()
  @IsString()
  @IsUUID()
  userId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  text?: string;
}
