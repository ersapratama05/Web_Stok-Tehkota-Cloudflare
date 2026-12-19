import { Readable } from 'node:stream';
import app from './app';
import { runAutoClosingCatchupIfNeeded } from './closing';
import { DatabaseUnavailableError, runInRequestScope } from './db';

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

interface ResolvedWorkerConnection {
  connectionString: string;
  isHyperdrive: boolean;
}

function resolveWorkerConnection(env: any): ResolvedWorkerConnection | null {
  const hyperdriveConn =
    typeof env?.HYPERDRIVE?.connectionString === 'string'
      ? env.HYPERDRIVE.connectionString.trim()
      : '';
  if (hyperdriveConn) {
    return { connectionString: hyperdriveConn, isHyperdrive: true };
  }

  const hyperdriveUrl =
    typeof env?.HYPERDRIVE_URL === 'string' ? env.HYPERDRIVE_URL.trim() : '';
  if (hyperdriveUrl) {
    return { connectionString: hyperdriveUrl, isHyperdrive: true };
  }

  const dbUrl =
    typeof env?.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : '';
  if (dbUrl) {
    return { connectionString: dbUrl, isHyperdrive: false };
  }

  return null;
}

function buildScopeOptions(conn: ResolvedWorkerConnection): string | { connectionString: string; ssl?: any } {
  if (!conn.isHyperdrive) {
    return conn.connectionString;
  }
  const hasExplicitTlsMode = /sslmode=(require|verify-ca|verify-full)/i.test(conn.connectionString);
  return hasExplicitTlsMode
    ? conn.connectionString
    : { connectionString: conn.connectionString, ssl: false };
}

function syncWorkerEnv(env: any): void {
  process.env.CLOUDFLARE_WORKERS = '1';

  const keys = [
    'NODE_ENV',
    'AUTH_SECRET',
    'JWT_SECRET',
    'CRON_SECRET',
    'ALLOWED_ORIGINS',
    'APP_URL',
    'CF_PAGES_URL',
    'OWNER_USERNAME',
    'OWNER_PASSWORD',
    'KASIR_SOMPOK_PASSWORD',
    'KASIR_SUYUDONO_PASSWORD',
    'PREVENT_DB_FALLBACK',
    'SKIP_DB_BOOTSTRAP',
  ] as const;

  for (const key of keys) {
    const val = env?.[key];
    if (typeof val === 'string' && val.length > 0 && !process.env[key]) {
      process.env[key] = val;
    }
  }
}

function encodeChunk(chunk: any, encoding?: BufferEncoding): Uint8Array {
  if (chunk === undefined || chunk === null) {
    return new Uint8Array(0);
  }
  if (typeof chunk === 'string') {
    return new TextEncoder().encode(chunk);
  }
  if (chunk instanceof Uint8Array) {
    // Always copy into an independent Uint8Array to avoid exposing Node Buffer slab memory
    return new Uint8Array(chunk);
  }
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk);
  }
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
  }
  return new TextEncoder().encode(encoding ? String(chunk) : String(chunk));
}

function jsonErrorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    },
  });
}

const MAX_JSON_BODY_BYTES = 15 * 1024 * 1024;
const utf8Decoder = new TextDecoder('utf-8');

function isJsonMediaType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

