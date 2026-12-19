import crypto from 'crypto';
import { Branch, UserRole } from '../src/types';

export const MAX_PASSWORD_LENGTH = 128;
export const PBKDF2_ALGORITHM = 'pbkdf2_sha256';
export const PBKDF2_ITERATIONS = 25_000;
export const PBKDF2_SALT_BYTES = 16;
export const PBKDF2_KEYLEN_BYTES = 32; // 256-bit output
export const PBKDF2_MIN_VERIFY_ITERATIONS = 10_000;
export const PBKDF2_MAX_VERIFY_ITERATIONS = 100_000; // Cloudflare Workers WebCrypto upper limit

export const SCRYPT_KEYLEN = 64;
export const SCRYPT_OPTIONS = {
  N: 16384,
  r: 8,
  p: 1,
  maxmem: 32 * 1024 * 1024,
} as const;

export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14; // 14 days
export const SSE_TICKET_TTL_SECONDS = 60; // 1 minute short-lived single-purpose ticket

export class AuthConfigurationError extends Error {
  statusCode = 503;
  constructor(message = 'Konfigurasi AUTH_SECRET server belum diatur.') {
    super(message);
    this.name = 'AuthConfigurationError';
  }
}

export class LegacyHashUnsupportedInWorkersError extends Error {
  statusCode = 503;
  constructor(
    message = 'Akun masih menggunakan hash scrypt lama yang melewati batas CPU Cloudflare Workers Free. Silakan login 1 kali melalui server Node.js/Vercel terlebih dahulu agar hash ditingkatkan otomatis ke PBKDF2 tanpa mengubah kata sandi.'
  ) {
    super(message);
    this.name = 'LegacyHashUnsupportedInWorkersError';
  }
}

export function isCloudflareWorkersRuntime(): boolean {
  const g = globalThis as { navigator?: { userAgent?: string }; WebSocketPair?: unknown };
  const ua = typeof g.navigator?.userAgent === 'string' ? g.navigator.userAgent : '';
  if (ua === 'Cloudflare-Workers') return true;
  if (typeof g.WebSocketPair !== 'undefined') return true;
  if (process.env.CLOUDFLARE_WORKERS === '1' || process.env.CF_PAGES === '1') return true;
  return false;
}

export function isSupportedPasswordHash(storedHash?: string | null): boolean {
  return (
    typeof storedHash === 'string' &&
    (storedHash.startsWith(`${PBKDF2_ALGORITHM}$`) || storedHash.startsWith('scrypt$'))
  );
}

export function isAuthSecretConfigured(secretOverride?: string): boolean {
  const configured = (secretOverride ?? process.env.AUTH_SECRET ?? process.env.JWT_SECRET ?? '').trim();
  return configured.length > 0;
}

function getAuthSecret(secretOverride?: string): string {
  const configured = (secretOverride ?? process.env.AUTH_SECRET ?? process.env.JWT_SECRET ?? '').trim();
  if (!configured) {
    throw new AuthConfigurationError(
      'AUTH_SECRET belum dikonfigurasi pada environment server. Aplikasi menolak menandatangani sesi secara tidak aman.'
    );
  }
  return configured;
}

function getWebCrypto(): Crypto {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    Boolean(globalThis.crypto.subtle) &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    return globalThis.crypto;
  }
  const nodeWebCrypto = (crypto as unknown as { webcrypto?: Crypto }).webcrypto;
  if (nodeWebCrypto && Boolean(nodeWebCrypto.subtle) && typeof nodeWebCrypto.getRandomValues === 'function') {
    return nodeWebCrypto;
  }
  throw new Error('WebCrypto API tidak tersedia pada runtime server.');
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const buffer = new ArrayBuffer(hex.length / 2);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Constant-time UTF-8 string comparison using SHA-256 digests to avoid leaking length via timing
 */
export function constantTimeEqualUtf8(aStr: string, bStr: string): boolean {
  const aHash = crypto.createHash('sha256').update(aStr, 'utf8').digest();
  const bHash = crypto.createHash('sha256').update(bStr, 'utf8').digest();
  return crypto.timingSafeEqual(aHash, bHash);
}

