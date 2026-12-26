import express, { NextFunction, Request, Response } from 'express';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';
import { createInitialStockRows } from '../src/utils/itemsList';
import { APP_BUILD_NAME, APP_RELEASE_DATE, APP_VERSION } from '../src/utils/version';
import {
  calculateHabisGula,
  calculateOmsetAkhir,
  calculateOmsetKotor,
  calculateProductEceranPcsSO,
  calculateStokAkhir,
  calculateTotalPengeluaran,
  convertTransferQtyToStockQty,
  formatDateJakarta,
  getCurrentMonthStr,
  getJakartaDateOffsetStr,
  getJakartaTimeStr,
  getTodayDateStr,
  getYesterdayDateStr,
  isProductSoCalculatorItem,
  normalizeSoValue,
  validateGulaDetail,
  validateGulaForDraft,
} from '../src/utils/calculations';
import { inspectExpenses, isValidDateStr } from '../src/utils/rekapValidation';
import {
  AuditChangeDetail,
  AuditLogEntry,
  Branch,
  BranchRangeMetrics,
  BranchTransfer,
  RekapRecord,
  TransferItem,
  User,
} from '../src/types';
import { db, DatabaseUnavailableError } from './db';
import {
  cascadeSubsequentRecords,
  getCarryoverForDate,
  getClosingStatusSummary,
  recalculateBranchChainAfterDelete,
  runAutoClosingCatchupIfNeeded,
  runAutoClosingJob,
} from './closing';
import {
  AuthConfigurationError,
  constantTimeEqualUtf8,
  hashPassword,
  isCloudflareWorkersRuntime,
  LegacyHashUnsupportedInWorkersError,
  MAX_PASSWORD_LENGTH,
  signSessionToken,
  signSseTicket,
  verifyPassword,
  verifySessionToken,
  verifySseTicket,
} from './security';

dotenv.config();

const MAX_JSON_BODY_BYTES = 15 * 1024 * 1024;
const jsonTextDecoder = new TextDecoder('utf-8');

function isJsonContentType(contentTypeHeader: unknown): boolean {
  if (typeof contentTypeHeader !== 'string') return false;
  const mediaType = contentTypeHeader.split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

function parseJsonBodyString(rawText: string): unknown {
  const cleaned = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  if (!cleaned.trim()) return {};
  return JSON.parse(cleaned);
}

function createJsonBodyParserMiddleware(maxBytes: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const reqAny = req as any;
    // Skip if already parsed by Cloudflare Workers Request API adapter (api/worker.ts)
    if (reqAny._body === true) {
      if (req.body === undefined) req.body = {};
      return next();
    }

    const method = (req.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      if (req.body === undefined) req.body = {};
      return next();
    }

    if (!isJsonContentType(req.headers['content-type'])) {
      if (req.body === undefined) req.body = {};
      return next();
    }

    const contentLengthRaw = req.headers['content-length'];
    if (typeof contentLengthRaw === 'string' && contentLengthRaw.trim() !== '') {
      const declaredLen = Number(contentLengthRaw);
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
        return res.status(413).json({
          error: 'Ukuran payload melebihi batas maksimal 15MB.',
        });
      }
    }

    // Fallback for Node.js IncomingMessage / Readable streams (no raw-body / iconv-lite)
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let finished = false;

    const finishError = (status: number, message: string) => {
      if (finished) return;
      finished = true;
      res.status(status).json({ error: message });
    };

    const onData = (chunk: Buffer | Uint8Array | string) => {
      if (finished) return;
      const bytes =
        typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : chunk instanceof Uint8Array
          ? chunk
          : Buffer.from(chunk);
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes) {
        if (typeof (req as any).removeListener === 'function') {
          (req as any).removeListener('data', onData);
          (req as any).removeListener('end', onEnd);
          (req as any).removeListener('error', onError);
        }
        if (typeof (req as any).resume === 'function') {
          (req as any).resume();
        }
        return finishError(413, 'Ukuran payload melebihi batas maksimal 15MB.');
      }
      if (bytes.byteLength > 0) {
        chunks.push(bytes);
      }
    };

    const onEnd = () => {
      if (finished) return;
      finished = true;
      try {
        let combined: Uint8Array;
        if (chunks.length === 0) {
          combined = new Uint8Array(0);
        } else if (chunks.length === 1) {
          combined = chunks[0];
        } else {
          combined = new Uint8Array(totalBytes);
          let offset = 0;
          for (const part of chunks) {
            combined.set(part, offset);
            offset += part.byteLength;
          }
        }
        const text = jsonTextDecoder.decode(combined);
        req.body = parseJsonBodyString(text);
        reqAny._body = true;
        next();
      } catch {
        res.status(400).json({ error: 'Format JSON pada permintaan tidak valid.' });
      }
    };

    const onError = () => {
      finishError(400, 'Gagal membaca body permintaan.');
    };

    if (typeof (req as any).on === 'function') {
      (req as any).on('data', onData);
      (req as any).on('end', onEnd);
      (req as any).on('error', onError);
    } else {
      req.body = {};
      reqAny._body = true;
      next();
    }
  };
}

const app = express();
app.use(createJsonBodyParserMiddleware(MAX_JSON_BODY_BYTES));

// CORS & Strict Origin Allowlist middleware (No wildcard '*')
function normalizeOriginUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function getConfiguredAllowedOrigins(): Set<string> {
  const allowed = new Set<string>();
  const envLists = [
    process.env.ALLOWED_ORIGINS,
    process.env.APP_URL,
    process.env.CF_PAGES_URL,
  ];
  for (const rawList of envLists) {
    if (!rawList || rawList === 'MY_APP_URL') continue;
    for (const item of rawList.split(',')) {
      const normalized = normalizeOriginUrl(item);
      if (normalized) allowed.add(normalized);
    }
  }
  return allowed;
}

function normalizeHostForProtocol(rawHost: string | undefined, protocol: string): string {
  if (!rawHost) return '';
  const first = rawHost.split(',')[0]?.trim().toLowerCase() || '';
  if (!first) return '';
  try {
    return new URL(`${protocol}//${first}`).host.toLowerCase();
  } catch {
    return first;
  }
}

function isOriginAllowedForRequest(origin: string, req: Request): boolean {
  const normalized = normalizeOriginUrl(origin);
  if (!normalized) return false;

  const originUrl = new URL(normalized);
  const originHost = originUrl.host.toLowerCase();
  const protocol = originUrl.protocol;
  const forwardedHost = normalizeHostForProtocol(
    req.headers['x-forwarded-host'] as string | undefined,
    protocol
  );
  const directHost = normalizeHostForProtocol(req.headers.host, protocol);
  if ((forwardedHost && originHost === forwardedHost) || (directHost && originHost === directHost)) {
    return true;
  }

  if (getConfiguredAllowedOrigins().has(normalized)) {
    return true;
  }

  if (process.env.NODE_ENV !== 'production') {
    const hostname = originUrl.hostname.toLowerCase();
    if (hostname === 'localhost' || hostname === '127.0.0.1') {
      return true;
    }
  }

  return false;
}

app.use((req, res, next) => {
  res.setHeader('Vary', 'Origin');
  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';

  if (originHeader) {
    if (!isOriginAllowedForRequest(originHeader, req)) {
      if (req.method === 'OPTIONS') {
        return res.status(403).json({ error: 'Origin tidak diizinkan oleh kebijakan CORS.' });
      }
      if (req.path.startsWith('/api')) {
        return res.status(403).json({ error: 'Origin lintas domain tidak diizinkan.' });
      }
      return next();
    }
    res.setHeader('Access-Control-Allow-Origin', originHeader);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Client-Id, X-Device-Id, X-Mutation-Id'
    );
  }

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

// Force no-cache on all API responses so multi-device clients always fetch latest real-time records
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');
  next();
});

// Serve PWA and static assets from dist explicitly with no-cache headers in production
app.get(['/sw.js', '/manifest.webmanifest', '/registerSW.js', '/version.json', /^\/workbox-.*\.js$/], (req, res, next) => {
  if (process.env.NODE_ENV !== 'production') {
    return next();
  }
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const filePath = path.resolve(process.cwd(), 'dist', req.path.replace(/^\//, ''));
  if (fs.existsSync(filePath)) {
    return res.sendFile(filePath);
  }
  next();
});

app.get('/api/version', (_req, res) => {
  res.json({
    version: APP_VERSION,
    releaseDate: APP_RELEASE_DATE,
    buildName: APP_BUILD_NAME,
  });
});

// ----------------------------------------------------
// BOUNDED IN-MEMORY RATE LIMITER (Vercel & Cloudflare safe)
// ----------------------------------------------------
interface RateLimitBucket {
  count: number;
  resetAtMs: number;
}

const MAX_RATE_LIMIT_BUCKETS = 2000;
const rateLimitRegistry = new Map<string, Map<string, RateLimitBucket>>();

export function clearRateLimits(): void {
  for (const store of rateLimitRegistry.values()) {
    store.clear();
  }
}

function getClientIp(req: Request): string {
  const cfIp = typeof req.headers['cf-connecting-ip'] === 'string' ? req.headers['cf-connecting-ip'].trim() : '';
  if (cfIp) return cfIp;
  const realIp = typeof req.headers['x-real-ip'] === 'string' ? req.headers['x-real-ip'].trim() : '';
  if (realIp) return realIp;
  const forwarded = typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'] : '';
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function createRateLimiter(options: {
  name: string;
  windowMs: number;
  maxRequests: number;
  keyFn?: (req: Request) => string;
  message?: string;
}) {
  const store = new Map<string, RateLimitBucket>();
  rateLimitRegistry.set(options.name, store);

  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    if (store.size >= MAX_RATE_LIMIT_BUCKETS) {
      for (const [k, bucket] of store.entries()) {
        if (bucket.resetAtMs <= now) store.delete(k);
      }
      if (store.size >= MAX_RATE_LIMIT_BUCKETS) {
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) store.delete(oldestKey);
      }
    }

    const rawKey = options.keyFn ? options.keyFn(req) : getClientIp(req);
    const key = rawKey || 'unknown';
    const existing = store.get(key);

    if (!existing || existing.resetAtMs <= now) {
      store.set(key, { count: 1, resetAtMs: now + options.windowMs });
      return next();
    }

    if (existing.count >= options.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAtMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error:
          options.message ||
          `Terlalu banyak permintaan dari perangkat Anda. Coba lagi dalam ${retryAfterSec} detik.`,
        retryAfterSec,
      });
    }

    existing.count += 1;
    next();
  };
}

const loginRateLimiter = createRateLimiter({
  name: 'auth_login',
  windowMs: 5 * 60 * 1000,
  maxRequests: 15,
  message: 'Terlalu banyak percobaan login. Silakan tunggu beberapa menit lalu coba lagi.',
});

const quickLoginRateLimiter = createRateLimiter({
  name: 'auth_quick_login',
  windowMs: 5 * 60 * 1000,
  maxRequests: 20,
  message: 'Terlalu banyak permintaan Quick Login dalam waktu singkat. Coba lagi sebentar lagi.',
});

const sensitiveAdminRateLimiter = createRateLimiter({
  name: 'sensitive_admin',
  windowMs: 5 * 60 * 1000,
  maxRequests: 30,
  keyFn: (req) => `${(req as AuthedRequest).authUser?.id || 'anon'}:${getClientIp(req)}`,
  message: 'Terlalu banyak operasi sensitif dalam waktu singkat. Tunggu sebentar sebelum mencoba kembali.',
});

const backupRateLimiter = createRateLimiter({
  name: 'backups',
  windowMs: 5 * 60 * 1000,
  maxRequests: 60,
  keyFn: (req) => `${(req as AuthedRequest).authUser?.id || 'anon'}:${getClientIp(req)}`,
  message: 'Terlalu banyak permintaan backup dalam waktu singkat. Coba lagi beberapa saat lagi.',
});

// ----------------------------------------------------
// AUTHENTICATION & RBAC MIDDLEWARE
// ----------------------------------------------------
interface AuthedRequest extends Request {
  authUser?: User;
}

function sanitizeUser(u: {
  id: string;
  username: string;
  name: string;
  email: string;
  role: 'kasir' | 'admin';
  branch: Branch | 'All';
  active?: boolean;
  updatedAt?: string;
}): User {
  return {
    id: u.id,
    username: u.username,
    name: u.name,
    email: u.email,
    role: u.role,
    branch: u.branch,
    active: u.active !== false,
    updatedAt: u.updatedAt,
  };
}

const AUTH_USER_CACHE_TTL_MS = 15_000;
const authUserCache = new Map<string, { user: User; revokedBeforeMs: number; expiresAt: number }>();

export function clearAuthUserCache(userId?: string): void {
  if (userId) {
    authUserCache.delete(userId);
  } else {
    authUserCache.clear();
  }
}

export function getServerSyncMode(): 'polling_only' | 'sse' {
  if (process.env.VERCEL || isCloudflareWorkersRuntime()) {
    return 'polling_only';
  }
  return 'sse';
}

function isServiceUnavailableError(err: any): boolean {
  return (
    err instanceof DatabaseUnavailableError ||
    err?.name === 'DatabaseUnavailableError' ||
    err instanceof AuthConfigurationError ||
    err instanceof LegacyHashUnsupportedInWorkersError ||
    err?.statusCode === 503 ||
    err?.status === 503
  );
}

function sendApiError(res: Response, err: any, prefix: string): Response {
  if (res.headersSent) return res;
  if (isServiceUnavailableError(err)) {
    return res.status(503).json({
      error: err?.message || 'Layanan basis data sedang tidak tersedia. Silakan coba beberapa saat lagi.',
    });
  }
  const status =
    typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : typeof err?.status === 'number' && err.status >= 400 && err.status < 600
      ? err.status
      : 500;
  const detail = err?.message || 'Server error';
  return res.status(status).json({
    error: prefix ? `${prefix}: ${detail}` : detail,
  });
}

function wrapAsync(
  handler: (req: AuthedRequest, res: Response, next: NextFunction) => Promise<any> | any
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(handler(req as AuthedRequest, res, next)).catch(next);
  };
}

