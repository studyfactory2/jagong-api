import { Transform, Type } from 'class-transformer';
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
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { MembershipGrantPurpose, PaymentStatus } from '@prisma/client';
import { PaginationQuery } from '../common/pagination';

class PaymentPriceConfirmationInput {
  // Omission keeps legacy clients working; preserve explicit JSON types.
  @ValidateIf((_, value) => value !== undefined)
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsInt({ message: '확인한 결제 금액은 정수로 입력해주세요.' })
  @Min(1, { message: '확인한 결제 금액은 1원 이상이어야 합니다.' })
  @Max(2147483647, {
    message: '확인한 결제 금액은 2147483647원 이하여야 합니다.',
  })
  expectedAmount?: number;
}

export class CheckoutInput extends PaymentPriceConfirmationInput {
  @IsInt()
  @IsIn([1, 2, 3], { message: '플랜은 1, 2, 3개월만 가능합니다.' })
  planMonths: number;
}

export class ConsultationCheckoutInput extends PaymentPriceConfirmationInput {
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
export class ManualPaymentInput extends PaymentPriceConfirmationInput {
  @IsString()
  @IsUUID('4')
  requestId: string;

  @IsString()
  @IsUUID()
  userId: string;

  @IsInt()
  @IsIn([1, 2, 3])
  planMonths: number;

  // Only omission means absent; do not coerce explicit JSON values to strings.
  @ValidateIf((_, value) => value !== undefined)
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString()
  @Matches(/\S/, { message: '입금자명을 입력해주세요.' })
  @MaxLength(30)
  depositorName?: string;

  @IsDateString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '결제일은 YYYY-MM-DD 형식이어야 합니다.',
  })
  paidAt: string;

  @IsDateString()
  startDate: string;

  // Only omission means zero; preserve JSON types despite implicit conversion.
  @ValidateIf((_, value) => value !== undefined)
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsInt({ message: '추가 금액은 정수로 입력해주세요.' })
  @Min(0, { message: '추가 금액은 0원 이상이어야 합니다.' })
  @Max(2147483647, { message: '추가 금액은 2147483647원 이하여야 합니다.' })
  extraAmount?: number;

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

// 관리자: 이용기간 없이 금액만 기록하는 수동 결제
export class ManualAmountPaymentInput {
  @IsString()
  @IsUUID('4')
  requestId: string;

  @IsString()
  @IsUUID()
  userId: string;

  // The entered total is authoritative; never coerce JSON strings/booleans.
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsInt({ message: '결제 금액은 정수로 입력해주세요.' })
  @Min(1, { message: '결제 금액은 1원 이상이어야 합니다.' })
  @Max(2147483647, { message: '결제 금액은 2147483647원 이하여야 합니다.' })
  amount: number;

  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsString()
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: '결제일은 YYYY-MM-DD 형식이어야 합니다.',
  })
  paidAt: string;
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

  // Omission is legacy/unclassified, never an implicit promotional opt-in.
  @ValidateIf((_, value) => value !== undefined)
  @Type(() => Object)
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key], {
    toClassOnly: true,
  })
  @IsEnum(MembershipGrantPurpose, {
    message: '무료 이용권 구분은 UNCLASSIFIED 또는 PROMOTIONAL이어야 합니다.',
  })
  purpose?: MembershipGrantPurpose;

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