async function pbkdf2Sha256Derive(
  password: string,
  saltBytes: Uint8Array<ArrayBuffer>,
  iterations: number,
  keyLenBytes: number = PBKDF2_KEYLEN_BYTES
): Promise<Uint8Array> {
  const webCrypto = getWebCrypto();
  const encodedPassword = new TextEncoder().encode(password);
  const baseKey = await webCrypto.subtle.importKey('raw', encodedPassword, 'PBKDF2', false, ['deriveBits']);
  const derivedBits = await webCrypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    keyLenBytes * 8
  );
  return new Uint8Array(derivedBits);
}

function scryptAsync(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT_KEYLEN, SCRYPT_OPTIONS, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(derivedKey);
    });
  });
}

/**
 * Hash password asynchronously using WebCrypto PBKDF2-SHA256 (25,000 iterations, 16-byte random salt, 256-bit output)
 * Format: pbkdf2_sha256$25000$<salt_hex>$<hash_hex>
 */
export async function hashPassword(password: string): Promise<string> {
  if (!password || password.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`Kata sandi harus 1–${MAX_PASSWORD_LENGTH} karakter.`);
  }
  const webCrypto = getWebCrypto();
  const saltBytes = new Uint8Array(new ArrayBuffer(PBKDF2_SALT_BYTES));
  webCrypto.getRandomValues(saltBytes);
  const derived = await pbkdf2Sha256Derive(password, saltBytes, PBKDF2_ITERATIONS, PBKDF2_KEYLEN_BYTES);
  return `${PBKDF2_ALGORITHM}$${PBKDF2_ITERATIONS}$${bytesToHex(saltBytes)}$${bytesToHex(derived)}`;
}

/**
 * Verify password against PBKDF2-SHA256 (primary), legacy scrypt$ (Node.js with needsRehash=true),
 * or legacy plaintext fallback. Refuses running heavy scrypt inside Cloudflare Workers Free.
 */
export async function verifyPassword(
  password: string,
  storedHash: string,
  options?: { allowLegacyScrypt?: boolean }
): Promise<{ valid: boolean; needsRehash: boolean }> {
  if (!storedHash || !password || password.length > MAX_PASSWORD_LENGTH) {
    return { valid: false, needsRehash: false };
  }

  if (storedHash.startsWith(`${PBKDF2_ALGORITHM}$`)) {
    const parts = storedHash.split('$');
    if (parts.length !== 4) return { valid: false, needsRehash: false };
    const [, iterStr, saltHex, hexHash] = parts;
    if (!iterStr || !/^\d+$/.test(iterStr)) {
      return { valid: false, needsRehash: false };
    }
    const iterations = Number(iterStr);
    if (
      !Number.isSafeInteger(iterations) ||
      iterations < PBKDF2_MIN_VERIFY_ITERATIONS ||
      iterations > PBKDF2_MAX_VERIFY_ITERATIONS
    ) {
      return { valid: false, needsRehash: false };
    }

    const saltBytes = hexToBytes(saltHex);
    const expected = hexToBytes(hexHash);
    if (!saltBytes || !expected || saltBytes.length < 8 || expected.length !== PBKDF2_KEYLEN_BYTES) {
      return { valid: false, needsRehash: false };
    }

    const actual = await pbkdf2Sha256Derive(password, saltBytes, iterations, expected.length);
    const valid = constantTimeEqualBytes(expected, actual);
    return { valid, needsRehash: valid && iterations !== PBKDF2_ITERATIONS };
  }

  if (storedHash.startsWith('scrypt$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return { valid: false, needsRehash: false };
    const [, salt, hexHash] = parts;
    if (!salt || !hexHash || hexHash.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hexHash)) {
      return { valid: false, needsRehash: false };
    }

    const allowLegacyScrypt = options?.allowLegacyScrypt ?? !isCloudflareWorkersRuntime();
    if (!allowLegacyScrypt) {
      throw new LegacyHashUnsupportedInWorkersError();
    }

    const expected = Buffer.from(hexHash, 'hex');
    const actual = await scryptAsync(password, salt);
    if (expected.length !== actual.length) return { valid: false, needsRehash: false };
    const valid = crypto.timingSafeEqual(expected, actual);
    return { valid, needsRehash: valid };
  }

  // Legacy plaintext fallback for existing db.json records (auto-migrated on login)
  const valid = constantTimeEqualUtf8(storedHash, password);
  return { valid, needsRehash: valid };
}

export interface SessionTokenPayload {
  uid: string;
  username: string;
  name: string;
  role: UserRole;
  branch: Branch | 'All';
  typ?: 'session';
  iat: number;
  iatMs?: number;
  exp: number;
}