function getBearerTokenFromRequest(req: Request): string {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

async function resolveActiveUserState(uid: string): Promise<{ user: User; revokedBeforeMs: number } | null> {
  const nowMs = Date.now();
  const cached = authUserCache.get(uid);
  if (cached && cached.expiresAt > nowMs) {
    return { user: cached.user, revokedBeforeMs: cached.revokedBeforeMs };
  }

  const userState = typeof db.getUserByIdWithRevocation === 'function'
    ? await db.getUserByIdWithRevocation(uid)
    : await (async () => {
        const found = await db.getUserById(uid);
        if (!found) return null;
        const revokedRaw =
          typeof db.getMeta === 'function' ? await db.getMeta(`token_revoked_before_ms:${uid}`).catch(() => null) : null;
        return { user: found, revokedBeforeMs: revokedRaw ? Number(revokedRaw) || 0 : 0 };
      })();

  if (!userState || userState.user.active === false) {
    authUserCache.delete(uid);
    return null;
  }

  const revokedBeforeMs = userState.revokedBeforeMs;
  const safe = sanitizeUser(userState.user);
  if (authUserCache.size > 100) {
    authUserCache.clear();
  }
  authUserCache.set(uid, { user: safe, revokedBeforeMs, expiresAt: nowMs + AUTH_USER_CACHE_TTL_MS });
  return { user: safe, revokedBeforeMs };
}

async function resolveUserFromRequest(req: Request): Promise<User | null> {
  // Reject query-string JWTs on REST endpoints to avoid token leaks in browser/proxy logs
  const rawToken = getBearerTokenFromRequest(req);
  if (!rawToken) return null;

  const verification = verifySessionToken(rawToken);
  if (!verification.valid) return null;

  const state = await resolveActiveUserState(verification.payload.uid);
  if (!state) return null;

  const issuedMs =
    typeof verification.payload.iatMs === 'number'
      ? verification.payload.iatMs
      : verification.payload.iat * 1000;
  if (state.revokedBeforeMs > 0 && issuedMs <= state.revokedBeforeMs) {
    return null;
  }

  return state.user;
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  try {
    const user = await resolveUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ error: 'Sesi tidak valid atau belum login. Silakan login kembali.' });
    }
    req.authUser = user;
    next();
  } catch (err: any) {
    if (err instanceof DatabaseUnavailableError || err?.statusCode === 503) {
      return res.status(503).json({ error: err.message });
    }
    return res.status(500).json({ error: 'Gagal memverifikasi sesi pengguna: ' + (err.message || 'Error') });
  }
}

function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!req.authUser) {
    return res.status(401).json({ error: 'Belum login' });
  }
  if (req.authUser.role !== 'admin') {
    return res.status(403).json({ error: 'Akses khusus Owner / Admin.' });
  }
  next();
}

function canAccessBranch(user: User, targetBranch: string): boolean {
  if (user.role === 'admin' || user.branch === 'All') return true;
  return user.branch === targetBranch;
}

// ----------------------------------------------------
// REAL-TIME SYNC & SSE BROADCASTER
// ----------------------------------------------------
interface SyncClient {
  id: string;
  res: Response;
  branch?: string;
}

const sseClients: SyncClient[] = [];

function normalizeClientMetaToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  return trimmed;
}

export function broadcastSyncEvent(payload: {
  event:
    | 'record_created'
    | 'record_updated'
    | 'record_deleted'
    | 'transfer_created'
    | 'transfer_confirmed'
    | 'transfer_cancelled'
    | 'ping'
    | 'batch_sync';
  branch?: string;
  receiverBranch?: string;
  date?: string;
  record?: RekapRecord;
  transfer?: BranchTransfer;
  deletedId?: string;
  editedBy?: string;
  auditLog?: AuditLogEntry;
  isAutosave?: boolean;
  sourceClientId?: string;
  sourceDeviceId?: string;
  sourceMutationId?: string;
  sourceUserId?: string;
  timestamp: string;
}) {
  const message = `data: ${JSON.stringify(payload)}\n\n`;
  for (let i = sseClients.length - 1; i >= 0; i--) {
    const client = sseClients[i];
    try {
      const matchesSender =
        !client.branch ||
        client.branch === 'All' ||
        !payload.branch ||
        client.branch === payload.branch ||
        (payload.receiverBranch && client.branch === payload.receiverBranch);
      if (matchesSender) {
        client.res.write(message);
      }
    } catch {
      sseClients.splice(i, 1);
    }
  }
}

// Module-level ssePingTimer dihapus untuk kompatibilitas Cloudflare Workers Free (tidak ada timer modul yang berjalan tanpa request).


// Stock cascade and transfer atomic mutators are handled atomically within db.ts


// ----------------------------------------------------
// API ROUTES
// ----------------------------------------------------

// Health Check (Public response reveals zero DB, config, or secret details)
app.get('/api', async (req, res) => {
  try {
    const user = await resolveUserFromRequest(req).catch(() => null);
    if (!user) {
      return res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
      });
    }
    await db.init();
    const storage = db.getStorageInfo();
    res.json({
      status: 'ok',
      syncMode: getServerSyncMode(),
      storage: {
        mode: storage.mode,
        persistentCloud: storage.persistentCloud,
        ephemeralWarning: storage.ephemeralWarning,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(isServiceUnavailableError(err) ? 503 : 500).json({ status: 'error' });
  }
});

app.get('/api/health', async (req, res) => {
  try {
    const user = await resolveUserFromRequest(req).catch(() => null);
    if (!user) {
      return res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
      });
    }

    await db.init();
    const storage = db.getStorageInfo();
    const payload: Record<string, unknown> = {
      status: 'ok',
      syncMode: getServerSyncMode(),
      storage: {
        mode: storage.mode,
        persistentCloud: storage.persistentCloud,
        ephemeralWarning: storage.ephemeralWarning,
      },
      timestamp: new Date().toISOString(),
    };

    if (user.role === 'admin') {
      const counts = await db.getHealthCounts();
      payload.recordsCount = counts.recordsCount;
      payload.transfersCount = counts.transfersCount;
      payload.usersCount = counts.usersCount;
    }

    res.json(payload);
  } catch (err: any) {
    res.status(isServiceUnavailableError(err) ? 503 : 500).json({ status: 'error' });
  }
});

// 1. Auth Login (Owner & Cashier with credentials)
app.post('/api/auth/login', loginRateLimiter, async (req, res) => {
  try {
    const { username, password, branch } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: 'Username dan password wajib diisi' });
    }
    const usernameStr = String(username).trim();
    const passwordStr = String(password);
    if (passwordStr.length > MAX_PASSWORD_LENGTH) {
      return res.status(401).json({ error: 'Username atau password salah' });
    }

    const userState = typeof db.getUserByUsernameWithRevocation === 'function'
      ? await db.getUserByUsernameWithRevocation(usernameStr)
      : await (async () => {
          const u = await db.getUserByUsername(usernameStr);
          if (!u) return null;
          const revokedRaw =
            typeof db.getMeta === 'function'
              ? await db.getMeta(`token_revoked_before_ms:${u.id}`).catch(() => null)
              : null;
          return { user: u, revokedBeforeMs: revokedRaw ? Number(revokedRaw) || 0 : 0 };
        })();

    if (!userState || userState.user.active === false) {
      return res.status(401).json({ error: 'Username atau password salah' });
    }
    const user = userState.user;

    const pwCheck = await verifyPassword(passwordStr, user.passwordHash);
    if (!pwCheck.valid) {
      return res.status(401).json({ error: 'Username atau password salah' });
    }

    // Transparently upgrade legacy password hashes (scrypt$ or plaintext) to pbkdf2_sha256
    if (pwCheck.needsRehash) {
      try {
        user.passwordHash = await hashPassword(passwordStr);
        await db.upsertUser(user);
      } catch {
        // Non-fatal: do not lock Owner or fail a valid login if hash upgrade write fails transiently
      }
    }

    if (user.role !== 'admin' && branch && user.branch !== branch) {
      return res.status(403).json({
        error: `Akun ini hanya dapat mengakses Cabang ${user.branch}`,
      });
    }

    const safeUser = sanitizeUser(user);
    const minIatMs = userState.revokedBeforeMs > 0 ? userState.revokedBeforeMs + 1 : undefined;
    const token = signSessionToken(safeUser, undefined, { minIatMs });
    clearAuthUserCache(safeUser.id);

    const storageInfo = db.getStorageInfo();
    const safeStorage = {
      mode: storageInfo.mode,
      persistentCloud: storageInfo.persistentCloud,
      ephemeralWarning: storageInfo.ephemeralWarning,
    };

    res.json({
      token,
      user: {
        ...safeUser,
        branch: user.role === 'admin' ? user.branch : safeUser.branch,
      },
      syncMode: getServerSyncMode(),
      storage: safeStorage,
      serverTime: new Date().toISOString(),
    });
  } catch (err: any) {
    if (
      err instanceof AuthConfigurationError ||
      err instanceof LegacyHashUnsupportedInWorkersError ||
      err instanceof DatabaseUnavailableError ||
      err?.name === 'DatabaseUnavailableError' ||
      err?.statusCode === 503
    ) {
      return res.status(503).json({ error: err.message });
    }
    res.status(500).json({ error: 'Gagal memproses login: ' + (err.message || 'Server error') });
  }
});

// 1b. Auth Quick-Login for Cashiers (Direct 1-click access per Cabang without PIN)
app.post('/api/auth/quick-login', quickLoginRateLimiter, async (req, res) => {
  try {
    const { branch } = req.body || {};
    if (!branch || (branch !== 'Sompok' && branch !== 'Suyudono')) {
      return res.status(400).json({ error: 'Cabang tidak valid' });
    }

    const kasirState = typeof db.getActiveKasirByBranchWithRevocation === 'function'
      ? await db.getActiveKasirByBranchWithRevocation(branch)
      : await (async () => {
          const users = await db.getUsers();
          const u = users.find((item) => item.branch === branch && item.role === 'kasir' && item.active !== false);
          if (!u) return null;
          const revokedRaw =
            typeof db.getMeta === 'function'
              ? await db.getMeta(`token_revoked_before_ms:${u.id}`).catch(() => null)
              : null;
          return { user: u, revokedBeforeMs: revokedRaw ? Number(revokedRaw) || 0 : 0 };
        })();

    if (!kasirState) {
      return res.status(404).json({ error: `Akun kasir aktif untuk cabang ${branch} tidak ditemukan` });
    }

    const safeUser = sanitizeUser(kasirState.user);
    const minIatMs = kasirState.revokedBeforeMs > 0 ? kasirState.revokedBeforeMs + 1 : undefined;
    const token = signSessionToken(safeUser, undefined, { minIatMs });
    clearAuthUserCache(safeUser.id);

    const storageInfo = db.getStorageInfo();
    const safeStorage = {
      mode: storageInfo.mode,
      persistentCloud: storageInfo.persistentCloud,
      ephemeralWarning: storageInfo.ephemeralWarning,
    };

    res.json({
      token,
      user: safeUser,
      syncMode: getServerSyncMode(),
      storage: safeStorage,
      serverTime: new Date().toISOString(),
    });
  } catch (err: any) {
    if (
      err instanceof AuthConfigurationError ||
      err instanceof DatabaseUnavailableError ||
      err?.name === 'DatabaseUnavailableError' ||
      err?.statusCode === 503
    ) {
      return res.status(503).json({ error: err.message });
    }
    res.status(500).json({ error: 'Gagal quick-login: ' + (err.message || 'Server error') });
  }
});

// 2. Auth Me
app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => {
  const storageInfo = db.getStorageInfo();
  const safeStorage = {
    mode: storageInfo.mode,
    persistentCloud: storageInfo.persistentCloud,
    ephemeralWarning: storageInfo.ephemeralWarning,
  };
  res.json({
    user: req.authUser,
    syncMode: getServerSyncMode(),
    storage: safeStorage,
    serverTime: new Date().toISOString(),
  });
});

// 2b. User Management (Owner Only)
app.get('/api/users', requireAuth, requireAdmin, wrapAsync(async (_req, res) => {
  const users = await db.getUsers();
  res.json({ users: users.map(sanitizeUser) });
}));

app.post('/api/users', requireAuth, requireAdmin, sensitiveAdminRateLimiter, async (req: AuthedRequest, res) => {
  try {
    const { username, password, name, email, role = 'kasir', branch = 'Sompok' } = req.body || {};
    if (!username || !password || !name) {
      return res.status(400).json({ error: 'Username, nama, dan kata sandi wajib diisi.' });
    }
    const passwordStr = String(password);
    if (passwordStr.length < 6) {
      return res.status(400).json({ error: 'Kata sandi minimal 6 karakter.' });
    }
    if (passwordStr.length > MAX_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Kata sandi maksimal ${MAX_PASSWORD_LENGTH} karakter.` });
    }
    const existing = await db.getUserByUsername(String(username));
    if (existing) {
      return res.status(409).json({ error: `Username '${username}' sudah terdaftar.` });
    }

    const assignedRole = role === 'admin' ? 'admin' : 'kasir';
    const assignedBranch = assignedRole === 'admin' ? 'All' : branch === 'Suyudono' ? 'Suyudono' : 'Sompok';
    const hashed = await hashPassword(passwordStr);

    const newUser = await db.upsertUser({
      id: `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      username: String(username).trim(),
      passwordHash: hashed,
      name: String(name).trim(),
      email: String(email || `${String(username).trim()}@tehkota.com`).trim(),
      role: assignedRole,
      branch: assignedBranch,
      active: true,
    });

    await db.appendAuditLog({
      id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      recordId: newUser.id,
      entityType: 'user',
      branch: 'All',
      date: getTodayDateStr(),
      editedBy: req.authUser!.name,
      timestamp: new Date().toISOString(),
      note: `Menambahkan akun baru: ${newUser.username} (${newUser.role})`,
      changes: [
        { field: 'username', label: 'Akun Baru', before: '-', after: `${newUser.username} (${newUser.branch})` },
      ],
    });

    res.status(201).json({ success: true, user: sanitizeUser(newUser) });
  } catch (err: any) {
    sendApiError(res, err, 'Gagal membuat akun');
  }
});

