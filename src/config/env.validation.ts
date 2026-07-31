type EnvConfig = Record<string, unknown>;

const ALWAYS_REQUIRED = ['DATABASE_URL', 'JWT_SECRET'];

const PRODUCTION_REQUIRED = [
  'CORS_ORIGINS',
  'POLICY_VERSION',
  'POLICY_PDF_URL',
  'PORTONE_API_SECRET',
  'PORTONE_WEBHOOK_SECRET',
  'LIVEKIT_URL',
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
  'STORAGE_ENDPOINT',
  'STORAGE_BUCKET',
  'STORAGE_ACCESS_KEY',
  'STORAGE_SECRET_KEY',
  'SOLAPI_API_KEY',
  'SOLAPI_API_SECRET',
  'SOLAPI_PF_ID',
  'SOLAPI_SENDER',
  'SOLAPI_TEMPLATE_CONFIRM_PHONE',
  'SOLAPI_TEMPLATE_CONFIRM_VIDEO',
];

function valueOf(config: EnvConfig, key: string): string {
  const value = config[key];
  return typeof value === 'string' ? value.trim() : '';
}

function hasValue(config: EnvConfig, key: string): boolean {
  return valueOf(config, key).length > 0;
}

export function validateEnv(config: EnvConfig) {
  const isProduction = valueOf(config, 'NODE_ENV') === 'production';
  const required = isProduction
    ? [...ALWAYS_REQUIRED, ...PRODUCTION_REQUIRED]
    : ALWAYS_REQUIRED;
  const missing = required.filter((key) => !hasValue(config, key));

  if (missing.length > 0) {
    throw new Error(`Missing required env vars: ${missing.join(', ')}`);
  }

  if (isProduction && valueOf(config, 'JWT_SECRET').length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters in production');
  }

  if (isProduction && valueOf(config, 'PAYMENT_STUB_ENABLED') === 'true') {
    throw new Error('PAYMENT_STUB_ENABLED must not be true in production');
  }

  const liveKitUrl = valueOf(config, 'LIVEKIT_URL');
  if (liveKitUrl) {
    let protocol = '';
    try {
      protocol = new URL(liveKitUrl).protocol;
    } catch {
      throw new Error('LIVEKIT_URL must be an absolute URL');
    }
    if (!['ws:', 'wss:', 'http:', 'https:'].includes(protocol)) {
      throw new Error('LIVEKIT_URL must use ws, wss, http, or https protocol');
    }
  }

  const corsOrigins = valueOf(config, 'CORS_ORIGINS');
  if (
    isProduction &&
    corsOrigins.split(',').some((origin) => origin.trim() === '*')
  ) {
    throw new Error('CORS_ORIGINS must not contain "*" in production');
  }

  return config;
}
