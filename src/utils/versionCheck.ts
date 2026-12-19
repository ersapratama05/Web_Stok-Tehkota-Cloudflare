import { hasMeaningfulDraftContent } from './calculations';
import { getSyncQueue } from './storage';

export interface RemoteVersionInfo {
  version: string;
  releaseDate?: string;
  buildName?: string;
  source?: 'version.json' | 'api';
}

export interface PendingOperationalStatus {
  hasPendingSync: boolean;
  hasUnsavedDraft: boolean;
  pendingSyncCount: number;
  hasAnyPending: boolean;
}

const UPDATE_DISMISSED_KEY = 'tehkota_update_dismissed_version';

export function normalizeVersion(version: string): string {
  return String(version || '')
    .trim()
    .replace(/^v/i, '');
}

/**
 * Bandingkan dua versi semver (misal "1.4.2" vs "1.4.1")
 * Mengembalikan:
 *   1 jika remote > local
 *   0 jika remote === local
 *  -1 jika remote < local
 */
export function compareSemver(remote: string, local: string): number {
  const rParts = normalizeVersion(remote)
    .split('.')
    .map((n) => parseInt(n.replace(/[^0-9]/g, ''), 10) || 0);
  const lParts = normalizeVersion(local)
    .split('.')
    .map((n) => parseInt(n.replace(/[^0-9]/g, ''), 10) || 0);

  const maxLen = Math.max(rParts.length, lParts.length, 3);
  for (let i = 0; i < maxLen; i++) {
    const r = rParts[i] ?? 0;
    const l = lParts[i] ?? 0;
    if (r > l) return 1;
    if (r < l) return -1;
  }
  return 0;
}

/**
 * Mengecek apakah perangkat masih memiliki antrean sinkronisasi offline
 * atau draf lokal yang berisi input kasir yang belum tersimpan ke server.
 */
export function hasPendingLocalChanges(): PendingOperationalStatus {
  const queue = getSyncQueue();
  const pendingSyncCount = queue.length;
  const hasPendingSync = pendingSyncCount > 0;

  let hasUnsavedDraft = false;
  if (typeof localStorage !== 'undefined') {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('tehkota_draft_')) continue;
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (hasMeaningfulDraftContent(parsed)) {
          hasUnsavedDraft = true;
          break;
        }
      } catch {
        // ignore invalid json draft
      }
    }
  }

  return {
    hasPendingSync,
    hasUnsavedDraft,
    pendingSyncCount,
    hasAnyPending: hasPendingSync || hasUnsavedDraft,
  };
}

export function getDismissedUpdateVersion(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(UPDATE_DISMISSED_KEY);
  } catch {
    return null;
  }
}

export function setDismissedUpdateVersion(version: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (!version) {
      localStorage.removeItem(UPDATE_DISMISSED_KEY);
    } else {
      localStorage.setItem(UPDATE_DISMISSED_KEY, normalizeVersion(version));
    }
  } catch {
    // ignore storage errors
  }
}

/**
 * Mengambil informasi versi deployment terbaru secara langsung dari server (tanpa cache).
 * Memeriksa /version.json terlebih dahulu (file statis build Vercel), lalu fallback ke /api/version.
 */
export async function fetchRemoteAppVersion(
  fetchImpl: typeof fetch = fetch
): Promise<RemoteVersionInfo | null> {
  const cacheBust = Date.now();
  const endpoints: Array<{ url: string; source: 'version.json' | 'api' }> = [
    { url: `/version.json?t=${cacheBust}`, source: 'version.json' },
    { url: `/api/version?t=${cacheBust}`, source: 'api' },
  ];

  for (const endpoint of endpoints) {
    try {
      const res = await fetchImpl(endpoint.url, {
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          Pragma: 'no-cache',
        },
      });
      if (!res.ok) continue;
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json') && !contentType.includes('text/json')) {
        // Guard against SPA index.html fallback when version.json is missing
        const text = await res.text();
        try {
          const parsedText = JSON.parse(text);
          if (parsedText && typeof parsedText.version === 'string') {
            return {
              version: normalizeVersion(parsedText.version),
              releaseDate: parsedText.releaseDate,
              buildName: parsedText.buildName,
              source: endpoint.source,
            };
          }
        } catch {
          continue;
        }
        continue;
      }
      const data = await res.json();
      if (data && typeof data.version === 'string' && data.version.trim()) {
        return {
          version: normalizeVersion(data.version),
          releaseDate: data.releaseDate,
          buildName: data.buildName,
          source: endpoint.source,
        };
      }
    } catch {
      // try next endpoint
    }
  }

  return null;
}