app.put('/api/users/:id', requireAuth, requireAdmin, sensitiveAdminRateLimiter, async (req: AuthedRequest, res) => {
  try {
    const { id } = req.params;
    const existing = await db.getUserById(id);
    if (!existing) {
      return res.status(404).json({ error: 'Pengguna tidak ditemukan' });
    }

    const { name, email, password, active, username } = req.body || {};
    const passwordStr = password !== undefined && password !== null ? String(password) : '';
    if (passwordStr && passwordStr.length < 6) {
      return res.status(400).json({ error: 'Kata sandi baru minimal 6 karakter.' });
    }
    if (passwordStr && passwordStr.length > MAX_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Kata sandi maksimal ${MAX_PASSWORD_LENGTH} karakter.` });
    }

    const nextActive = typeof active === 'boolean' ? active : existing.active !== false;
    const updated = await db.upsertUser({
      ...existing,
      username: username ? String(username).trim() : existing.username,
      name: name ? String(name).trim() : existing.name,
      email: email ? String(email).trim() : existing.email,
      passwordHash: passwordStr ? await hashPassword(passwordStr) : existing.passwordHash,
      active: nextActive,
    });

    if (passwordStr || !nextActive) {
      if (typeof db.setMeta === 'function') {
        await db.setMeta(`token_revoked_before_ms:${id}`, String(Date.now()));
      }
    }
    clearAuthUserCache(id);

    await db.appendAuditLog({
      id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      recordId: updated.id,
      entityType: 'user',
      branch: 'All',
      date: getTodayDateStr(),
      editedBy: req.authUser!.name,
      timestamp: new Date().toISOString(),
      note: `Memperbarui akun ${updated.username}${passwordStr ? ' (termasuk kata sandi)' : ''}`,
      changes: [
        {
          field: 'userUpdate',
          label: `Akun ${updated.username}`,
          before: existing.active === false ? 'Nonaktif' : 'Aktif',
          after: updated.active === false ? 'Nonaktif' : 'Aktif',
        },
      ],
    });

    res.json({ success: true, user: sanitizeUser(updated) });
  } catch (err: any) {
    sendApiError(res, err, 'Gagal memperbarui akun');
  }
});

// 3. Get Previous Stock & Sugar Carryover (Sisa Gula kemarin -> Gula Kemarin hari ini)
app.get('/api/records/previous-stock', requireAuth, wrapAsync(async (req: AuthedRequest, res) => {
  const { branch, date } = req.query as { branch: string; date: string };
  if (!branch || !date) {
    return res.status(400).json({ error: 'Parameter branch dan date wajib diisi' });
  }
  if (!canAccessBranch(req.authUser!, branch)) {
    return res.status(403).json({ error: `Akses ditolak untuk Cabang ${branch}` });
  }

  const carryover = await getCarryoverForDate(branch as Branch, date);
  res.json(carryover);
}));

// 3b. Short-lived SSE Ticket & Real-Time SSE Stream for Multi-Device Live Sync
app.post('/api/sync/stream-ticket', requireAuth, (req: AuthedRequest, res) => {
  try {
    const syncMode = getServerSyncMode();
    if (syncMode === 'polling_only') {
      return res.json({
        ticket: null,
        expiresIn: 0,
        syncMode: 'polling_only',
      });
    }
    const ticket = signSseTicket(req.authUser!);
    res.json({
      ticket,
      expiresIn: 60,
      syncMode: 'sse',
    });
  } catch (err: any) {
    if (err instanceof AuthConfigurationError) {
      return res.status(503).json({ error: err.message });
    }
    res.status(500).json({ error: 'Gagal menerbitkan tiket sinkronisasi SSE' });
  }
});

app.get('/api/sync/stream', wrapAsync(async (req, res) => {
  // Never accept long-lived session JWT via ?token=; require Bearer header or short-lived single-purpose ?ticket=
  let user: User | null = await resolveUserFromRequest(req);
  if (!user) {
    const ticketParam = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
    const ticketCheck = verifySseTicket(ticketParam);
    if (ticketCheck.valid) {
      const state = await resolveActiveUserState(ticketCheck.payload.uid);
      if (state && (state.revokedBeforeMs === 0 || ticketCheck.payload.iat * 1000 >= state.revokedBeforeMs)) {
        user = state.user;
      }
    }
  }

  if (!user) {
    return res.status(401).json({ error: 'Tiket atau sesi SSE tidak valid.' });
  }
  const requestedBranch = (req.query.branch as string) || undefined;
  if (
    user.role !== 'admin' &&
    requestedBranch &&
    requestedBranch !== 'All' &&
    !canAccessBranch(user, requestedBranch)
  ) {
    return res.status(403).json({
      error: `Akses ditolak: Akun ${user.branch} tidak dapat berlangganan stream Cabang ${requestedBranch}.`,
    });
  }
  const effectiveBranch =
    user.role !== 'admin' ? user.branch : requestedBranch;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');

  // Serverless Vercel / Cloudflare Workers Free cannot keep long-lived SSE sockets open without hitting function invocation timeouts.
  // Immediately instruct clients to switch to polling-only without reconnecting.
  if (getServerSyncMode() === 'polling_only') {
    res.write(
      `retry: 60000\ndata: ${JSON.stringify({
        event: 'connected',
        mode: 'polling_only',
        timestamp: new Date().toISOString(),
      })}\n\n`
    );
    return res.end();
  }

  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.flushHeaders) {
    res.flushHeaders();
  }

  const clientId = `client_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const newClient: SyncClient = { id: clientId, res, branch: effectiveBranch };
  sseClients.push(newClient);

  res.write(
    `data: ${JSON.stringify({ event: 'connected', clientId, timestamp: new Date().toISOString() })}\n\n`
  );

  req.on('close', () => {
    const idx = sseClients.findIndex((c) => c.id === clientId);
    if (idx !== -1) sseClients.splice(idx, 1);
  });
}));

// 3c. Periodic Sync endpoint for cross-device updates (works on Cloudflare Workers & Node.js)
app.get('/api/sync/poll', requireAuth, wrapAsync(async (req: AuthedRequest, res) => {
  const { branch, since } = req.query as { branch?: string; since?: string };
  if (
    req.authUser!.role !== 'admin' &&
    branch &&
    branch !== 'All' &&
    !canAccessBranch(req.authUser!, branch)
  ) {
    return res.status(403).json({
      error: `Akses ditolak: Akun ${req.authUser!.branch} tidak dapat mengambil pembaruan Cabang ${branch}.`,
    });
  }

  const targetBranch = req.authUser!.role === 'admin' ? branch : req.authUser!.branch;
  const scopedRecordBranch = targetBranch && targetBranch !== 'All' ? targetBranch : undefined;
  const scopedTransferBranch = req.authUser!.role !== 'admin' ? req.authUser!.branch : undefined;
  const scopedAuditBranch = req.authUser!.role === 'admin' ? undefined : req.authUser!.branch;

  const parsedSinceMs = since ? new Date(since).getTime() : NaN;
  const validSinceIso = !Number.isNaN(parsedSinceMs) ? new Date(parsedSinceMs).toISOString() : undefined;
  const syncMode = getServerSyncMode();

  let records: RekapRecord[] = [];
  let transfers: BranchTransfer[] = [];
  let auditLogs: AuditLogEntry[] = [];
  let responseServerTime = new Date().toISOString();

  if (validSinceIso) {
    const watermark = await db.getSyncWatermark({
      branch: scopedRecordBranch,
      transferBranch: scopedTransferBranch,
      auditBranch: scopedAuditBranch,
    });
    const isAfterSince = (ts: string | null): boolean => {
      if (!ts) return false;
      const ms = new Date(ts).getTime();
      return !Number.isNaN(ms) && ms > parsedSinceMs;
    };

    const recordsChanged = isAfterSince(watermark.maxRecordAt);
    const transfersChanged = isAfterSince(watermark.maxTransferAt);
    const auditsChanged = isAfterSince(watermark.maxAuditAt);

    if (!recordsChanged && !transfersChanged && !auditsChanged) {
      return res.json({
        timestamp: responseServerTime,
        records: [],
        transfers: [],
        auditLogs: [],
        hasDeletions: false,
        deletedItems: [],
        hasUpdates: false,
        serverTime: validSinceIso,
        syncMode,
      });
    }

    if (isCloudflareWorkersRuntime()) {
      // Workers Hyperdrive scope uses 1 pg.Client per request — run sequentially to avoid socket pipelining
      records = recordsChanged
        ? await db.getRecords({ branch: scopedRecordBranch, since: validSinceIso, limit: 90 })
        : [];
      transfers = transfersChanged
        ? await db.getTransfers({ branch: scopedTransferBranch, since: validSinceIso, limit: 50 })
        : [];
      auditLogs = auditsChanged
        ? await db.getAuditLogs({ branch: scopedAuditBranch, since: validSinceIso, includeGlobal: true, limit: 50 })
        : [];
    } else {
      [records, transfers, auditLogs] = await Promise.all([
        recordsChanged
          ? db.getRecords({ branch: scopedRecordBranch, since: validSinceIso, limit: 90 })
          : Promise.resolve([]),
        transfersChanged
          ? db.getTransfers({ branch: scopedTransferBranch, since: validSinceIso, limit: 50 })
          : Promise.resolve([]),
        auditsChanged
          ? db.getAuditLogs({ branch: scopedAuditBranch, since: validSinceIso, includeGlobal: true, limit: 50 })
          : Promise.resolve([]),
      ]);
    }

    const candidateTimestamps = [
      validSinceIso,
      watermark.maxRecordAt,
      watermark.maxTransferAt,
      watermark.maxAuditAt,
    ].filter((v): v is string => Boolean(v));
    let maxMs = parsedSinceMs;
    let maxIso = validSinceIso;
    for (const ts of candidateTimestamps) {
      const ms = new Date(ts).getTime();
      if (!Number.isNaN(ms) && ms > maxMs) {
        maxMs = ms;
        maxIso = new Date(ms).toISOString();
      }
    }
    responseServerTime = maxIso;
  } else {
    if (isCloudflareWorkersRuntime()) {
      records = await db.getRecords({ branch: scopedRecordBranch, limit: 90 });
      transfers = await db.getTransfers({ branch: scopedTransferBranch, limit: 50 });
      auditLogs = await db.getAuditLogs({ branch: scopedAuditBranch, includeGlobal: true, limit: 30 });
    } else {
      [records, transfers, auditLogs] = await Promise.all([
        db.getRecords({ branch: scopedRecordBranch, limit: 90 }),
        db.getTransfers({ branch: scopedTransferBranch, limit: 50 }),
        db.getAuditLogs({ branch: scopedAuditBranch, includeGlobal: true, limit: 30 }),
      ]);
    }

    const candidateTimestamps = [
      ...records.map((r) => r.updatedAt || r.createdAt),
      ...transfers.map((t) => t.updatedAt || t.createdAt),
      ...auditLogs.map((a) => a.timestamp),
    ].filter((v): v is string => Boolean(v));
    let maxMs = -Infinity;
    let maxIso = responseServerTime;
    for (const ts of candidateTimestamps) {
      const ms = new Date(ts).getTime();
      if (!Number.isNaN(ms) && ms > maxMs) {
        maxMs = ms;
        maxIso = new Date(ms).toISOString();
      }
    }
    if (candidateTimestamps.length > 0) {
      responseServerTime = maxIso;
    }
  }

  const deletionLogs = auditLogs.filter(
    (l) =>
      l.changes?.some((c) => c.field === 'delete' || c.field === 'reset') ||
      l.entityType === 'backup'
  );
  const hasDeletions = deletionLogs.length > 0;
  const deletedItems = deletionLogs.map((l) => ({
    id: l.recordId,
    branch: l.branch,
    date: l.date,
    isReset: Boolean(l.changes?.some((c) => c.field === 'reset')) || l.entityType === 'backup',
  }));

  res.json({
    timestamp: new Date().toISOString(),
    records,
    transfers,
    auditLogs: auditLogs.slice(0, 50),
    hasDeletions,
    deletedItems,
    hasUpdates: records.length > 0 || transfers.length > 0 || hasDeletions,
    serverTime: responseServerTime,
    syncMode,
  });
}));

// 3d. Audit Logs endpoint
app.get('/api/audit-logs', requireAuth, wrapAsync(async (req: AuthedRequest, res) => {
  const { branch, recordId } = req.query as { branch?: string; recordId?: string };
  if (
    req.authUser!.role !== 'admin' &&
    branch &&
    branch !== 'All' &&
    !canAccessBranch(req.authUser!, branch)
  ) {
    return res.status(403).json({
      error: `Akses ditolak: Akun ${req.authUser!.branch} tidak dapat melihat log aktivitas Cabang ${branch}.`,
    });
  }
  const effectiveBranch = req.authUser!.role === 'admin' ? branch : req.authUser!.branch;
  const logs = await db.getAuditLogs({ branch: effectiveBranch, recordId, limit: 100 });
  res.json({ auditLogs: logs });
}));

// 4. List Records with full range, SQL date/search filters, default limit & WIB dates support
app.get('/api/records', requireAuth, wrapAsync(async (req: AuthedRequest, res) => {
  const { branch, month, date, range, query, startDate, endDate, limit: rawLimit } = req.query as {
    branch?: string;
    month?: string;
    date?: string;
    range?: string;
    query?: string;
    startDate?: string;
    endDate?: string;
    limit?: string;
  };

  if (branch && branch !== 'All' && !canAccessBranch(req.authUser!, branch)) {
    return res.status(403).json({
      error: `Akses ditolak: Akun ${req.authUser!.branch} tidak dapat melihat data Cabang ${branch}.`,
    });
  }

  await runAutoClosingCatchupIfNeeded('catchup').catch(() => null);
  const effectiveBranch = req.authUser!.role === 'admin' ? branch : req.authUser!.branch;

  let resolvedDate = date;
  let resolvedStartDate = startDate;
  const resolvedEndDate = endDate;

  if (!resolvedDate && range) {
    if (range === 'today') {
      resolvedDate = getTodayDateStr();
    } else if (range === 'yesterday') {
      resolvedDate = getYesterdayDateStr();
    } else if (range === '7days') {
      resolvedStartDate = getJakartaDateOffsetStr(-7);
    } else if (range === '30days') {
      resolvedStartDate = getJakartaDateOffsetStr(-30);
    }
  }

  const parsedLimit = rawLimit ? Number(rawLimit) : NaN;
  const hasExplicitRange = Boolean(
    resolvedDate || month || resolvedStartDate || resolvedEndDate || range
  );
  const effectiveLimit =
    Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(500, Math.floor(parsedLimit))
      : hasExplicitRange
      ? 500
      : 90;

  const list = await db.getRecords({
    branch: effectiveBranch,
    month,
    date: resolvedDate,
    startDate: resolvedStartDate,
    endDate: resolvedEndDate,
    search: query?.trim() || undefined,
    limit: effectiveLimit,
  });

  list.sort((a, b) => b.date.localeCompare(a.date));
  res.json({ records: list });
}));

// 5. Get Record by ID
app.get('/api/records/:id', requireAuth, wrapAsync(async (req: AuthedRequest, res) => {
  const { id } = req.params;
  const record = await db.getRecordById(id);
  if (!record) {
    return res.status(404).json({ error: 'Rekapan tidak ditemukan' });
  }
  if (!canAccessBranch(req.authUser!, record.branch)) {
    return res.status(403).json({ error: `Akses ditolak untuk Cabang ${record.branch}` });
  }
  const relatedAuditLogs = await db.getAuditLogs({ recordId: id });
  res.json({ record: { ...record, auditLogs: relatedAuditLogs } });
}));

// 6. Create or Update Record with RBAC, Conflict Check, & Audit Trail
app.post('/api/records', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const body = req.body || {};
    const {
      id,
      branch,
      date,
      timeStr,
      status = 'saved',
      stocks,
      expenses = [],
      totalOmset = 0,
      qris = 0,
      omsetAkhir: bodyOmsetAkhir,
      gulaDetail,
      catatanGrab,
      catatanBarang,
      notes,
      mode, // optional: 'create' | 'update'
      expectedUpdatedAt,
      forceOverwrite = false,
      isAutosave = false,
      clientId: bodyClientId,
      deviceId: bodyDeviceId,
      clientMutationId: bodyMutationId,
    } = body;

    const clientId = normalizeClientMetaToken(bodyClientId ?? req.headers['x-client-id']);
    const deviceId = normalizeClientMetaToken(bodyDeviceId ?? req.headers['x-device-id']);
    const clientMutationId = normalizeClientMetaToken(bodyMutationId ?? req.headers['x-mutation-id']);

    if (!branch || !date) {
      return res.status(400).json({ error: 'Cabang dan tanggal wajib diisi' });
    }
    if (!isValidDateStr(date)) {
      return res.status(400).json({ error: 'Format tanggal tidak valid. Gunakan format YYYY-MM-DD.' });
    }
    if (branch !== 'Sompok' && branch !== 'Suyudono') {
      return res.status(400).json({ error: 'Cabang harus Sompok atau Suyudono' });
    }
    if (expenses !== undefined && !Array.isArray(expenses)) {
      return res.status(400).json({ error: 'Format daftar pengeluaran tidak valid.' });
    }
    if (qris !== undefined && qris !== null && qris !== '' && !Number.isFinite(Number(qris))) {
      return res.status(400).json({ error: 'Nominal QRIS harus berupa angka valid.' });
    }
    if (
      bodyOmsetAkhir !== undefined &&
      bodyOmsetAkhir !== null &&
      bodyOmsetAkhir !== '' &&
      !Number.isFinite(Number(bodyOmsetAkhir))
    ) {
      return res.status(400).json({ error: 'Nominal Omset Akhir harus berupa angka valid.' });
    }

    // Strict server-side RBAC check based on verified JWT user
    if (!canAccessBranch(req.authUser!, branch)) {
      return res.status(403).json({
        error: `Akses ditolak: Akun kasir ${req.authUser!.branch} tidak memiliki hak akses untuk menyimpan atau mengubah data Cabang ${branch}.`,
      });
    }

    const isDraftSave = status === 'draft';

    const existingRecord = id
      ? await db.getRecordById(id)
      : await db.getRecordByBranchDate(branch, date);

    const sameBranchDateRecord =
      !existingRecord ? await db.getRecordByBranchDate(branch, date) : existingRecord;

    // Idempotency guard: safely return existing record when the exact same mutation is retried after a dropped response
    if (
      clientMutationId &&
      sameBranchDateRecord &&
      sameBranchDateRecord.lastMutationId === clientMutationId &&
      (!sameBranchDateRecord.lastEditedByUserId || sameBranchDateRecord.lastEditedByUserId === req.authUser!.id)
    ) {
      return res.json({
        success: true,
        deduplicated: true,
        message: 'Perubahan sudah tersimpan di database pusat.',
        record: sameBranchDateRecord,
      });
    }

    // Guard: Never allow any draft save (autosave or manual Simpan Draf) to downgrade an already-finalized record
    if (isDraftSave && sameBranchDateRecord && sameBranchDateRecord.status !== 'draft') {
      return res.status(409).json({
        error: `Rekapan Cabang ${branch} tanggal ${date} sudah berstatus FINAL dan tidak dapat ditimpa menjadi draf.`,
        conflictType: 'already_finalized',
        serverRecord: sameBranchDateRecord,
      });
    }

    // Branch isolation is already enforced via canAccessBranch above; Kasir may revise FINAL records of their own branch with full audit trail.

    // Prevent silent duplicate creation
    if (mode === 'create' && sameBranchDateRecord && sameBranchDateRecord.status !== 'draft' && !forceOverwrite) {
      return res.status(409).json({
        error: `Rekapan Cabang ${branch} tanggal ${date} sudah tersimpan sebelumnya oleh ${sameBranchDateRecord.createdBy}.`,
        conflictType: 'duplicate_date',
        serverRecord: sameBranchDateRecord,
      });
    }

    // Prevent silent concurrent overwrite if another device or different user edited while this user was editing.
    // Same-tab retries/keepalive or same-device same-user tabs never trigger false multi-device conflicts.
    const isSameTabOrigin = Boolean(
      clientId &&
        sameBranchDateRecord?.lastClientId &&
        clientId === sameBranchDateRecord.lastClientId &&
        sameBranchDateRecord.lastEditedByUserId === req.authUser!.id
    );
    const isSameDeviceSession = Boolean(
      deviceId &&
        sameBranchDateRecord?.lastDeviceId &&
        deviceId === sameBranchDateRecord.lastDeviceId &&
        sameBranchDateRecord.lastEditedByUserId === req.authUser!.id
    );
    if (
      expectedUpdatedAt &&
      sameBranchDateRecord &&
      sameBranchDateRecord.updatedAt &&
      sameBranchDateRecord.updatedAt !== expectedUpdatedAt &&
      !forceOverwrite &&
      !isSameTabOrigin &&
      !isSameDeviceSession
    ) {
      return res.status(409).json({
        error: `Konflik Edit: Rekapan ini baru saja diperbarui oleh ${sameBranchDateRecord.lastEditedBy || sameBranchDateRecord.createdBy} pada ${new Date(sameBranchDateRecord.updatedAt).toLocaleTimeString('id-ID')} WIB.`,
        conflictType: 'concurrent_edit',
        serverRecord: sameBranchDateRecord,
      });
    }

    const targetExisting = sameBranchDateRecord || existingRecord;
    const isUpdate = Boolean(targetExisting);
    const recordId =
      targetExisting?.id || id || `rek_${branch.toLowerCase()}_${date.replace(/-/g, '')}`;

    // Anchor stock SA & gulaKemarin server-side from authoritative prior FINAL record on same branch
    const priorCarryover = await getCarryoverForDate(branch, date);

    // Validate gula if provided (autosave/draft non-blocking for partial mid-day sugar input; final strict)
    let normalizedGula = gulaDetail;
    if (gulaDetail) {
      const submittedKemarin = Math.max(0, Number(gulaDetail.gulaKemarin) || 0);
      const effectiveKemarin = priorCarryover.hasPreviousGula
        ? priorCarryover.gulaKemarin
        : submittedKemarin;
      const candidateGula = {
        gulaAmbil: Math.max(0, Number(gulaDetail.gulaAmbil) || 0),
        gulaKemarin: effectiveKemarin,
        sisaGula: Math.max(0, Number(gulaDetail.sisaGula) || 0),
        gulaCair: Math.max(0, Number(gulaDetail.gulaCair) || 0),
      };
      const check = isDraftSave ? validateGulaForDraft(candidateGula) : validateGulaDetail(candidateGula);
      if (!check.valid) {
        const anchoredHint =
          priorCarryover.hasPreviousGula && Math.abs(submittedKemarin - effectiveKemarin) > 0.001
            ? ` (Catatan: Gula Kemarin dikunci otomatis ke ${effectiveKemarin} KG sesuai rekapan final sebelumnya${priorCarryover.previousDate ? ` tanggal ${priorCarryover.previousDate}` : ''}).`
            : '';
        return res.status(400).json({ error: `${check.error || 'Input gula tidak valid'}${anchoredHint}` });
      }
      normalizedGula = {
        ...candidateGula,
        habisGula: calculateHabisGula(
          candidateGula.gulaAmbil,
          candidateGula.gulaKemarin,
          candidateGula.sisaGula,
          candidateGula.gulaCair
        ),
      };
    }

    const incomingStocksValid = Array.isArray(stocks) && stocks.length > 0;
    const normalizedStocks = incomingStocksValid
      ? stocks.map((s: any) => {
          const hasProductDetail =
            isProductSoCalculatorItem(s.name) && s.soDetail && typeof s.soDetail === 'object';
          const normalizedSoDetail = hasProductDetail
            ? {
                eceran: Math.max(0, Number(s.soDetail.eceran) || 0),
                pcs: Math.max(0, Number(s.soDetail.pcs) || 0),
                calculatedSo: calculateProductEceranPcsSO(s.soDetail.eceran, s.soDetail.pcs),
              }
            : undefined;
          const anchoredSa =
            priorCarryover.hasPrevious && priorCarryover.stocks[s.name] !== undefined
              ? priorCarryover.stocks[s.name]
              : Number(s.sa) || 0;
          const inQty = Math.max(0, Number(s.inQty) || 0);
          const outQty = Math.max(0, Number(s.outQty) || 0);
          return {
            ...s,
            sa: anchoredSa,
            inQty,
            outQty,
            st: calculateStokAkhir(anchoredSa, inQty, outQty),
            so: normalizedSoDetail ? normalizedSoDetail.calculatedSo : normalizeSoValue(s.so),
            ...(normalizedSoDetail ? { soDetail: normalizedSoDetail } : {}),
          };
        })
      : targetExisting && Array.isArray(targetExisting.stocks) && targetExisting.stocks.length > 0
      ? targetExisting.stocks
      : [];

    const sanitizedExpenses = inspectExpenses(expenses).sanitizedForSave;
    const totalPengeluaran = calculateTotalPengeluaran(sanitizedExpenses);
    const qrisNum = Math.max(0, Number(qris) || 0);
    const normalizeOptionalNote = (incoming: unknown, existingVal?: string): string => {
      if (incoming === undefined) return existingVal || '';
      return typeof incoming === 'string' ? incoming : String(incoming ?? '');
    };
    const normalizedCatatanGrab = normalizeOptionalNote(catatanGrab, targetExisting?.catatanGrab);
    const normalizedCatatanBarang = normalizeOptionalNote(catatanBarang, targetExisting?.catatanBarang);
    const normalizedNotes = normalizeOptionalNote(notes, targetExisting?.notes);
    const hasExplicitOmsetAkhir = bodyOmsetAkhir !== undefined && bodyOmsetAkhir !== null;
    const omsetAkhir = hasExplicitOmsetAkhir
      ? Number(bodyOmsetAkhir) || 0
      : calculateOmsetAkhir(totalOmset, totalPengeluaran, qrisNum);
    const computedTotalOmset = calculateOmsetKotor(totalPengeluaran, qrisNum, omsetAkhir);
    const now = new Date().toISOString();
    const editorName = req.authUser!.name || req.authUser!.username;

    const changes: AuditChangeDetail[] = [];
    if (targetExisting) {
      if (targetExisting.totalOmset !== computedTotalOmset) {
        changes.push({
          field: 'totalOmset',
          label: 'Omset Kotor',
          before: targetExisting.totalOmset,
          after: computedTotalOmset,
        });
      }
      if (targetExisting.totalPengeluaran !== totalPengeluaran) {
        changes.push({
          field: 'totalPengeluaran',
          label: 'Total Pengeluaran',
          before: targetExisting.totalPengeluaran,
          after: totalPengeluaran,
        });
      }
      if (targetExisting.qris !== qrisNum) {
        changes.push({
          field: 'qris',
          label: 'QRIS / Non Tunai',
          before: targetExisting.qris,
          after: qrisNum,
        });
      }
      if (targetExisting.omsetAkhir !== omsetAkhir) {
        changes.push({
          field: 'omsetAkhir',
          label: 'Omset Bersih',
          before: targetExisting.omsetAkhir,
          after: omsetAkhir,
        });
      }
      if (normalizedGula) {
        const oldGula = targetExisting.gulaDetail;
        if (
          !oldGula ||
          oldGula.habisGula !== normalizedGula.habisGula ||
          oldGula.sisaGula !== normalizedGula.sisaGula ||
          oldGula.gulaAmbil !== normalizedGula.gulaAmbil ||
          oldGula.gulaCair !== normalizedGula.gulaCair
        ) {
          changes.push({
            field: 'gulaDetail.habisGula',
            label: 'Gula Habis (KG)',
            before: oldGula ? `${oldGula.habisGula} kg (sisa ${oldGula.sisaGula})` : 0,
            after: `${normalizedGula.habisGula} kg (sisa ${normalizedGula.sisaGula})`,
          });
        }
      }
      if (Array.isArray(normalizedStocks) && Array.isArray(targetExisting.stocks)) {
        for (const newS of normalizedStocks) {
          const oldS = targetExisting.stocks.find((s) => s.name === newS.name);
          if (
            oldS &&
            (oldS.st !== newS.st ||
              (oldS.so ?? null) !== (newS.so ?? null) ||
              oldS.inQty !== newS.inQty ||
              oldS.outQty !== newS.outQty)
          ) {
            changes.push({
              field: `stock_${newS.name}`,
              label: `Stok ${newS.name}`,
              before: `IN:${oldS.inQty} OUT:${oldS.outQty} ST:${oldS.st} SO:${oldS.so ?? '-'}`,
              after: `IN:${newS.inQty} OUT:${newS.outQty} ST:${newS.st} SO:${newS.so ?? '-'}`,
            });
          }
        }
      }
      if ((targetExisting.catatanGrab || '') !== normalizedCatatanGrab) {
        changes.push({
          field: 'catatanGrab',
          label: 'Catatan Grab',
          before: targetExisting.catatanGrab || '-',
          after: normalizedCatatanGrab || '-',
        });
      }
      if ((targetExisting.catatanBarang || '') !== normalizedCatatanBarang) {
        changes.push({
          field: 'catatanBarang',
          label: 'Catatan Barang',
          before: targetExisting.catatanBarang || '-',
          after: normalizedCatatanBarang || '-',
        });
      }
      if ((targetExisting.notes || '') !== normalizedNotes) {
        changes.push({
          field: 'notes',
          label: 'Catatan Tambahan Kasir / Outlet',
          before: targetExisting.notes || '-',
          after: normalizedNotes || '-',
        });
      }
    }

    let auditEntry: AuditLogEntry | undefined;
    const shouldWriteAudit = (!isUpdate || changes.length > 0) && !(isAutosave && isUpdate && isDraftSave);
    if (shouldWriteAudit) {
      const combinedNoteSummary = [
        normalizedCatatanGrab ? `Grab: ${normalizedCatatanGrab}` : '',
        normalizedCatatanBarang ? `Barang: ${normalizedCatatanBarang}` : '',
        normalizedNotes,
      ]
        .filter(Boolean)
        .join(' | ');
      auditEntry = {
        id: `audit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        recordId,
        entityType: 'rekap',
        branch,
        date,
        editedBy: editorName,
        timestamp: now,
        note: !isUpdate
          ? isDraftSave
            ? `Membuat draf rekapan otomatis Cabang ${branch}`
            : `Membuat rekapan baru Cabang ${branch}`
          : combinedNoteSummary || 'Perubahan data rekapan dari perangkat',
        changes: !isUpdate
          ? [
              {
                field: 'create',
                label: isDraftSave ? 'Draf Baru' : 'Input Baru',
                before: '-',
                after: `Omset Rp ${computedTotalOmset.toLocaleString('id-ID')} • Status ${status}`,
              },
            ]
          : changes,
      };
    }

    const existingLogs = targetExisting?.auditLogs || [];
    const mergedLogs = (auditEntry ? [auditEntry, ...existingLogs] : existingLogs).slice(0, 30);

    const newRecord: RekapRecord = {
      id: recordId,
      branch,
      date,
      timeStr: timeStr || getJakartaTimeStr(),
      createdAt: targetExisting ? targetExisting.createdAt : now,
      updatedAt: now,
      createdBy: targetExisting ? targetExisting.createdBy : editorName,
      lastEditedBy: isUpdate ? editorName : undefined,
      lastEditedAt: isUpdate ? now : undefined,
      lastEditedByUserId: req.authUser!.id,
      lastClientId: clientId,
      lastDeviceId: deviceId,
      lastMutationId: clientMutationId,
      revisionCount: targetExisting
        ? (targetExisting.revisionCount || 0) + (changes.length > 0 && !isAutosave ? 1 : 0)
        : 0,
      status: status as 'draft' | 'saved' | 'final',
      closedBySystem: isDraftSave ? false : targetExisting?.closedBySystem,
      closedBy: isDraftSave ? undefined : targetExisting?.closedBy || editorName,
      autoClosedAt: isDraftSave ? undefined : targetExisting?.autoClosedAt,
      closingNote: isDraftSave ? undefined : targetExisting?.closingNote,
      stocks: normalizedStocks,
      expenses: sanitizedExpenses,
      totalOmset: computedTotalOmset,
      totalPengeluaran,
      qris: qrisNum,
      omsetAkhir,
      gulaDetail: normalizedGula || undefined,
      catatanGrab: normalizedCatatanGrab,
      catatanBarang: normalizedCatatanBarang,
      notes: normalizedNotes,
      auditLogs: mergedLogs,
    };

    await db.upsertRecord(newRecord);

    if (auditEntry) {
      try {
        await db.appendAuditLog(auditEntry);
      } catch (auditErr) {
        console.warn('[Teh Kota API] Record committed but audit log write failed:', auditErr);
      }
    }

    // Jika rekapan difinalisasi manual, tandai log closing (jika pernah gagal/pending) sebagai terselesaikan
    if (!isDraftSave) {
      try {
        const existingClosingLog = await db.getClosingLogByBranchDate(branch, date);
        if (existingClosingLog && existingClosingLog.status !== 'success') {
          await db.upsertClosingLog({
            ...existingClosingLog,
            status: 'success',
            reason: `Diselesaikan manual oleh ${editorName}`,
            lastAttemptAt: now,
            resolvedAt: now,
            resolvedBy: editorName,
            recordId: newRecord.id,
          });
        }
      } catch (closingLogErr) {
        console.warn('[Teh Kota API] Record committed but closing log update failed:', closingLogErr);
      }
    }

    // Cascade hanya dijalankan jika rekapan sudah FINAL (bukan draf berjalan)
    let cascaded: RekapRecord[] = [];
    let cascadeWarning: string | undefined;
    if (!isDraftSave) {
      try {
        cascaded = await cascadeSubsequentRecords(branch, date, newRecord.stocks);
      } catch (cascadeErr: any) {
        console.warn('[Teh Kota API] Record committed but cascade failed:', cascadeErr);
        cascadeWarning = 'Rekapan tersimpan, tetapi sinkronisasi stok hari berikutnya perlu dimuat ulang.';
      }
    }

    broadcastSyncEvent({
      event: isUpdate ? 'record_updated' : 'record_created',
      branch,
      date,
      record: newRecord,
      editedBy: editorName,
      auditLog: auditEntry,
      isAutosave,
      sourceClientId: clientId,
      sourceDeviceId: deviceId,
      sourceMutationId: clientMutationId,
      sourceUserId: req.authUser!.id,
      timestamp: now,
    });

    for (const subRec of cascaded) {
      broadcastSyncEvent({
        event: 'record_updated',
        branch: subRec.branch,
        date: subRec.date,
        record: subRec,
        editedBy: editorName,
        sourceClientId: clientId,
        sourceDeviceId: deviceId,
        sourceUserId: req.authUser!.id,
        timestamp: subRec.updatedAt || now,
      });
    }

    res.json({
      success: true,
      message: cascadeWarning
        ? cascadeWarning
        : isAutosave
        ? 'Tersimpan otomatis ke database'
        : isUpdate
        ? 'Perubahan rekapan berhasil disimpan ke database pusat!'
        : status === 'draft'
        ? 'Draf rekapan berhasil disimpan'
        : 'Rekapan berhasil disimpan ke database pusat!',
      ...(cascadeWarning ? { warning: cascadeWarning } : {}),
      record: newRecord,
    });
  } catch (err: any) {
    sendApiError(res, err, 'Gagal menyimpan rekapan');
  }
});

// 7. Delete Record (Transactional PostgreSQL / JSON + RBAC + Stock Recalc + Audit)
app.delete('/api/records/:id', requireAuth, sensitiveAdminRateLimiter, async (req: AuthedRequest, res) => {
  try {
    const { id } = req.params;
    const existing = await db.getRecordById(id);
    if (!existing) {
      return res.status(404).json({ error: 'Rekapan tidak ditemukan di database' });
    }
    if (!canAccessBranch(req.authUser!, existing.branch)) {
      return res.status(403).json({
        error: `Akses ditolak: Anda tidak memiliki izin menghapus rekapan Cabang ${existing.branch}.`,
      });
    }
    // Branch isolation is already enforced via canAccessBranch above; Kasir may delete FINAL records of their own branch with full audit trail.

    const now = new Date().toISOString();
    const deleteResult = await db.deleteRecordWithAudit(id, (deleted) => ({
      id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      recordId: deleted.id,
      entityType: 'rekap',
      branch: deleted.branch,
      date: deleted.date,
      editedBy: req.authUser!.name,
      timestamp: now,
      note: `Menghapus permanen rekapan Cabang ${deleted.branch} tgl ${deleted.date}`,
      changes: [
        {
          field: 'delete',
          label: 'Hapus Rekapan',
          before: `Omset Rp ${(deleted.totalOmset || 0).toLocaleString('id-ID')}`,
          after: 'Dihapus Permanen',
        },
      ],
    }));

    if (!deleteResult) {
      return res.status(404).json({ error: 'Rekapan sudah tidak ada di database' });
    }

    // Recalculate SA & ST on subsequent days for the affected branch
    const cascadedAfterDelete = await recalculateBranchChainAfterDelete(
      deleteResult.deleted.branch,
      deleteResult.deleted.date
    );

    broadcastSyncEvent({
      event: 'record_deleted',
      branch: deleteResult.deleted.branch,
      date: deleteResult.deleted.date,
      deletedId: id,
      editedBy: req.authUser!.name,
      auditLog: deleteResult.auditEntry,
      timestamp: now,
    });

    for (const subRec of cascadedAfterDelete) {
      broadcastSyncEvent({
        event: 'record_updated',
        branch: subRec.branch,
        date: subRec.date,
        record: subRec,
        editedBy: req.authUser!.name,
        timestamp: subRec.updatedAt || now,
      });
    }

    res.json({
      success: true,
      message: `Rekapan Cabang ${deleteResult.deleted.branch} (${deleteResult.deleted.date}) berhasil dihapus permanen dari database.`,
      deletedId: id,
      deletedRecord: {
        id: deleteResult.deleted.id,
        branch: deleteResult.deleted.branch,
        date: deleteResult.deleted.date,
      },
      remainingCount: deleteResult.remainingCount,
    });
  } catch (err: any) {
    sendApiError(res, err, 'Gagal menghapus rekapan di database');
  }
});

// 7b. Reset Operational Records (Owner Only + Transactional + Auto-Backup before Reset)
app.post('/api/records/reset', requireAuth, requireAdmin, sensitiveAdminRateLimiter, async (req: AuthedRequest, res) => {
  try {
    const { branch = 'All', includeTransfers = false } = req.body || {};
    const targetBranch = branch === 'Sompok' || branch === 'Suyudono' ? branch : 'All';

    await db.createBackup(
      req.authUser!.name,
      `Auto-backup sebelum reset data operasional (${targetBranch === 'All' ? 'Sompok & Suyudono' : targetBranch})`
    );

    const now = new Date().toISOString();
    const resetAudit: AuditLogEntry = {
      id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      recordId: `reset_${targetBranch}`,
      entityType: 'backup',
      branch: targetBranch,
      date: getTodayDateStr(),
      editedBy: req.authUser!.name,
      timestamp: now,
      note: `Hapus seluruh rekapan operasional ${targetBranch === 'All' ? 'Cabang Sompok & Suyudono' : `Cabang ${targetBranch}`} (akun, produk, harga & pengaturan tetap aman)`,
      changes: [
        {
          field: 'reset',
          label: 'Reset Data Operasional',
          before: targetBranch === 'All' ? 'Sompok & Suyudono' : targetBranch,
          after: 'Dihapus Permanen',
        },
      ],
    };

    const result = await db.resetBranchRecords(targetBranch, {
      includeTransfers: Boolean(includeTransfers),
      auditEntry: resetAudit,
    });

    broadcastSyncEvent({
      event: 'batch_sync',
      branch: targetBranch,
      editedBy: req.authUser!.name,
      auditLog: resetAudit,
      timestamp: now,
    });

    res.json({
      success: true,
      message:
        targetBranch === 'All'
          ? `Seluruh rekapan operasional Sompok & Suyudono (${result.deletedCount} rekapan) berhasil dihapus permanen. Akun, produk & pengaturan tetap terjaga.`
          : `Rekapan Cabang ${targetBranch} (${result.deletedCount} rekapan) berhasil dihapus permanen.`,
      branch: targetBranch,
      deletedCount: result.deletedCount,
      deletedTransfers: result.deletedTransfers,
      remainingCount: result.remainingCount,
    });
  } catch (err: any) {
    sendApiError(res, err, 'Gagal mereset data operasional di database');
  }
});

// ----------------------------------------------------
// 8. INTER-BRANCH DELIVERY NOTES (CATATAN PENGIRIMAN BARANG)
// ----------------------------------------------------
app.get('/api/transfers', requireAuth, wrapAsync(async (req: AuthedRequest, res) => {
  const { branch, status, startDate, endDate, search, limit: rawLimit } = req.query as {
    branch?: string;
    status?: string;
    startDate?: string;
    endDate?: string;
    search?: string;
    limit?: string;
  };

  const effectiveBranch = req.authUser!.role !== 'admin' ? req.authUser!.branch : branch;
  const parsedLimit = rawLimit ? Number(rawLimit) : NaN;
  const isPendingQuery = status === 'Menunggu Diterima';
  const hasDateRange = Boolean(startDate || endDate);
  const effectiveLimit =
    Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(500, Math.floor(parsedLimit))
      : isPendingQuery
      ? 200
      : hasDateRange
      ? 250
      : 60;

  const transfers = await db.getTransfers({
    branch: effectiveBranch && effectiveBranch !== 'All' ? effectiveBranch : undefined,
    status: status && status !== 'All' ? status : undefined,
    startDate: startDate || undefined,
    endDate: endDate || undefined,
    search: search?.trim() || undefined,
    limit: effectiveLimit,
  });

  res.json({ transfers });
}));

app.post('/api/transfers', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const { date, senderBranch, receiverBranch, items, notes = '', senderName } = req.body || {};

    if (!date || !senderBranch || !receiverBranch) {
      return res.status(400).json({ error: 'Tanggal, cabang pengirim, dan cabang penerima wajib diisi.' });
    }
    if (senderBranch === receiverBranch) {
      return res.status(400).json({ error: 'Cabang pengirim dan cabang penerima tidak boleh sama.' });
    }
    if (!canAccessBranch(req.authUser!, senderBranch)) {
      return res.status(403).json({
        error: `Akses ditolak: Akun Cabang ${req.authUser!.branch} hanya dapat membuat pengiriman dari cabangnya sendiri.`,
      });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Minimal harus ada 1 barang yang dikirim.' });
    }

    const cleanItems: TransferItem[] = [];
    for (const item of items) {
      const qty = Number(item.sentQty);
      if (!item.itemName || !String(item.itemName).trim()) {
        return res.status(400).json({ error: 'Semua baris barang harus memiliki nama barang.' });
      }
      if (!Number.isFinite(qty) || qty <= 0) {
        return res.status(400).json({ error: `Jumlah kirim untuk "${item.itemName}" harus lebih dari 0.` });
      }
      cleanItems.push({
        id: item.id || `ti_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        itemName: String(item.itemName).trim(),
        isCustom: Boolean(item.isCustom),
        unit: String(item.unit || 'pcs').trim(),
        sentQty: Math.round(qty * 100) / 100,
        note: item.note ? String(item.note).trim() : undefined,
      });
    }

    const yymmdd = String(date).replace(/-/g, '').slice(2, 8);
    const sameDayCount = (await db.countTransfersByDate(date)) + 1;
    const transferNumber = `KRM-${yymmdd}-${String(sameDayCount).padStart(3, '0')}`;
    const now = new Date().toISOString();
    const operatorName = String(senderName || req.authUser!.name).trim();

    const transfer: BranchTransfer = {
      id: req.body?.id || `tr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      transferNumber,
      date,
      senderBranch,
      receiverBranch,
      items: cleanItems,
      notes: String(notes || '').trim(),
      senderName: operatorName,
      status: 'Menunggu Diterima',
      createdBy: req.authUser!.name,
      createdAt: now,
      updatedAt: now,
      stockAppliedToSender: true,
      stockAppliedToReceiver: false,
      auditLogs: [
        {
          id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          recordId: transferNumber,
          entityType: 'transfer',
          branch: senderBranch,
          date,
          editedBy: req.authUser!.name,
          timestamp: now,
          note: `Pengiriman dibuat (${senderBranch} -> ${receiverBranch})`,
          changes: cleanItems.map((ci) => ({
            field: ci.itemName,
            label: ci.itemName,
            before: '0',
            after: `Dikirim ${ci.sentQty} ${ci.unit}`,
          })),
        },
      ],
    };

    // Atomic transaction: deduct sender stock + record transfer + append audit log
    const { transfer: savedTransfer, senderRecord, isDuplicate } = await db.executeTransferCreateAtomic({
      transfer,
      cleanItems,
      operatorName: req.authUser!.name,
      getCarryover: (b, d) => getCarryoverForDate(b, d),
    });

    if (senderRecord && senderRecord.status !== 'draft') {
      const cascaded = await cascadeSubsequentRecords(senderRecord.branch, senderRecord.date, senderRecord.stocks);
      for (const subRec of cascaded) {
        broadcastSyncEvent({
          event: 'record_updated',
          branch: subRec.branch,
          date: subRec.date,
          record: subRec,
          editedBy: req.authUser!.name,
          timestamp: subRec.updatedAt || now,
        });
      }
    }

    if (!isDuplicate) {
      broadcastSyncEvent({
        event: 'transfer_created',
        branch: savedTransfer.senderBranch,
        receiverBranch: savedTransfer.receiverBranch,
        date: savedTransfer.date,
        transfer: savedTransfer,
        editedBy: req.authUser!.name,
        timestamp: now,
      });
      if (senderRecord) {
        broadcastSyncEvent({
          event: 'record_updated',
          branch: senderRecord.branch,
          date: senderRecord.date,
          record: senderRecord,
          editedBy: req.authUser!.name,
          timestamp: senderRecord.updatedAt || now,
        });
      }
    }

    res.status(isDuplicate ? 200 : 201).json({
      success: true,
      message: isDuplicate
        ? `Catatan pengiriman ${savedTransfer.transferNumber} sudah pernah dibuat.`
        : `Catatan pengiriman ${savedTransfer.transferNumber} berhasil dibuat & stok keluar Cabang ${savedTransfer.senderBranch} telah diperbarui.`,
      transfer: savedTransfer,
    });
  } catch (err: any) {
    const status = err.statusCode || 500;
    res.status(status).json({ error: 'Gagal membuat pengiriman: ' + (err.message || 'Server error') });
  }
});

app.post('/api/transfers/:id/confirm', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const { id } = req.params;
    const { receiverName, confirmationNote = '', items } = req.body || {};

    const existingTransfer = await db.getTransferById(id);
    if (!existingTransfer) {
      return res.status(404).json({ error: 'Catatan pengiriman tidak ditemukan' });
    }

    if (!canAccessBranch(req.authUser!, existingTransfer.receiverBranch)) {
      return res.status(403).json({
        error: `Hanya Cabang penerima (${existingTransfer.receiverBranch}) atau Owner yang dapat mengonfirmasi penerimaan barang ini.`,
      });
    }

    if (!receiverName || !String(receiverName).trim()) {
      return res.status(400).json({ error: 'Nama penerima barang wajib diisi.' });
    }

    // Atomic transaction: receiver stock increment + status update + audit logs
    const { transfer: updatedTransfer, receiverRecord, isAlreadyConfirmed } = await db.executeTransferConfirmAtomic({
      transferId: id,
      receiverName: String(receiverName).trim(),
      confirmedBy: req.authUser!.name,
      confirmationNote: String(confirmationNote || '').trim(),
      submittedItems: items,
      getCarryover: (b, d) => getCarryoverForDate(b, d),
    });

    const now = new Date().toISOString();
    if (receiverRecord && receiverRecord.status !== 'draft') {
      const cascaded = await cascadeSubsequentRecords(receiverRecord.branch, receiverRecord.date, receiverRecord.stocks);
      for (const subRec of cascaded) {
        broadcastSyncEvent({
          event: 'record_updated',
          branch: subRec.branch,
          date: subRec.date,
          record: subRec,
          editedBy: req.authUser!.name,
          timestamp: subRec.updatedAt || now,
        });
      }
    }

    if (!isAlreadyConfirmed) {
      broadcastSyncEvent({
        event: 'transfer_confirmed',
        branch: updatedTransfer.senderBranch,
        receiverBranch: updatedTransfer.receiverBranch,
        date: receiverRecord?.date || updatedTransfer.date,
        transfer: updatedTransfer,
        editedBy: req.authUser!.name,
        timestamp: now,
      });
      if (receiverRecord) {
        broadcastSyncEvent({
          event: 'record_updated',
          branch: receiverRecord.branch,
          date: receiverRecord.date,
          record: receiverRecord,
          editedBy: req.authUser!.name,
          timestamp: receiverRecord.updatedAt || now,
        });
      }
    }

    const hasDiscrepancy = updatedTransfer.status === 'Ada Selisih';
    res.json({
      success: true,
      message: isAlreadyConfirmed
        ? `Pengiriman ${updatedTransfer.transferNumber} sudah dikonfirmasi sebelumnya.`
        : hasDiscrepancy
        ? `Penerimaan ${updatedTransfer.transferNumber} dicatat dengan status ADA SELISIH. Stok masuk aktual Cabang ${updatedTransfer.receiverBranch} telah diperbarui.`
        : `Pengiriman ${updatedTransfer.transferNumber} resmi DITERIMA & stok masuk Cabang ${updatedTransfer.receiverBranch} otomatis bertambah.`,
      transfer: updatedTransfer,
    });
  } catch (err: any) {
    const status = err.statusCode || 500;
    res.status(status).json({ error: 'Gagal konfirmasi penerimaan: ' + (err.message || 'Server error') });
  }
});

app.post('/api/transfers/:id/cancel', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const { id } = req.params;
    const { reason = 'Dibatalkan oleh pengguna' } = req.body || {};

    const existingTransfer = await db.getTransferById(id);
    if (!existingTransfer) {
      return res.status(404).json({ error: 'Catatan pengiriman tidak ditemukan' });
    }

    if (req.authUser!.role !== 'admin' && req.authUser!.branch !== existingTransfer.senderBranch) {
      return res.status(403).json({ error: 'Hanya cabang pengirim atau Owner yang dapat membatalkan.' });
    }
    if (
      existingTransfer.status !== 'Menunggu Diterima' &&
      existingTransfer.status !== 'Dibatalkan' &&
      req.authUser!.role !== 'admin'
    ) {
      return res.status(403).json({
        error: 'Pengiriman yang sudah dikonfirmasi hanya dapat dibatalkan/dikoreksi oleh Owner.',
      });
    }

    // Atomic transaction: reverse stock on sender and/or receiver + mark cancelled + append audit logs
    const { transfer: updated, senderRecord, receiverRecord, isAlreadyCancelled } = await db.executeTransferCancelAtomic({
      transferId: id,
      reason: String(reason),
      cancelledBy: req.authUser!.name,
      isAdmin: req.authUser!.role === 'admin',
      userBranch: req.authUser!.branch,
    });

    const now = new Date().toISOString();
    if (senderRecord && senderRecord.status !== 'draft') {
      const cascadedSender = await cascadeSubsequentRecords(senderRecord.branch, senderRecord.date, senderRecord.stocks);
      for (const subRec of cascadedSender) {
        broadcastSyncEvent({
          event: 'record_updated',
          branch: subRec.branch,
          date: subRec.date,
          record: subRec,
          editedBy: req.authUser!.name,
          timestamp: subRec.updatedAt || now,
        });
      }
    }
    if (receiverRecord && receiverRecord.status !== 'draft') {
      const cascadedReceiver = await cascadeSubsequentRecords(receiverRecord.branch, receiverRecord.date, receiverRecord.stocks);
      for (const subRec of cascadedReceiver) {
        broadcastSyncEvent({
          event: 'record_updated',
          branch: subRec.branch,
          date: subRec.date,
          record: subRec,
          editedBy: req.authUser!.name,
          timestamp: subRec.updatedAt || now,
        });
      }
    }

    if (!isAlreadyCancelled) {
      broadcastSyncEvent({
        event: 'transfer_cancelled',
        branch: updated.senderBranch,
        receiverBranch: updated.receiverBranch,
        date: updated.date,
        transfer: updated,
        editedBy: req.authUser!.name,
        timestamp: now,
      });
      if (senderRecord) {
        broadcastSyncEvent({
          event: 'record_updated',
          branch: senderRecord.branch,
          date: senderRecord.date,
          record: senderRecord,
          editedBy: req.authUser!.name,
          timestamp: senderRecord.updatedAt || now,
        });
      }
      if (receiverRecord) {
        broadcastSyncEvent({
          event: 'record_updated',
          branch: receiverRecord.branch,
          date: receiverRecord.date,
          record: receiverRecord,
          editedBy: req.authUser!.name,
          timestamp: receiverRecord.updatedAt || now,
        });
      }
    }

    res.json({
      success: true,
      message: isAlreadyCancelled
        ? `Pengiriman ${updated.transferNumber} sudah dibatalkan sebelumnya.`
        : `Pengiriman ${updated.transferNumber} dibatalkan dan mutasi stok telah dikembalikan otomatis.`,
      transfer: updated,
    });
  } catch (err: any) {
    const status = err.statusCode || 500;
    res.status(status).json({ error: 'Gagal membatalkan pengiriman: ' + (err.message || 'Server error') });
  }
});

// ----------------------------------------------------
// 9. DASHBOARD & OWNER MULTI-BRANCH ANALYTICS
// ----------------------------------------------------
app.get('/api/dashboard', requireAuth, wrapAsync(async (req: AuthedRequest, res) => {
  const { branch, month } = req.query as { branch?: string; month?: string };
  if (
    req.authUser!.role !== 'admin' &&
    branch &&
    branch !== 'All' &&
    !canAccessBranch(req.authUser!, branch)
  ) {
    return res.status(403).json({
      error: `Akses ditolak: Akun ${req.authUser!.branch} tidak dapat melihat dashboard Cabang ${branch}.`,
    });
  }
  await runAutoClosingCatchupIfNeeded('catchup').catch(() => null);
  const currentMonth = getCurrentMonthStr();
  const targetMonth = month || currentMonth;
  const effectiveBranch = req.authUser!.role === 'admin' ? branch : req.authUser!.branch;

  const branchFilter = effectiveBranch && effectiveBranch !== 'All' ? effectiveBranch : undefined;
  const filtered = await db.getRecords({ branch: branchFilter, month: targetMonth });
  let recent7: RekapRecord[];
  if (targetMonth === currentMonth && filtered.length >= 7) {
    recent7 = [...filtered].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 7);
  } else {
    recent7 = await db.getRecords({ branch: branchFilter, limit: 7 });
  }
  const finalRecords = filtered.filter((r) => r.status !== 'draft');
  const draftRecords = filtered.filter((r) => r.status === 'draft');

  let totalOmsetKotor = 0;
  let totalOmsetBersih = 0;
  let totalPengeluaran = 0;
  let totalQris = 0;

  for (const r of finalRecords) {
    totalOmsetKotor += calculateOmsetKotor(r.totalPengeluaran || 0, r.qris || 0, r.omsetAkhir || 0);
    totalOmsetBersih += r.omsetAkhir || 0;
    totalPengeluaran += r.totalPengeluaran || 0;
    totalQris += r.qris || 0;
  }

  let draftOmsetKotor = 0;
  let draftOmsetBersih = 0;
  let draftPengeluaran = 0;
  let draftQris = 0;

  for (const r of draftRecords) {
    draftOmsetKotor += calculateOmsetKotor(r.totalPengeluaran || 0, r.qris || 0, r.omsetAkhir || 0);
    draftOmsetBersih += r.omsetAkhir || 0;
    draftPengeluaran += r.totalPengeluaran || 0;
    draftQris += r.qris || 0;
  }

  res.json({
    branch: effectiveBranch || 'All',
    monthStr: targetMonth,
    totalOmsetKotor,
    totalOmsetBersih,
    totalPengeluaran,
    totalQris,
    rekapCount: finalRecords.length,
    draftOmsetKotor,
    draftOmsetBersih,
    draftPengeluaran,
    draftQris,
    draftCount: draftRecords.length,
    recentRekapan: recent7,
  });
}));

function aggregateBranchMetrics(branch: Branch, records: RekapRecord[]): BranchRangeMetrics {
  const branchRecs = records
    .filter((r) => r.branch === branch)
    .sort((a, b) => b.date.localeCompare(a.date));
  const finalRecs = branchRecs.filter((r) => r.status !== 'draft');
  const draftRecs = branchRecs.filter((r) => r.status === 'draft');

  let omsetKotor = 0;
  let pengeluaran = 0;
  let qris = 0;
  let omsetBersih = 0;
  let totalGulaHabis = 0;
  let totalCupTerjual = 0;
  let totalInQty = 0;
  let totalOutQty = 0;

  for (const r of finalRecs) {
    omsetKotor += calculateOmsetKotor(r.totalPengeluaran || 0, r.qris || 0, r.omsetAkhir || 0);
    pengeluaran += r.totalPengeluaran || 0;
    qris += r.qris || 0;
    omsetBersih += r.omsetAkhir || 0;
    totalGulaHabis += r.gulaDetail?.habisGula || 0;
    for (const s of r.stocks || []) {
      totalInQty += s.inQty || 0;
      totalOutQty += s.outQty || 0;
      if (s.name === 'CUP') {
        totalCupTerjual += s.outQty || 0;
      }
    }
  }

  let draftOmsetKotor = 0;
  let draftOmsetBersih = 0;
  for (const r of draftRecs) {
    draftOmsetKotor += calculateOmsetKotor(r.totalPengeluaran || 0, r.qris || 0, r.omsetAkhir || 0);
    draftOmsetBersih += r.omsetAkhir || 0;
  }

  const latest = finalRecs[0] || branchRecs[0];
  const lowStockItems: Array<{ name: string; st: number; unit: string }> = [];
  if (latest && Array.isArray(latest.stocks)) {
    for (const s of latest.stocks) {
      const threshold = s.name === 'CUP' ? 200 : 5;
      if (s.st <= threshold) {
        lowStockItems.push({ name: s.name, st: s.st, unit: s.unit });
      }
    }
  }

  return {
    branch,
    rekapCount: finalRecs.length,
    omsetKotor,
    pengeluaran,
    qris,
    omsetBersih,
    totalGulaHabis: Math.round(totalGulaHabis * 100) / 100,
    totalCupTerjual,
    totalInQty: Math.round(totalInQty * 100) / 100,
    totalOutQty: Math.round(totalOutQty * 100) / 100,
    draftCount: draftRecs.length,
    draftOmsetKotor,
    draftOmsetBersih,
    lowStockItems: lowStockItems.slice(0, 6),
  };
}

app.get('/api/dashboard/owner-summary', requireAuth, requireAdmin, wrapAsync(async (req, res) => {
  await runAutoClosingCatchupIfNeeded('catchup').catch(() => null);
  const { period = 'month', month, startDate: qStart, endDate: qEnd } = req.query as {
    period?: string;
    month?: string;
    startDate?: string;
    endDate?: string;
  };

  const today = getTodayDateStr();
  let startDate = today;
  let endDate = today;

  if (period === 'today') {
    startDate = today;
    endDate = today;
  } else if (period === 'yesterday') {
    const y = getYesterdayDateStr();
    startDate = y;
    endDate = y;
  } else if (period === '7days') {
    startDate = getJakartaDateOffsetStr(-6);
    endDate = today;
  } else if (period === '30days') {
    startDate = getJakartaDateOffsetStr(-29);
    endDate = today;
  } else if (period === 'custom' && qStart && qEnd) {
    startDate = qStart <= qEnd ? qStart : qEnd;
    endDate = qEnd >= qStart ? qEnd : qStart;
  } else {
    const targetMonth = month || getCurrentMonthStr();
    const [y, m] = targetMonth.split('-').map(Number);
    const lastDay = String(new Date(y, m, 0).getDate()).padStart(2, '0');
    startDate = `${targetMonth}-01`;
    endDate = `${targetMonth}-${lastDay}`;
  }

  let inRange: RekapRecord[];
  let pendingTransfers: BranchTransfer[];
  let recentTransfers: BranchTransfer[];
  let auditLogs: AuditLogEntry[];
  if (isCloudflareWorkersRuntime()) {
    // Sequential queries avoid pipelining on the single per-request Hyperdrive pg.Client
    inRange = await db.getRecords({ startDate, endDate });
    pendingTransfers = await db.getTransfers({ status: 'Menunggu Diterima' });
    recentTransfers = await db.getTransfers({ limit: 8 });
    auditLogs = await db.getAuditLogs({ limit: 20 });
  } else {
    [inRange, pendingTransfers, recentTransfers, auditLogs] = await Promise.all([
      db.getRecords({ startDate, endDate }),
      db.getTransfers({ status: 'Menunggu Diterima' }),
      db.getTransfers({ limit: 8 }),
      db.getAuditLogs({ limit: 20 }),
    ]);
  }
  const sompok = aggregateBranchMetrics('Sompok', inRange);
  const suyudono = aggregateBranchMetrics('Suyudono', inRange);

  res.json({
    period,
    startDate,
    endDate,
    sompok,
    suyudono,
    combined: {
      omsetKotor: sompok.omsetKotor + suyudono.omsetKotor,
      pengeluaran: sompok.pengeluaran + suyudono.pengeluaran,
      qris: sompok.qris + suyudono.qris,
      omsetBersih: sompok.omsetBersih + suyudono.omsetBersih,
      totalGulaHabis: Math.round((sompok.totalGulaHabis + suyudono.totalGulaHabis) * 100) / 100,
      totalCupTerjual: sompok.totalCupTerjual + suyudono.totalCupTerjual,
      rekapCount: sompok.rekapCount + suyudono.rekapCount,
      draftCount: (sompok.draftCount || 0) + (suyudono.draftCount || 0),
      draftOmsetKotor: (sompok.draftOmsetKotor || 0) + (suyudono.draftOmsetKotor || 0),
      draftOmsetBersih: (sompok.draftOmsetBersih || 0) + (suyudono.draftOmsetBersih || 0),
    },
    pendingTransfers,
    recentTransfers,
    recentAuditLogs: auditLogs.slice(0, 15),
  });
}));

// 10. Monthly Report endpoint (Final totals exclude DRAFT; drafts shown separately as temporary)
app.get('/api/reports/monthly', requireAuth, wrapAsync(async (req: AuthedRequest, res) => {
  const { branch, month } = req.query as { branch?: string; month?: string };
  if (
    req.authUser!.role !== 'admin' &&
    branch &&
    branch !== 'All' &&
    !canAccessBranch(req.authUser!, branch)
  ) {
    return res.status(403).json({
      error: `Akses ditolak: Akun ${req.authUser!.branch} tidak dapat mengakses laporan Cabang ${branch}.`,
    });
  }
  await runAutoClosingCatchupIfNeeded('catchup').catch(() => null);
  const targetMonth = month || getCurrentMonthStr();
  const effectiveBranch = req.authUser!.role === 'admin' ? branch : req.authUser!.branch;

  const [yearStr, monthNumStr] = targetMonth.split('-');
  const year = parseInt(yearStr, 10);
  const monthNum = parseInt(monthNumStr, 10);
  const daysInMonth = new Date(year, monthNum, 0).getDate();

  const records = await db.getRecords({
    branch: effectiveBranch && effectiveBranch !== 'All' ? effectiveBranch : undefined,
    month: targetMonth,
  });

  let totalOmsetKotor = 0;
  let totalOmsetBersih = 0;
  let totalPengeluaran = 0;
  let totalQris = 0;
  let totalGulaHabis = 0;
  let finalDaysCount = 0;

  let draftCount = 0;
  let draftOmsetKotor = 0;
  let draftOmsetBersih = 0;
  let draftPengeluaran = 0;
  let draftQris = 0;
  let draftGulaHabis = 0;

  const recordsByDate = new Map<string, RekapRecord[]>();
  for (const r of records) {
    const arr = recordsByDate.get(r.date) || [];
    arr.push(r);
    recordsByDate.set(r.date, arr);

    const kotor = calculateOmsetKotor(r.totalPengeluaran || 0, r.qris || 0, r.omsetAkhir || 0);
    const bersih = r.omsetAkhir || 0;
    const exp = r.totalPengeluaran || 0;
    const qrisVal = r.qris || 0;
    const gulaVal = r.gulaDetail?.habisGula || 0;

    if (r.status === 'draft') {
      draftCount++;
      draftOmsetKotor += kotor;
      draftOmsetBersih += bersih;
      draftPengeluaran += exp;
      draftQris += qrisVal;
      draftGulaHabis += gulaVal;
    } else {
      finalDaysCount++;
      totalOmsetKotor += kotor;
      totalOmsetBersih += bersih;
      totalPengeluaran += exp;
      totalQris += qrisVal;
      totalGulaHabis += gulaVal;
    }
  }

  const dailyData = [];
  const dayNames = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];

  for (let d = 1; d <= daysInMonth; d++) {
    const dayStr = String(d).padStart(2, '0');
    const fullDate = `${targetMonth}-${dayStr}`;
    const dt = new Date(Date.UTC(year, monthNum - 1, d, 12, 0, 0));
    const dayName = dayNames[dt.getUTCDay()];
    const dayRecs = recordsByDate.get(fullDate) || [];
    const primaryRec = dayRecs[0];

    dailyData.push({
      date: fullDate,
      dayName: `${dayName}, ${d}`,
      omsetKotor: dayRecs.reduce(
        (s, r) => s + calculateOmsetKotor(r.totalPengeluaran || 0, r.qris || 0, r.omsetAkhir || 0),
        0
      ),
      pengeluaran: dayRecs.reduce((s, r) => s + (r.totalPengeluaran || 0), 0),
      qris: dayRecs.reduce((s, r) => s + (r.qris || 0), 0),
      omsetBersih: dayRecs.reduce((s, r) => s + (r.omsetAkhir || 0), 0),
      habisGula: Math.round(dayRecs.reduce((s, r) => s + (r.gulaDetail?.habisGula || 0), 0) * 100) / 100,
      gulaAmbil: Math.round(dayRecs.reduce((s, r) => s + (r.gulaDetail?.gulaAmbil || 0), 0) * 100) / 100,
      sisaGula: Math.round(dayRecs.reduce((s, r) => s + (r.gulaDetail?.sisaGula || 0), 0) * 100) / 100,
      gulaCair: Math.round(dayRecs.reduce((s, r) => s + (r.gulaDetail?.gulaCair || 0), 0) * 100) / 100,
      hasRekap: dayRecs.length > 0,
      hasDraft: dayRecs.some((r) => r.status === 'draft'),
      hasFinal: dayRecs.some((r) => r.status !== 'draft'),
      rekapId: primaryRec?.id,
      branch: primaryRec?.branch,
      status: primaryRec?.status,
      closedBySystem: primaryRec?.closedBySystem,
    });
  }

  res.json({
    branch: effectiveBranch || 'All',
    month: targetMonth,
    totalOmsetKotor,
    totalOmsetBersih,
    totalPengeluaran,
    totalQris,
    totalGulaHabis: Math.round(totalGulaHabis * 100) / 100,
    daysCount: finalDaysCount,
    draftTotals: {
      count: draftCount,
      totalOmsetKotor: draftOmsetKotor,
      totalOmsetBersih: draftOmsetBersih,
      totalPengeluaran: draftPengeluaran,
      totalQris: draftQris,
      totalGulaHabis: Math.round(draftGulaHabis * 100) / 100,
    },
    dailyData,
  });
}));

// 11. Database Backup & Recovery (Owner Only)
app.get('/api/backups', requireAuth, requireAdmin, backupRateLimiter, wrapAsync(async (_req, res) => {
  const backups = await db.listBackups();
  const storage = db.getStorageInfo();
  res.json({
    backups,
    storage: {
      mode: storage.mode,
      persistentCloud: storage.persistentCloud,
      ephemeralWarning: storage.ephemeralWarning,
    },
  });
}));

app.post('/api/backups', requireAuth, requireAdmin, backupRateLimiter, async (req: AuthedRequest, res) => {
  try {
    const { note } = req.body || {};
    const created = await db.createBackup(
      req.authUser!.name,
      String(note || 'Backup manual Owner').trim()
    );
    res.status(201).json({ success: true, backup: created });
  } catch (err: any) {
    sendApiError(res, err, 'Gagal membuat backup');
  }
});

app.get('/api/backups/export', requireAuth, requireAdmin, backupRateLimiter, async (_req, res) => {
  try {
    const snapshot = await db.exportSnapshot();
    // Strip password hashes from downloadable export for security
    const safeExport = {
      exportedAt: new Date().toISOString(),
      appVersion: APP_VERSION,
      records: snapshot.records,
      transfers: snapshot.transfers,
      auditLogs: snapshot.auditLogs,
      users: snapshot.users.map(sanitizeUser),
    };
    res.setHeader('Content-Type', 'application/json');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="TehKota_Backup_${getTodayDateStr()}.json"`
    );
    res.send(JSON.stringify(safeExport));
  } catch (err: any) {
    sendApiError(res, err, 'Gagal mengekspor backup');
  }
});

