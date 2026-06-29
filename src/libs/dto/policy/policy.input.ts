import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class PolicyVersionInput {
  @IsNotEmpty()
  @IsString()
  @MaxLength(30)
  policyVersion: string;
}

export class ConsultationPolicyConsentInput extends PolicyVersionInput {
  @IsBoolean()
  privacyAgreed: boolean;
}

export class RegistrationPolicyConsentInput extends ConsultationPolicyConsentInput {
  @IsBoolean()
  termsAgreed: boolean;

  @IsBoolean()
  refundAgreed: boolean;

  @IsBoolean()
  cameraAgreed: boolean;

  @IsBoolean()
  operationAgreed: boolean;

  @IsOptional()
  @IsBoolean()
  marketingAgreed?: boolean;
}
