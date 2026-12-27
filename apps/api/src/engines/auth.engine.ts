import crypto from 'node:crypto';
import { promisify } from 'node:util';

const pbkdf2 = promisify(crypto.pbkdf2);

export type TenantRole = 'HQ' | 'PARTNER' | 'STORE';

/** The signed-in account, as the database has it at this moment. */
export interface AuthClaims {
  sid: string;
  sub: number;
  email: string;
  displayName: string;
  role: TenantRole;
  partnerId: number | null;
  storeId: number | null;
  mustChangePassword: boolean;
}

/** What a token says: which session of which account. Everything else is looked up. */
export interface SessionToken {
  sub: number;
  sid: string;
}

/** The default of earlier releases. It is public, so whoever still has it in an .env file has no secret. */
const PUBLISHED_SECRET = 'chaincore-v2-dev-jwt-secret-change-in-prod';
const PBKDF2_ROUNDS = 600_000;
const PBKDF2_KEYLEN = 32;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET || '';
  if (secret.length < 32 || secret === PUBLISHED_SECRET) {
    throw new Error(
      'JWT_SECRET must be a private value of at least 32 characters. Create one with: openssl rand -hex 32',
    );
  }
  return secret;
}

// Derived off the main thread: at this cost a synchronous call would stop every other request.
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await pbkdf2(password, salt, PBKDF2_ROUNDS, PBKDF2_KEYLEN, 'sha256');
  return `pbkdf2_sha256$${PBKDF2_ROUNDS}$${salt}$${derived.toString('hex')}`;
}

/** For an account that somebody else sets up. 96 random bits. */
export function temporaryPassword(): string {
  return crypto.randomBytes(12).toString('base64url');
}

/** Verified for an unknown email, so that the answer takes as long as for a known one. */
export const NO_USER_HASH = `pbkdf2_sha256$${PBKDF2_ROUNDS}$no-such-user$${'00'.repeat(PBKDF2_KEYLEN)}`;

/** Whether a hash was made with fewer rounds than today and should be replaced at the next sign-in. */
export function needsRehash(storedHash: string): boolean {
  return Number(storedHash.split('$')[1]) < PBKDF2_ROUNDS;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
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
  const actualBuf = await pbkdf2(password, salt, rounds, PBKDF2_KEYLEN, 'sha256');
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
  { sub, sid }: SessionToken,
  ttlSeconds: number,
  secret: string = getJwtSecret(),
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify({ sub, sid, iat: nowSeconds, exp: nowSeconds + ttlSeconds }));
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
): SessionToken | null {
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
    const parsed = JSON.parse(base64UrlDecode(bodyB64));
    // Tokens of earlier releases carry no session. Whoever holds one signs in again.
    if (typeof parsed?.sub !== 'number' || !UUID.test(parsed.sid) || !(parsed.exp > nowSeconds)) return null;
    return { sub: parsed.sub, sid: parsed.sid };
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

export function canSettleRoyalty(role?: TenantRole | null): boolean {
  return role === 'HQ' || role === 'PARTNER';
}