app.post('/api/backups/:id/restore', requireAuth, requireAdmin, backupRateLimiter, async (req: AuthedRequest, res) => {
  try {
    const { id } = req.params;
    const targetBackup = await db.getBackupById(id);
    if (!targetBackup) {
      return res.status(404).json({ error: 'Snapshot backup tidak ditemukan' });
    }

    await db.createBackup(req.authUser!.name, `Pre-restore safety snapshot before restoring ${id}`);
    const result = await db.restoreBackup(id, req.authUser!.name, targetBackup.snapshot);
    if (!result) {
      return res.status(500).json({ error: 'Gagal memulihkan snapshot backup' });
    }
    clearAuthUserCache();
    broadcastSyncEvent({
      event: 'batch_sync',
      editedBy: req.authUser!.name,
      timestamp: new Date().toISOString(),
    });
    res.json({
      success: true,
      message: `Berhasil memulihkan ${result.restoredRecords} rekapan dan ${result.restoredTransfers} pengiriman.`,
      ...result,
    });
  } catch (err: any) {
    sendApiError(res, err, 'Gagal memulihkan snapshot backup');
  }
});

// 12. Batch Offline Sync (Protected by Auth + RBAC + Recalculation + Batch Queries)
app.post('/api/sync', requireAuth, wrapAsync(async (req: AuthedRequest, res) => {
  const { queue, clientId: bodyClientId, deviceId: bodyDeviceId } = req.body || {};
  if (!Array.isArray(queue) || queue.length === 0) {
    return res.json({ synced: 0, records: [] });
  }

  const requestClientId = normalizeClientMetaToken(bodyClientId ?? req.headers['x-client-id']);
  const requestDeviceId = normalizeClientMetaToken(bodyDeviceId ?? req.headers['x-device-id']);

  let count = 0;
  let skippedDeleted = 0;
  let skippedFinalized = 0;
  let skippedConflict = 0;
  let skippedSuperseded = 0;
  const syncedRecords: RekapRecord[] = [];
  const conflicts: Array<{ branch: string; date: string; conflictType: 'already_finalized' | 'concurrent_edit' }> = [];
  const editorName = req.authUser!.name || req.authUser!.username;
  const recentAuditLogs = await db.getAuditLogs({ limit: 100 });
  const finalizedEarliestByBranch = new Map<Branch, RekapRecord>();

  // 1. Pre-fetch all target records in a single query to eliminate N+1 round trips
  const targetPairs: Array<{ branch: Branch; date: string }> = [];
  for (const item of queue) {
    if (item.action === 'save_record' && item.record && item.record.branch && item.record.date) {
      if (canAccessBranch(req.authUser!, item.record.branch)) {
        if (!targetPairs.some((p) => p.branch === item.record.branch && p.date === item.record.date)) {
          targetPairs.push({ branch: item.record.branch, date: item.record.date });
        }
      }
    }
  }

  const existingFetched = targetPairs.length > 0 ? await db.getRecordsByBranchDates(targetPairs) : [];
  const existingMap = new Map<string, RekapRecord>();
  const serverBaselineMap = new Map<string, RekapRecord>();
  for (const r of existingFetched) {
    const k = `${r.branch}:::${r.date}`;
    existingMap.set(k, r);
    serverBaselineMap.set(k, r);
  }

  // Memoize carryovers for repeated requests of same branch & date
  const carryoverCache = new Map<string, any>();
  const getCachedCarryover = async (branch: Branch, date: string) => {
    const key = `${branch}:::${date}`;
    if (!carryoverCache.has(key)) {
      carryoverCache.set(key, await getCarryoverForDate(branch, date));
    }
    return carryoverCache.get(key);
  };

  const recordsToUpsertMap = new Map<string, RekapRecord>();
  const auditLogsToInsert: AuditLogEntry[] = [];

  for (const item of queue) {
    if (item.action === 'save_record' && item.record) {
      const rec = item.record as RekapRecord & {
        expectedUpdatedAt?: string;
        clientId?: string;
        deviceId?: string;
        clientMutationId?: string;
      };
      if (!rec.branch || !rec.date || !isValidDateStr(rec.date) || !canAccessBranch(req.authUser!, rec.branch)) {
        continue;
      }

      const itemClientId = normalizeClientMetaToken(item.clientId ?? rec.clientId ?? requestClientId);
      const itemDeviceId = normalizeClientMetaToken(item.deviceId ?? rec.deviceId ?? requestDeviceId);
      const itemMutationId = normalizeClientMetaToken(item.clientMutationId ?? rec.clientMutationId);

      // Guard: Never allow stale offline sync items to resurrect records deleted/reset more recently
      const queuedTime = new Date(item.queuedAt || 0).getTime();
      const deletedMoreRecently = recentAuditLogs.some((log) => {
        const logTime = new Date(log.timestamp || 0).getTime();
        if (logTime <= queuedTime) return false;
        const isDeleteOrReset = log.changes?.some((c) => c.field === 'delete' || c.field === 'reset');
        if (!isDeleteOrReset) return false;
        if (log.changes?.some((c) => c.field === 'reset')) {
          return log.branch === 'All' || log.branch === rec.branch;
        }
        return log.recordId === rec.id || (log.branch === rec.branch && log.date === rec.date);
      });
      if (deletedMoreRecently) {
        skippedDeleted++;
        continue;
      }

      const now = new Date().toISOString();
      const mapKey = `${rec.branch}:::${rec.date}`;
      const existing = existingMap.get(mapKey);
      const baseline = serverBaselineMap.get(mapKey);

      // Idempotency guard: if this exact mutation was already committed online before timeout/reconnect
      if (
        itemMutationId &&
        existing &&
        existing.lastMutationId === itemMutationId &&
        (!existing.lastEditedByUserId || existing.lastEditedByUserId === req.authUser!.id)
      ) {
        skippedSuperseded++;
        syncedRecords.push(existing);
        continue;
      }

      // Guard: Never allow offline queued draft to downgrade an already-FINAL / auto-closed record.
      // Kasir may sync FINAL revisions for their own branch (branch access already checked above).
      if (
        existing &&
        existing.status !== 'draft' &&
        rec.status === 'draft'
      ) {
        skippedFinalized++;
        conflicts.push({ branch: rec.branch, date: rec.date, conflictType: 'already_finalized' });
        syncedRecords.push(existing);
        continue;
      }

      // Guard: Never allow stale offline queue item to silently overwrite a newer edit on server
      if (baseline && baseline.updatedAt) {
        const baselineUpdatedMs = new Date(baseline.updatedAt).getTime();
        const staleExpected = Boolean(rec.expectedUpdatedAt && baseline.updatedAt !== rec.expectedUpdatedAt);
        const serverNewerThanQueue =
          Number.isFinite(queuedTime) && queuedTime > 0 && Number.isFinite(baselineUpdatedMs) && baselineUpdatedMs > queuedTime;
        const sameDeviceAndUser = Boolean(
          itemDeviceId &&
            baseline.lastDeviceId &&
            itemDeviceId === baseline.lastDeviceId &&
            baseline.lastEditedByUserId === req.authUser!.id
        );
        if (staleExpected || serverNewerThanQueue) {
          if (sameDeviceAndUser && serverNewerThanQueue) {
            // Same device & user already saved a newer version online — safely drop superseded offline item without alarming as external conflict
            skippedSuperseded++;
            syncedRecords.push(baseline);
            continue;
          }
          if (!sameDeviceAndUser) {
            skippedConflict++;
            conflicts.push({ branch: rec.branch, date: rec.date, conflictType: 'concurrent_edit' });
            syncedRecords.push(baseline);
            continue;
          }
          // sameDeviceAndUser && !serverNewerThanQueue: this offline edit is strictly newer than server's prior save from the same device
        }
      }

      const priorCarryover = await getCachedCarryover(rec.branch, rec.date);
      const hasIncomingSyncStocks = Array.isArray(rec.stocks) && rec.stocks.length > 0;
      const normalizedStocks = hasIncomingSyncStocks
        ? rec.stocks.map((s: any) => {
            const hasProductDetail =
              isProductSoCalculatorItem(s.name) && s.soDetail && typeof s.soDetail === 'object';
            const normalizedSoDetail = hasProductDetail
              ? {
                  eceran: Math.max(0, Number(s.soDetail.eceran) || 0),
                  pcs: Math.max(0, Number(s.soDetail.pcs) || 0),
                  calculatedSo: calculateProductEceranPcsSO(s.soDetail.eceran, s.soDetail.pcs),
                }
              : undefined;
            const anchoredSa =
              priorCarryover.hasPrevious && priorCarryover.stocks[s.name] !== undefined
                ? priorCarryover.stocks[s.name]
                : Number(s.sa) || 0;
            const inQty = Math.max(0, Number(s.inQty) || 0);
            const outQty = Math.max(0, Number(s.outQty) || 0);
            return {
              ...s,
              sa: anchoredSa,
              inQty,
              outQty,
              st: calculateStokAkhir(anchoredSa, inQty, outQty),
              so: normalizedSoDetail ? normalizedSoDetail.calculatedSo : normalizeSoValue(s.so),
              ...(normalizedSoDetail ? { soDetail: normalizedSoDetail } : {}),
            };
          })
        : existing && Array.isArray(existing.stocks) && existing.stocks.length > 0
        ? existing.stocks
        : [];
      const sanitizedSyncExpenses = inspectExpenses(rec.expenses).sanitizedForSave;
      const totalPengeluaran = calculateTotalPengeluaran(sanitizedSyncExpenses);
      const qrisNum = Math.max(0, Number(rec.qris) || 0);
      const hasExplicitOmsetAkhir = rec.omsetAkhir !== undefined && rec.omsetAkhir !== null;
      const omsetAkhir = hasExplicitOmsetAkhir
        ? Number(rec.omsetAkhir) || 0
        : calculateOmsetAkhir(rec.totalOmset || 0, totalPengeluaran, qrisNum);
      const computedTotalOmset = calculateOmsetKotor(totalPengeluaran, qrisNum, omsetAkhir);
      const effectiveKemarin = priorCarryover.hasPreviousGula
        ? priorCarryover.gulaKemarin
        : Math.max(0, Number(rec.gulaDetail?.gulaKemarin) || 0);
      const normalizedGula = rec.gulaDetail
        ? {
            gulaAmbil: Math.max(0, Number(rec.gulaDetail.gulaAmbil) || 0),
            gulaKemarin: effectiveKemarin,
            sisaGula: Math.max(0, Number(rec.gulaDetail.sisaGula) || 0),
            gulaCair: Math.max(0, Number(rec.gulaDetail.gulaCair) || 0),
            habisGula: calculateHabisGula(
              rec.gulaDetail.gulaAmbil,
              effectiveKemarin,
              rec.gulaDetail.sisaGula,
              rec.gulaDetail.gulaCair
            ),
          }
        : undefined;

      const auditEntry: AuditLogEntry = {
        id: `audit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        recordId: existing?.id || rec.id || `rek_${rec.branch.toLowerCase()}_${rec.date.replace(/-/g, '')}`,
        entityType: 'rekap',
        branch: rec.branch,
        date: rec.date,
        editedBy: editorName,
        timestamp: now,
        note: `Sinkronisasi antrean offline Cabang ${rec.branch}`,
        changes: [
          {
            field: 'offline_sync',
            label: 'Sync Offline',
            before: existing ? 'Data sebelumnya' : '-',
            after: `Omset Rp ${computedTotalOmset.toLocaleString('id-ID')}`,
          },
        ],
      };

      const normalizeSyncNote = (incoming: unknown, existingVal?: string): string => {
        if (incoming === undefined) return existingVal || '';
        return typeof incoming === 'string' ? incoming : String(incoming ?? '');
      };
      const savedRec: RekapRecord = {
        ...rec,
        id: existing?.id || rec.id || `rek_${rec.branch.toLowerCase()}_${rec.date.replace(/-/g, '')}`,
        timeStr: rec.timeStr || getJakartaTimeStr(),
        createdAt: existing ? existing.createdAt : rec.createdAt || now,
        updatedAt: now,
        createdBy: existing ? existing.createdBy : rec.createdBy || editorName,
        lastEditedBy: existing ? editorName : undefined,
        lastEditedAt: existing ? now : undefined,
        lastEditedByUserId: req.authUser!.id,
        lastClientId: itemClientId,
        lastDeviceId: itemDeviceId,
        lastMutationId: itemMutationId,
        revisionCount: (existing?.revisionCount || 0) + (existing ? 1 : 0),
        stocks: normalizedStocks,
        expenses: sanitizedSyncExpenses,
        totalOmset: computedTotalOmset,
        totalPengeluaran,
        qris: qrisNum,
        omsetAkhir,
        gulaDetail: normalizedGula,
        catatanGrab: normalizeSyncNote(rec.catatanGrab, existing?.catatanGrab),
        catatanBarang: normalizeSyncNote(rec.catatanBarang, existing?.catatanBarang),
        notes: normalizeSyncNote(rec.notes, existing?.notes),
        auditLogs: [auditEntry, ...(existing?.auditLogs || [])].slice(0, 30),
      };

      // Update in-memory map for subsequent items in same queue
      existingMap.set(mapKey, savedRec);
      recordsToUpsertMap.set(mapKey, savedRec);
      auditLogsToInsert.push(auditEntry);

      if (savedRec.status !== 'draft') {
        const prevEarliest = finalizedEarliestByBranch.get(savedRec.branch);
        if (!prevEarliest || savedRec.date < prevEarliest.date) {
          finalizedEarliestByBranch.set(savedRec.branch, savedRec);
        }
      }
      syncedRecords.push(savedRec);
      count++;
    }
  }

  // 2. Batch commit all modified records and audit logs
  if (recordsToUpsertMap.size > 0) {
    await db.upsertRecordsBatch(Array.from(recordsToUpsertMap.values()));
  }
  if (auditLogsToInsert.length > 0) {
    await db.appendAuditLogsBatch(auditLogsToInsert);
  }

  for (const [branchKey, earliestRec] of finalizedEarliestByBranch.entries()) {
    await cascadeSubsequentRecords(branchKey, earliestRec.date, earliestRec.stocks);
  }

  if (count > 0) {
    await runAutoClosingCatchupIfNeeded('catchup').catch(() => null);
    broadcastSyncEvent({
      event: 'batch_sync',
      branch: req.authUser!.branch,
      editedBy: editorName,
      sourceClientId: requestClientId,
      sourceDeviceId: requestDeviceId,
      sourceUserId: req.authUser!.id,
      timestamp: new Date().toISOString(),
    });
  }

  res.json({
    synced: count,
    skippedDeleted,
    skippedFinalized,
    skippedConflict,
    skippedSuperseded,
    conflicts,
    records: syncedRecords,
    message: `${count} rekapan berhasil disinkronkan`,
  });
}));

// 13b. Auto-Closing Status & Cron Endpoints (22:00 WIB Asia/Jakarta)
function verifyCronSecret(req: Request): boolean {
  const configured = (process.env.CRON_SECRET || '').trim();
  if (!configured) return false;
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const headerToken = typeof req.headers['x-cron-secret'] === 'string' ? req.headers['x-cron-secret'].trim() : '';
  const supplied = bearerToken || headerToken;
  if (!supplied) return false;
  return constantTimeEqualUtf8(supplied, configured);
}

app.all('/api/cron/auto-closing', sensitiveAdminRateLimiter, async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'POST') {
      return res.status(405).json({ error: 'Method tidak diizinkan' });
    }
    const cronAuthorized = verifyCronSecret(req);
    if (!cronAuthorized) {
      const user = await resolveUserFromRequest(req);
      if (!user || user.role !== 'admin') {
        return res.status(401).json({
          error: process.env.CRON_SECRET
            ? 'Akses ditolak: CRON_SECRET atau sesi Owner tidak valid.'
            : 'CRON_SECRET belum dikonfigurasi pada server.',
        });
      }
    }

    const requestedBranch = (req.query.branch || req.body?.branch) as string | undefined;
    const targetBranch: Branch | undefined =
      requestedBranch === 'Sompok' || requestedBranch === 'Suyudono' ? requestedBranch : undefined;

    const result = await runAutoClosingJob({
      trigger: 'cron',
      targetBranch,
      waitForRecentEditMs: 2500,
    });

    for (const closedRec of result.closedRecords) {
      broadcastSyncEvent({
        event: 'record_updated',
        branch: closedRec.branch,
        date: closedRec.date,
        record: closedRec,
        editedBy: 'Sistem Auto-Closing',
        timestamp: closedRec.autoClosedAt || new Date().toISOString(),
      });
    }
    for (const subRec of result.cascadedRecords) {
      broadcastSyncEvent({
        event: 'record_updated',
        branch: subRec.branch,
        date: subRec.date,
        record: subRec,
        editedBy: 'Sistem Auto-Closing',
        timestamp: subRec.updatedAt || new Date().toISOString(),
      });
    }

    res.json({
      success: true,
      ...result,
    });
  } catch (err: any) {
    sendApiError(res, err, 'Gagal menjalankan auto-closing');
  }
});

app.get('/api/closing/status', requireAuth, async (req: AuthedRequest, res) => {
  try {
    await runAutoClosingCatchupIfNeeded('catchup').catch(() => null);
    const requestedBranch = req.query.branch as string | undefined;
    const effectiveBranch: Branch | 'All' =
      req.authUser!.role === 'admin'
        ? requestedBranch === 'Sompok' || requestedBranch === 'Suyudono'
          ? requestedBranch
          : 'All'
        : (req.authUser!.branch as Branch);
    const summary = await getClosingStatusSummary(effectiveBranch);
    res.json(summary);
  } catch (err: any) {
    sendApiError(res, err, 'Gagal memuat status closing');
  }
});

app.post('/api/closing/run', requireAuth, requireAdmin, sensitiveAdminRateLimiter, async (req: AuthedRequest, res) => {
  try {
    const { branch, date, forceIgnoreGula = false } = req.body || {};
    const targetBranch: Branch | undefined =
      branch === 'Sompok' || branch === 'Suyudono' ? branch : undefined;
    const result = await runAutoClosingJob({
      trigger: 'manual',
      actor: req.authUser!.name || req.authUser!.username,
      targetBranch,
      targetDate: typeof date === 'string' && date ? date : undefined,
      forceIgnoreGula: Boolean(forceIgnoreGula),
      waitForRecentEditMs: 0,
    });

    for (const closedRec of result.closedRecords) {
      broadcastSyncEvent({
        event: 'record_updated',
        branch: closedRec.branch,
        date: closedRec.date,
        record: closedRec,
        editedBy: req.authUser!.name,
        timestamp: closedRec.autoClosedAt || new Date().toISOString(),
      });
    }
    for (const subRec of result.cascadedRecords) {
      broadcastSyncEvent({
        event: 'record_updated',
        branch: subRec.branch,
        date: subRec.date,
        record: subRec,
        editedBy: req.authUser!.name,
        timestamp: subRec.updatedAt || new Date().toISOString(),
      });
    }

    res.json({
      success: true,
      ...result,
    });
  } catch (err: any) {
    sendApiError(res, err, 'Gagal memproses closing');
  }
});

// 14. Catch-all JSON 404 for unhandled API routes
app.all(['/api', '/api/*'], (req, res) => {
  res.status(404).json({
    error: `Rute '${req.method} ${req.originalUrl || req.url}' tidak ditemukan di server Rekapan Teh Kota`,
  });
});

// 15. Global Express error middleware (maps DatabaseUnavailableError -> HTTP 503 JSON)
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  sendApiError(res, err, 'Terjadi kesalahan pada server API');
});

export default app;
