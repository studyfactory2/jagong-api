import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  CONSULTATION_REQUIRED_POLICIES,
  CURRENT_POLICY_VERSION,
  CurrentPolicyDto,
  REGISTRATION_REQUIRED_POLICIES,
} from '../../libs/dto/policy/policy';
import {
  ConsultationPolicyConsentInput,
  RegistrationPolicyConsentInput,
} from '../../libs/dto/policy/policy.input';

@Injectable()
export class PolicyService {
  public getCurrentPolicy(): CurrentPolicyDto {
    return {
      version: CURRENT_POLICY_VERSION,
      registrationRequired: REGISTRATION_REQUIRED_POLICIES,
      consultationRequired: CONSULTATION_REQUIRED_POLICIES,
    };
  }

  public assertConsultationConsent(
    input: ConsultationPolicyConsentInput,
  ): void {
    this.assertCurrentVersion(input.policyVersion);
    if (!input.privacyAgreed) {
      throw new BadRequestException('개인정보 수집 및 이용에 동의해 주세요.');
    }
  }

  public assertRegistrationConsent(
    input: RegistrationPolicyConsentInput,
  ): void {
    this.assertCurrentVersion(input.policyVersion);

    if (
      !input.termsAgreed ||
      !input.privacyAgreed ||
      !input.refundAgreed ||
      !input.cameraAgreed ||
      !input.operationAgreed
    ) {
      throw new BadRequestException('필수 약관 및 정책에 동의해 주세요.');
    }
  }

  public async recordConsultationConsent(
    tx: Prisma.TransactionClient,
    consultationId: string,
    input: ConsultationPolicyConsentInput,
  ) {
    this.assertConsultationConsent(input);

    return await tx.policyConsent.create({
      data: {
        consultationId,
        policyVersion: input.policyVersion,
        privacyAgreed: true,
        requiredAgreedAt: new Date(),
      },
    });
  }

  public async recordRegistrationConsent(
    tx: Prisma.TransactionClient,
    userId: string,
    input: RegistrationPolicyConsentInput,
  ) {
    this.assertRegistrationConsent(input);

    return await tx.policyConsent.create({
      data: {
        userId,
        policyVersion: input.policyVersion,
        termsAgreed: true,
        privacyAgreed: true,
        refundAgreed: true,
        cameraAgreed: true,
        operationAgreed: true,
        marketingAgreed: input.marketingAgreed ?? false,
        marketingAgreedAt: input.marketingAgreed ? new Date() : null,
        requiredAgreedAt: new Date(),
      },
    });
  }

  private assertCurrentVersion(policyVersion: string): void {
    if (policyVersion !== CURRENT_POLICY_VERSION) {
      throw new BadRequestException(
        '최신 약관을 확인한 뒤 다시 동의해 주세요.',
      );
    }
  }
}