async function handleExpressRequest(request: Request, url: URL): Promise<Response> {
  const headersObj: Record<string, string> = {};
  const rawHeaders: string[] = [];
  request.headers.forEach((val, key) => {
    const lower = key.toLowerCase();
    headersObj[lower] = val;
    rawHeaders.push(key, val);
  });

  if (!headersObj.host && url.host) {
    headersObj.host = url.host;
  }

  let bodyBytes = new Uint8Array(0);
  let parsedBody: unknown = undefined;
  let bodyAlreadyParsed = false;

  const upperMethod = request.method.toUpperCase();
  const hasBodyMethod = upperMethod !== 'GET' && upperMethod !== 'HEAD' && upperMethod !== 'OPTIONS';

  if (hasBodyMethod) {
    const declaredLenRaw = headersObj['content-length'];
    if (declaredLenRaw) {
      const declaredLen = Number(declaredLenRaw);
      if (Number.isFinite(declaredLen) && declaredLen > MAX_JSON_BODY_BYTES) {
        return jsonErrorResponse(413, 'Ukuran payload melebihi batas maksimal 15MB.');
      }
    }

    const ab = await request.arrayBuffer();
    bodyBytes = new Uint8Array(ab);
    if (bodyBytes.byteLength > MAX_JSON_BODY_BYTES) {
      return jsonErrorResponse(413, 'Ukuran payload melebihi batas maksimal 15MB.');
    }

    if (!headersObj['content-length'] && !headersObj['transfer-encoding']) {
      headersObj['content-length'] = String(bodyBytes.byteLength);
    }

    if (isJsonMediaType(headersObj['content-type'])) {
      try {
        const rawText = utf8Decoder.decode(bodyBytes);
        const cleaned = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
        parsedBody = cleaned.trim() ? JSON.parse(cleaned) : {};
        bodyAlreadyParsed = true;
      } catch {
        return jsonErrorResponse(400, 'Format JSON pada permintaan tidak valid.');
      }
    }
  } else if (upperMethod === 'GET' || upperMethod === 'HEAD' || upperMethod === 'OPTIONS') {
    parsedBody = {};
    bodyAlreadyParsed = true;
  }

  const queryObj: Record<string, string> = {};
  url.searchParams.forEach((val, key) => {
    queryObj[key] = val;
  });

  const clientIp =
    headersObj['cf-connecting-ip'] ||
    headersObj['x-real-ip'] ||
    headersObj['x-forwarded-for']?.split(',')[0]?.trim() ||
    '127.0.0.1';

  const mockReq = new Readable({
    read() {},
  }) as any;

  if (!bodyAlreadyParsed && bodyBytes.byteLength > 0) {
    mockReq.push(Buffer.from(bodyBytes));
  }
  mockReq.push(null);

  // Bind Readable methods as own properties so expressInit's setPrototypeOf(req, app.request) never breaks stream calls
  const streamMethods = [
    'on',
    'once',
    'off',
    'addListener',
    'removeListener',
    'removeAllListeners',
    'emit',
    'pipe',
    'unpipe',
    'pause',
    'resume',
    'read',
    'destroy',
  ] as const;
  for (const methodName of streamMethods) {
    if (typeof (Readable.prototype as any)[methodName] === 'function') {
      mockReq[methodName] = (Readable.prototype as any)[methodName].bind(mockReq);
    }
  }

  mockReq.method = request.method;
  mockReq.url = url.pathname + url.search;
  mockReq.originalUrl = url.pathname + url.search;
  mockReq.headers = headersObj;
  mockReq.rawHeaders = rawHeaders;
  mockReq.query = queryObj;
  if (bodyAlreadyParsed) {
    mockReq.body = parsedBody;
    mockReq._body = true;
  }
  mockReq.httpVersion = '1.1';
  mockReq.httpVersionMajor = 1;
  mockReq.httpVersionMinor = 1;
  mockReq.complete = true;
  mockReq.socket = {
    remoteAddress: clientIp,
    encrypted: url.protocol === 'https:',
    destroyed: false,
    destroy() {
      this.destroyed = true;
    },
  };
  mockReq.connection = mockReq.socket;

  return new Promise<Response>((resolve) => {
    let resolved = false;
    const headerStore = new Map<string, string | string[]>();
    const responseChunks: Uint8Array[] = [];
    const resListeners = new Map<string, Array<(...args: any[]) => void>>();

    const finalize = (forcedStatus?: number) => {
      if (resolved) return;
      resolved = true;
      mockRes.headersSent = true;
      mockRes.writableEnded = true;

      const finalStatus = forcedStatus ?? mockRes.statusCode ?? 200;
      const outHeaders = new Headers();
      for (const [k, v] of headerStore.entries()) {
        if (Array.isArray(v)) {
          for (const item of v) {
            outHeaders.append(k, String(item));
          }
        } else {
          outHeaders.set(k, String(v));
        }
      }

      if (NULL_BODY_STATUSES.has(finalStatus) || request.method === 'HEAD') {
        resolve(new Response(null, { status: finalStatus, headers: outHeaders }));
        return;
      }

      const totalLen = responseChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      const combined = new Uint8Array(totalLen);
      let offset = 0;
      for (const chunk of responseChunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }

      resolve(new Response(combined, { status: finalStatus, headers: outHeaders }));
    };

    const emitResEvent = (event: string, ...args: any[]) => {
      const list = resListeners.get(event);
      if (!list) return false;
      for (const fn of [...list]) {
        try {
          fn(...args);
        } catch {
          // ignore listener errors
        }
      }
      return true;
    };

    const mockRes: any = {
      statusCode: 200,
      statusMessage: 'OK',
      headersSent: false,
      writableEnded: false,
      locals: Object.create(null),
      on(event: string, fn: (...args: any[]) => void) {
        const list = resListeners.get(event) || [];
        list.push(fn);
        resListeners.set(event, list);
        return this;
      },
      once(event: string, fn: (...args: any[]) => void) {
        const wrapper = (...args: any[]) => {
          this.removeListener(event, wrapper);
          fn(...args);
        };
        return this.on(event, wrapper);
      },
      removeListener(event: string, fn: (...args: any[]) => void) {
        const list = resListeners.get(event);
        if (list) {
          resListeners.set(
            event,
            list.filter((item) => item !== fn)
          );
        }
        return this;
      },
      emit: emitResEvent,
      setHeader(name: string, value: string | number | string[]) {
        const key = name.toLowerCase();
        headerStore.set(key, Array.isArray(value) ? value.map(String) : String(value));
      },
      appendHeader(name: string, value: string | string[]) {
        const key = name.toLowerCase();
        const existing = headerStore.get(key);
        const additions = Array.isArray(value) ? value.map(String) : [String(value)];
        if (!existing) {
          headerStore.set(key, additions.length === 1 ? additions[0] : additions);
        } else if (Array.isArray(existing)) {
          headerStore.set(key, [...existing, ...additions]);
        } else {
          headerStore.set(key, [existing, ...additions]);
        }
      },
      getHeader(name: string) {
        return headerStore.get(name.toLowerCase());
      },
      hasHeader(name: string) {
        return headerStore.has(name.toLowerCase());
      },
      removeHeader(name: string) {
        headerStore.delete(name.toLowerCase());
      },
      getHeaderNames() {
        return Array.from(headerStore.keys());
      },
      getHeaders() {
        return Object.fromEntries(headerStore.entries());
      },
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      sendStatus(code: number) {
        this.statusCode = code;
        if (!this.hasHeader('content-type')) {
          this.setHeader('content-type', 'text/plain; charset=utf-8');
        }
        return this.end(String(code));
      },
      json(data: any) {
        this.setHeader('content-type', 'application/json; charset=utf-8');
        const encoded = encodeChunk(JSON.stringify(data));
        responseChunks.length = 0;
        responseChunks.push(encoded);
        finalize();
        return this;
      },
      send(body?: any) {
        if (body === undefined || body === null) {
          finalize();
          return this;
        }
        let encoded: Uint8Array;
        if (typeof body === 'string') {
          if (!this.hasHeader('content-type')) {
            this.setHeader('content-type', 'text/html; charset=utf-8');
          }
          encoded = encodeChunk(body);
        } else if (body instanceof Uint8Array || ArrayBuffer.isView(body) || body instanceof ArrayBuffer) {
          encoded = encodeChunk(body);
        } else {
          if (!this.hasHeader('content-type')) {
            this.setHeader('content-type', 'application/json; charset=utf-8');
          }
          encoded = encodeChunk(JSON.stringify(body));
        }
        responseChunks.length = 0;
        responseChunks.push(encoded);
        finalize();
        return this;
      },
      write(chunk: any, encodingOrCb?: BufferEncoding | (() => void), cb?: () => void) {
        const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
        if (chunk !== undefined && chunk !== null) {
          responseChunks.push(encodeChunk(chunk, encoding));
        }
        const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
        if (callback) callback();
        return true;
      },
      end(chunkOrCb?: any, encodingOrCb?: BufferEncoding | (() => void), cb?: () => void) {
        if (typeof chunkOrCb === 'function') {
          finalize();
          chunkOrCb();
          return this;
        }
        const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
        if (chunkOrCb !== undefined && chunkOrCb !== null) {
          responseChunks.push(encodeChunk(chunkOrCb, encoding));
        }
        finalize();
        const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
        if (callback) callback();
        return this;
      },
      flushHeaders() {},
    };

    const done = (err?: any) => {
      if (resolved) return;
      if (err) {
        const status =
          typeof err.statusCode === 'number'
            ? err.statusCode
            : typeof err.status === 'number'
            ? err.status
            : err instanceof DatabaseUnavailableError || err?.name === 'DatabaseUnavailableError'
            ? 503
            : 500;
        const message =
          status === 413
            ? 'Ukuran payload melebihi batas maksimal 15MB.'
            : status === 400 && err.type === 'entity.parse.failed'
            ? 'Format JSON pada permintaan tidak valid.'
            : err.message || 'Terjadi kesalahan pada server API.';
        mockRes.status(status).json({ error: message });
        return;
      }
      mockRes.status(404).json({
        error: `Rute '${request.method} ${url.pathname}' tidak ditemukan di server Rekapan Teh Kota`,
      });
    };

    try {
      app(mockReq, mockRes, done);
    } catch (err: any) {
      done(err);
    }
  });
}

