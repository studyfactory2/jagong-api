import { PolicyKey } from './policy-documents';

export const REGISTRATION_REQUIRED_POLICIES = [
  'terms',
  'privacy',
  'refund',
  'camera',
  'operation',
] as const;

export const CONSULTATION_REQUIRED_POLICIES = ['privacy'] as const;
export const OPTIONAL_POLICIES = ['marketing'] as const;

export type RegistrationRequiredPolicy =
  (typeof REGISTRATION_REQUIRED_POLICIES)[number];

export type ConsultationRequiredPolicy =
  (typeof CONSULTATION_REQUIRED_POLICIES)[number];
export type OptionalPolicy = (typeof OPTIONAL_POLICIES)[number];

export interface ConsentContext {
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface PolicyMetaDto {
  key: PolicyKey;
  title: string;
  summary: string;
  required: boolean;
}

export interface CurrentPolicyDto {
  version: string;
  pdfUrl: string;
  registration: PolicyMetaDto[];
  consultation: PolicyMetaDto[];
  optional: PolicyMetaDto[];
}

export interface PolicyDocumentDto {
  key: PolicyKey;
  title: string;
  summary: string;
  version: string;
  pdfUrl: string;
  required: {
    registration: boolean;
    consultation: boolean;
  };
  sections: readonly PolicySectionDto[];
}

export interface PolicySectionDto {
  heading: string;
  body: string;
  table?: PolicyTableDto;
  footer?: string;
}

export interface PolicyTableDto {
  headers: readonly string[];
  rows: readonly (readonly string[])[];
}