export interface SseTicketPayload {
  uid: string;
  role: UserRole;
  branch: Branch | 'All';
  typ: 'sse_stream';
  iat: number;
  exp: number;
}

/**
 * Create HMAC-SHA256 signed Bearer token (valid for 14 days)
 */
export function signSessionToken(
  user: {
    id: string;
    username: string;
    name: string;
    role: UserRole;
    branch: Branch | 'All';
  },
  secretOverride?: string,
  options?: { minIatMs?: number }
): string {
  const secret = getAuthSecret(secretOverride);
  const nowMs = Math.max(Date.now(), options?.minIatMs || 0);
  const nowSec = Math.floor(nowMs / 1000);
  const payload: SessionTokenPayload = {
    uid: user.id,
    username: user.username,
    name: user.name,
    role: user.role,
    branch: user.branch,
    typ: 'session',
    iat: nowSec,
    iatMs: nowMs,
    exp: nowSec + SESSION_TTL_SECONDS,
  };

  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url');

  return `tkv1.${encoded}.${sig}`;
}

/**
 * Verify HMAC-SHA256 signed Bearer token (`tkv1.<payload>.<sig>`).
 * Fails closed whenever AUTH_SECRET is unconfigured or claims are malformed/expired.
 */
export function verifySessionToken(
  token: string,
  secretOverride?: string
): { valid: true; payload: SessionTokenPayload } | { valid: false } {
  let secret: string;
  try {
    secret = getAuthSecret(secretOverride);
  } catch {
    return { valid: false };
  }

  if (!token || !token.startsWith('tkv1.')) return { valid: false };

  const parts = token.split('.');
  if (parts.length !== 3) return { valid: false };
  const [, encoded, sig] = parts;
  if (!encoded || !sig) return { valid: false };

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false };
  }

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionTokenPayload & {
      typ?: string;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      !payload ||
      typeof payload.uid !== 'string' ||
      !payload.uid.trim() ||
      typeof payload.username !== 'string' ||
      (payload.role !== 'admin' && payload.role !== 'kasir') ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.iat) ||
      !Number.isFinite(payload.exp) ||
      payload.exp <= payload.iat ||
      payload.exp - payload.iat > SESSION_TTL_SECONDS + 60 ||
      payload.exp < nowSec ||
      (payload.typ !== undefined && payload.typ !== 'session')
    ) {
      return { valid: false };
    }
    return { valid: true, payload };
  } catch {
    return { valid: false };
  }
}

/**
 * Issue short-lived single-purpose ticket (60s) for EventSource /api/sync/stream
 * so full long-lived session JWT never appears in SSE URL query strings or proxy logs.
 */
export function signSseTicket(
  user: {
    id: string;
    role: UserRole;
    branch: Branch | 'All';
  },
  secretOverride?: string
): string {
  const secret = getAuthSecret(secretOverride);
  const nowSec = Math.floor(Date.now() / 1000);
  const payload: SseTicketPayload = {
    uid: user.id,
    role: user.role,
    branch: user.branch,
    typ: 'sse_stream',
    iat: nowSec,
    exp: nowSec + SSE_TICKET_TTL_SECONDS,
  };

  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url');

  return `tks1.${encoded}.${sig}`;
}

export function verifySseTicket(
  ticket: string,
  secretOverride?: string
): { valid: true; payload: SseTicketPayload } | { valid: false } {
  let secret: string;
  try {
    secret = getAuthSecret(secretOverride);
  } catch {
    return { valid: false };
  }

  if (!ticket || !ticket.startsWith('tks1.')) return { valid: false };
  const parts = ticket.split('.');
  if (parts.length !== 3) return { valid: false };
  const [, encoded, sig] = parts;
  if (!encoded || !sig) return { valid: false };

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false };
  }

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SseTicketPayload;
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      !payload ||
      payload.typ !== 'sse_stream' ||
      typeof payload.uid !== 'string' ||
      !payload.uid.trim() ||
      (payload.role !== 'admin' && payload.role !== 'kasir') ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number' ||
      payload.exp <= payload.iat ||
      payload.exp - payload.iat > SSE_TICKET_TTL_SECONDS + 10 ||
      payload.exp < nowSec
    ) {
      return { valid: false };
    }
    return { valid: true, payload };
  } catch {
    return { valid: false };
  }
}