export default {
  async fetch(request: Request, env: any, _ctx: any): Promise<Response> {
    const url = new URL(request.url);
    syncWorkerEnv(env);

    if (url.pathname.startsWith('/api')) {
      const conn = resolveWorkerConnection(env);
      const needsDbScope =
        Boolean(conn) &&
        request.method !== 'OPTIONS' &&
        url.pathname !== '/api/version';

      if (needsDbScope && conn) {
        try {
          return await runInRequestScope(buildScopeOptions(conn), () =>
            handleExpressRequest(request, url)
          );
        } catch (err: any) {
          const message =
            err instanceof DatabaseUnavailableError || err?.statusCode === 503
              ? err.message
              : `Koneksi basis data PostgreSQL/Hyperdrive gagal (${err?.message || 'Server database tidak merespons'}). Permintaan ditolak secara aman untuk mencegah inkonsistensi data.`;
          return jsonErrorResponse(503, message);
        }
      }

      return handleExpressRequest(request, url);
    }

    if (env?.ASSETS && typeof env.ASSETS.fetch === 'function') {
      try {
        const assetRes = await env.ASSETS.fetch(request);
        if (assetRes.status !== 404) {
          return assetRes;
        }
      } catch {
        // Fallback check below
      }

      const accept = (request.headers.get('accept') || '').toLowerCase();
      const lastSegment = url.pathname.split('/').pop() || '';
      const looksLikeStaticFile =
        lastSegment.includes('.') && !lastSegment.toLowerCase().endsWith('.html');
      const isHtmlNavigation =
        request.method === 'GET' &&
        !looksLikeStaticFile &&
        (accept.includes('text/html') || !lastSegment.includes('.'));

      if (isHtmlNavigation) {
        const htmlUrl = new URL('/', request.url);
        return env.ASSETS.fetch(new Request(htmlUrl.toString(), request));
      }

      return new Response('Asset Not Found', { status: 404 });
    }

    return new Response('Not Found', { status: 404 });
  },

  async scheduled(_controller: any, env: any, ctx: any): Promise<void> {
    syncWorkerEnv(env);
    const conn = resolveWorkerConnection(env);

    const task = (async () => {
      if (conn) {
        await runInRequestScope(buildScopeOptions(conn), () =>
          runAutoClosingCatchupIfNeeded('server_timer', { bypassThrottle: true })
        );
      } else {
        await runAutoClosingCatchupIfNeeded('server_timer', { bypassThrottle: true });
      }
    })().catch((err) => {
      console.error('[Teh Kota Worker Cron] Auto-closing execution failed:', err?.message || err);
    });

    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },
};
