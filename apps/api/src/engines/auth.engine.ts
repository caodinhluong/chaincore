import crypto from 'node:crypto';

export type TenantRole = 'HQ' | 'PARTNER' | 'STORE';

export interface AuthUserPayload {
  sub: number;
  email: string;
  displayName: string;
  role: TenantRole;
  partnerId: number | null;
  storeId: number | null;
}

export interface AuthClaims extends AuthUserPayload {
  iat: number;
  exp: number;
}

const DEFAULT_SECRET = 'chaincore-v2-dev-jwt-secret-change-in-prod';
const PBKDF2_ROUNDS = 10_000;
const PBKDF2_KEYLEN = 32;

export function getJwtSecret(): string {
  return process.env.JWT_SECRET || DEFAULT_SECRET;
}

export function hashPassword(password: string, explicitSalt?: string): string {
  const salt = explicitSalt ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto
    .pbkdf2Sync(password, salt, PBKDF2_ROUNDS, PBKDF2_KEYLEN, 'sha256')
    .toString('hex');
  return `pbkdf2_sha256$${PBKDF2_ROUNDS}$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') {
    return false;
  }
  const rounds = Number(parts[1]);
  const salt = parts[2];
  const expectedHex = parts[3];
  if (!Number.isInteger(rounds) || rounds < 1000 || !salt || !expectedHex) {
    return false;
  }
  const actualBuf = crypto.pbkdf2Sync(password, salt, rounds, PBKDF2_KEYLEN, 'sha256');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

export function signJwt(
  payload: AuthUserPayload,
  secret: string = getJwtSecret(),
  ttlSeconds = 60 * 60 * 12,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const claims: AuthClaims = {
    ...payload,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  };
  const body = base64UrlEncode(JSON.stringify(claims));
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest();
  return `${header}.${body}.${base64UrlEncode(sig)}`;
}

export function verifyJwt(
  token: string,
  secret: string = getJwtSecret(),
  nowSeconds = Math.floor(Date.now() / 1000),
): AuthClaims | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, bodyB64, sigB64] = parts;

  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', secret).update(`${headerB64}.${bodyB64}`).digest(),
  );
  const actualBuf = Buffer.from(sigB64);
  const expectedBuf = Buffer.from(expectedSig);
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(base64UrlDecode(bodyB64)) as AuthClaims;
    if (
      !parsed ||
      typeof parsed.sub !== 'number' ||
      typeof parsed.email !== 'string' ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= nowSeconds
    ) {
      return null;
    }
    if (parsed.role !== 'HQ' && parsed.role !== 'PARTNER' && parsed.role !== 'STORE') {
      return null;
    }
    return {
      sub: parsed.sub,
      email: parsed.email,
      displayName: parsed.displayName || parsed.email,
      role: parsed.role,
      partnerId: parsed.partnerId ?? null,
      storeId: parsed.storeId ?? null,
      iat: parsed.iat,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export function extractBearerToken(authHeader?: string): string | null {
  if (!authHeader) return null;
  const trimmed = authHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) return null;
  const token = trimmed.slice(7).trim();
  return token.length > 0 ? token : null;
}

export function isHqRole(role?: TenantRole | null): boolean {
  return role === 'HQ';
}

export function canSettleOrPayRoyalty(role?: TenantRole | null): boolean {
  return role === 'HQ' || role === 'PARTNER';
}
