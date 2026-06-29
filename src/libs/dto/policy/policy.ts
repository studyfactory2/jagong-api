export const CURRENT_POLICY_VERSION = '2026-06-29';

export const REGISTRATION_REQUIRED_POLICIES = [
  'terms',
  'privacy',
  'refund',
  'camera',
  'operation',
] as const;

export const CONSULTATION_REQUIRED_POLICIES = ['privacy'] as const;

export type RegistrationRequiredPolicy =
  (typeof REGISTRATION_REQUIRED_POLICIES)[number];

export type ConsultationRequiredPolicy =
  (typeof CONSULTATION_REQUIRED_POLICIES)[number];

export interface CurrentPolicyDto {
  version: string;
  registrationRequired: readonly RegistrationRequiredPolicy[];
  consultationRequired: readonly ConsultationRequiredPolicy[];
}
