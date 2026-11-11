import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  addSeoulDays,
  seoulDateOnly,
  startOfSeoulDay,
} from '../../../libs/seoul-time';

const PREFIX = 'mpp1';
const PURPOSE = 'membership-period-preview';
const KEY_CONTEXT = 'jagong.membership.period-preview.v1';
const MAX_AGE_MS = 5 * 60 * 1000;
const MAX_TOKEN_LENGTH = 4096;
const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const CONTEXT_KEYS = [
  'actorId',
  'memberId',
  'targetPaymentId',
  'requestHash',
  'snapshotHash',
  'proposalHash',
] as const;
const PAYLOAD_KEYS = [
  ...CONTEXT_KEYS,
  'version',
  'purpose',
  'seoulDate',
  'issuedAt',
  'expiresAt',
];

export type MembershipPeriodPreviewReceiptContext = {
  actorId: string;
  memberId: string;
  targetPaymentId: string;
  requestHash: string;
  snapshotHash: string;
  proposalHash: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  const actual = Object.keys(value);
  return (
    Object.getOwnPropertySymbols(value).length === 0 &&
    actual.length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function validContext(
  value: unknown,
): value is MembershipPeriodPreviewReceiptContext {
  return (
    isRecord(value) &&
    hasExactKeys(value, CONTEXT_KEYS) &&
    ['actorId', 'memberId', 'targetPaymentId'].every(
      (key) => typeof value[key] === 'string' && UUID_V4.test(value[key]),
    ) &&
    ['requestHash', 'snapshotHash', 'proposalHash'].every(
      (key) => typeof value[key] === 'string' && HASH.test(value[key]),
    )
  );
}

function signingKey(secret: unknown): Buffer {
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new TypeError(
      'Membership preview signing configuration is unavailable',
    );
  }
  // A receipt cannot be used as an auth JWT, even though configuration is shared.
  return createHmac('sha256', secret).update(KEY_CONTEXT).digest();
}

function calendarDate(value: Date): string {
  if (
    !(value instanceof Date) ||
    !Number.isSafeInteger(value.getTime()) ||
    value.getTime() < 0
  ) {
    throw new RangeError('Invalid membership preview receipt time');
  }
  const date = seoulDateOnly(value).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new RangeError('Unsupported membership preview receipt date');
  }
  return date;
}

function expiryFor(issuedAt: Date): number {
  return Math.min(
    issuedAt.getTime() + MAX_AGE_MS,
    addSeoulDays(startOfSeoulDay(issuedAt), 1).getTime(),
  );
}

function canonical(value: unknown, ancestors: Set<object>): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new TypeError('Non-finite preview value');
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime()))
      throw new TypeError('Invalid preview date');
    return JSON.stringify(value.toISOString());
  }
  if (typeof value !== 'object' || !value) {
    throw new TypeError('Unsupported preview value');
  }
  if (ancestors.has(value)) throw new TypeError('Cyclic preview value');
  if (Object.getOwnPropertySymbols(value).length) {
    throw new TypeError('Symbol keys are not supported in preview values');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.keys(value).length !== value.length) {
        throw new TypeError(
          'Sparse or extended preview arrays are not supported',
        );
      }
      const items: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const property = Object.getOwnPropertyDescriptor(value, String(index));
        if (!property || !('value' in property)) {
          throw new TypeError('Invalid preview array item');
        }
        items.push(canonical(property.value, ancestors));
      }
      return `[${items.join(',')}]`;
    }
    if (!isRecord(value)) throw new TypeError('Unsupported preview object');
    const items = Object.keys(value)
      .sort()
      .map((key) => {
        const property = Object.getOwnPropertyDescriptor(value, key);
        if (!property || !('value' in property)) {
          throw new TypeError('Preview accessors are not supported');
        }
        return `${JSON.stringify(key)}:${canonical(property.value, ancestors)}`;
      });
    return `{${items.join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

export function hashMembershipPeriodPreviewValue(value: unknown): string {
  return createHash('sha256').update(canonical(value, new Set())).digest('hex');
}

export function issueMembershipPeriodPreviewReceipt(
  context: MembershipPeriodPreviewReceiptContext,
  secret: string,
  now: Date = new Date(),
): { previewToken: string; previewExpiresAt: string } {
  const key = signingKey(secret);
  if (!validContext(context))
    throw new TypeError('Invalid membership preview context');
  const seoulDate = calendarDate(now);
  const expiresAt = expiryFor(now);
  const payload = {
    ...context,
    version: 1,
    purpose: PURPOSE,
    seoulDate,
    issuedAt: now.getTime(),
    expiresAt,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const signature = createHmac('sha256', key)
    .update(`${PREFIX}.${encoded}`)
    .digest('base64url');
  return {
    previewToken: `${PREFIX}.${encoded}.${signature}`,
    previewExpiresAt: new Date(expiresAt).toISOString(),
  };
}

export function verifyMembershipPeriodPreviewReceipt(
  token: unknown,
  expectedContext: MembershipPeriodPreviewReceiptContext,
  secret: string,
  now: Date = new Date(),
): boolean {
  // Missing configuration is a server failure, never an unsigned fallback.
  const key = signingKey(secret);
  try {
    const today = calendarDate(now);
    if (
      !validContext(expectedContext) ||
      typeof token !== 'string' ||
      token.length > MAX_TOKEN_LENGTH
    )
      return false;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== PREFIX) return false;
    const [, encoded, signature] = parts;
    if (!BASE64URL.test(encoded) || !BASE64URL.test(signature)) return false;
    const actualSignature = Buffer.from(signature, 'base64url');
    if (
      actualSignature.length !== 32 ||
      actualSignature.toString('base64url') !== signature
    )
      return false;
    const expectedSignature = createHmac('sha256', key)
      .update(`${PREFIX}.${encoded}`)
      .digest();
    if (!timingSafeEqual(actualSignature, expectedSignature)) return false;

    // Decode claims only after authenticating the exact encoded payload.
    const bytes = Buffer.from(encoded, 'base64url');
    if (bytes.toString('base64url') !== encoded) return false;
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) return false;
    const payload: unknown = JSON.parse(text);
    if (!isRecord(payload) || !hasExactKeys(payload, PAYLOAD_KEYS))
      return false;
    if (payload.version !== 1 || payload.purpose !== PURPOSE) return false;
    if (!CONTEXT_KEYS.every((key) => payload[key] === expectedContext[key]))
      return false;
    if (
      !Number.isSafeInteger(payload.issuedAt) ||
      !Number.isSafeInteger(payload.expiresAt) ||
      typeof payload.issuedAt !== 'number' ||
      typeof payload.expiresAt !== 'number' ||
      payload.issuedAt < 0 ||
      payload.issuedAt > now.getTime() ||
      payload.expiresAt <= now.getTime() ||
      payload.expiresAt <= payload.issuedAt
    )
      return false;
    const issuedAt = new Date(payload.issuedAt);
    return (
      payload.seoulDate === today &&
      payload.seoulDate === calendarDate(issuedAt) &&
      payload.expiresAt === expiryFor(issuedAt)
    );
  } catch {
    return false;
  }
}
