import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  CONSULTATION_REQUIRED_POLICIES,
  ConsentContext,
  CurrentPolicyDto,
  OPTIONAL_POLICIES,
  PolicyDocumentDto,
  PolicyMetaDto,
  REGISTRATION_REQUIRED_POLICIES,
} from '../../libs/dto/policy/policy';
import {
  POLICY_DOCUMENTS,
  PolicyKey,
} from '../../libs/dto/policy/policy-documents';
import {
  ConsultationPolicyConsentInput,
  RegistrationPolicyConsentInput,
} from '../../libs/dto/policy/policy.input';

@Injectable()
export class PolicyService {
  public getCurrentPolicy(): CurrentPolicyDto {
    return {
      version: this.currentVersion(),
      pdfUrl: this.currentPdfUrl(),
      registration: REGISTRATION_REQUIRED_POLICIES.map((key) =>
        this.toMeta(key, true),
      ),
      consultation: CONSULTATION_REQUIRED_POLICIES.map((key) =>
        this.toMeta(key, true),
      ),
      optional: OPTIONAL_POLICIES.map((key) => this.toMeta(key, false)),
    };
  }

  public getPolicyDocument(key: string): PolicyDocumentDto {
    if (!this.isPolicyKey(key)) {
      throw new NotFoundException('약관을 찾을 수 없습니다.');
    }

    const doc = POLICY_DOCUMENTS[key];
    return {
      key: doc.key,
      title: doc.title,
      summary: doc.summary,
      version: this.currentVersion(),
      pdfUrl: this.currentPdfUrl(),
      required: {
        registration: this.isRequiredFor(key, REGISTRATION_REQUIRED_POLICIES),
        consultation: this.isRequiredFor(key, CONSULTATION_REQUIRED_POLICIES),
      },
      sections: doc.sections,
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
    context?: ConsentContext,
  ) {
    this.assertConsultationConsent(input);

    return await tx.policyConsent.create({
      data: {
        consultationId,
        policyVersion: input.policyVersion,
        privacyAgreed: true,
        requiredAgreedAt: new Date(),
        ipAddress: context?.ipAddress ?? null,
        userAgent: this.trimUserAgent(context?.userAgent),
      },
    });
  }

  public async recordRegistrationConsent(
    tx: Prisma.TransactionClient,
    userId: string,
    input: RegistrationPolicyConsentInput,
    context?: ConsentContext,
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
        ipAddress: context?.ipAddress ?? null,
        userAgent: this.trimUserAgent(context?.userAgent),
      },
    });
  }

  private toMeta(key: PolicyKey, required: boolean): PolicyMetaDto {
    const doc = POLICY_DOCUMENTS[key];
    return { key, title: doc.title, summary: doc.summary, required };
  }

  private isPolicyKey(key: string): key is PolicyKey {
    return Object.prototype.hasOwnProperty.call(POLICY_DOCUMENTS, key);
  }

  private isRequiredFor(key: string, list: readonly string[]): boolean {
    return list.includes(key);
  }

  private trimUserAgent(userAgent?: string | null): string | null {
    if (!userAgent) return null;
    return userAgent.slice(0, 500);
  }

  private currentVersion(): string {
    return this.requiredEnv('POLICY_VERSION');
  }

  private currentPdfUrl(): string {
    return this.requiredEnv('POLICY_PDF_URL');
  }

  private requiredEnv(name: string): string {
    const value = process.env[name]?.trim();
    if (!value) {
      throw new InternalServerErrorException(`${name} is not configured`);
    }
    return value;
  }

  private assertCurrentVersion(policyVersion: string): void {
    if (policyVersion !== this.currentVersion()) {
      throw new BadRequestException(
        '최신 약관을 확인한 뒤 다시 동의해 주세요.',
      );
    }
  }
}
