import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compareSemver,
  fetchRemoteAppVersion,
  getDismissedUpdateVersion,
  hasPendingLocalChanges,
  normalizeVersion,
  setDismissedUpdateVersion,
} from './versionCheck';
import {
  SPLASH_GREETING_AUDIO_URL,
  isSplashSoundEnabled,
  playSplashGreetingSound,
  setSplashSoundEnabled,
  stopSplashGreetingSound,
} from './splashSound';
import { addToSyncQueue, clearSyncQueue, saveLocalDraft } from './storage';
import { createInitialStockRows } from './itemsList';

function installMockLocalStorage() {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    get length() {
      return store.size;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, val: string) {
      store.set(key, String(val));
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
  return store;
}

test('compareSemver dan normalizeVersion membandingkan versi aplikasi secara akurat', () => {
  assert.equal(normalizeVersion('v1.4.2'), '1.4.2');
  assert.equal(normalizeVersion(' 1.4.1 '), '1.4.1');

  assert.equal(compareSemver('1.4.2', '1.4.1'), 1);
  assert.equal(compareSemver('v1.5.0', '1.4.9'), 1);
  assert.equal(compareSemver('1.4.10', '1.4.2'), 1);
  assert.equal(compareSemver('1.4.1', '1.4.1'), 0);
  assert.equal(compareSemver('v1.4.1', '1.4.1'), 0);
  assert.equal(compareSemver('1.4.0', '1.4.1'), -1);
});

test('fetchRemoteAppVersion membaca /version.json dengan no-store dan fallback ke /api/version', async () => {
  const seenUrls: string[] = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seenUrls.push(url);
    assert.equal(init?.cache, 'no-store');
    if (url.startsWith('/version.json')) {
      return new Response(
        JSON.stringify({ version: '1.4.2', releaseDate: '10 Desember 2026' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const info = await fetchRemoteAppVersion(mockFetch);
  assert.equal(info?.version, '1.4.2');
  assert.equal(info?.source, 'version.json');
  assert.ok(seenUrls[0].startsWith('/version.json?t='));

  // Jika /version.json mengembalikan HTML fallback SPA, wajib fallback ke /api/version
  const fallbackFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/version.json')) {
      return new Response('<!doctype html><html></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url.startsWith('/api/version')) {
      return new Response(JSON.stringify({ version: '1.4.3' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const fallbackInfo = await fetchRemoteAppVersion(fallbackFetch);
  assert.equal(fallbackInfo?.version, '1.4.3');
  assert.equal(fallbackInfo?.source, 'api');
});

test('hasPendingLocalChanges melindungi draf bermakna & antrean offline serta menjaga sesi/preferensi penundaan', () => {
  const origStorage = (globalThis as any).localStorage;
  const store = installMockLocalStorage();

  try {
    // 1. Kondisi awal bersih
    assert.deepEqual(hasPendingLocalChanges(), {
      hasPendingSync: false,
      hasUnsavedDraft: false,
      pendingSyncCount: 0,
      hasAnyPending: false,
    });

    // 2. Draf kosong tidak dianggap data tertunda
    saveLocalDraft('Sompok', '2026-12-09', {
      branch: 'Sompok',
      date: '2026-12-09',
      stocks: createInitialStockRows(),
      expenses: [],
      omsetAkhir: 0,
      qris: 0,
    });
    assert.equal(hasPendingLocalChanges().hasUnsavedDraft, false);

    // 3. Draf dengan input kasir terdeteksi sebagai data tertunda
    saveLocalDraft('Sompok', '2026-12-09', {
      branch: 'Sompok',
      date: '2026-12-09',
      stocks: createInitialStockRows(),
      omsetAkhir: 550000,
    });
    assert.equal(hasPendingLocalChanges().hasUnsavedDraft, true);
    assert.equal(hasPendingLocalChanges().hasAnyPending, true);

    // 4. Antrean offline terdeteksi
    addToSyncQueue({
      id: 'rek_sompok_20261209',
      branch: 'Sompok',
      date: '2026-12-09',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: 'Kasir Sompok',
      status: 'saved',
      stocks: createInitialStockRows(),
      expenses: [],
      totalOmset: 550000,
      totalPengeluaran: 0,
      qris: 0,
      omsetAkhir: 550000,
    });
    const pendingWithQueue = hasPendingLocalChanges();
    assert.equal(pendingWithQueue.hasPendingSync, true);
    assert.equal(pendingWithQueue.pendingSyncCount, 1);

    // 5. Preferensi NANTI SAJA tersimpan per perangkat & sesi login tetap utuh
    store.set('tehkota_auth_token', 'jwt-demo-token');
    setDismissedUpdateVersion('1.4.2');
    assert.equal(getDismissedUpdateVersion(), '1.4.2');
    assert.equal(store.get('tehkota_auth_token'), 'jwt-demo-token');

    clearSyncQueue();
  } finally {
    (globalThis as any).localStorage = origStorage;
  }
});

test('Suara pembuka lokal tersedia offline, menyimpan preferensi ON/OFF, dan menangani autoplay allowed vs blocked', async () => {
  // 1. Verifikasi file audio lokal "Selamat datang!" ada dan valid MP3
  const audioFilePath = path.resolve(process.cwd(), 'public', SPLASH_GREETING_AUDIO_URL.replace(/^\//, ''));
  assert.equal(fs.existsSync(audioFilePath), true, 'File audio lokal pembuka harus tersedia di public/audio/');
  const audioStat = fs.statSync(audioFilePath);
  assert.ok(audioStat.size > 10_000, 'File audio lokal harus berisi rekaman ucapan yang utuh');
  const header = fs.readFileSync(audioFilePath).subarray(0, 3);
  const isMp3 =
    (header[0] === 0x49 && header[1] === 0x44 && header[2] === 0x33) || // ID3
    (header[0] === 0xff && (header[1] & 0xe0) === 0xe0); // MPEG sync
  assert.equal(isMp3, true, 'File audio lokal harus berformat MP3 valid');

  const origStorage = (globalThis as any).localStorage;
  const origWindow = (globalThis as any).window;
  const origAudio = (globalThis as any).Audio;
  installMockLocalStorage();

  try {
    // 2. Default ON & toggle OFF
    assert.equal(isSplashSoundEnabled(), true);
    setSplashSoundEnabled(false);
    assert.equal(isSplashSoundEnabled(), false);

    // Saat OFF, tidak memutar dan tidak menandai blocked
    const offRes = await playSplashGreetingSound();
    assert.deepEqual(offRes, { played: false, blocked: false });

    // Aktifkan kembali
    setSplashSoundEnabled(true);
    assert.equal(isSplashSoundEnabled(), true);

    // 3. Mock Audio untuk skenario autoplay DIBLOKIR (NotAllowedError)
    class BlockedAudio {
      src: string;
      preload = '';
      loop = true;
      volume = 1;
      currentTime = 0;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(src = '') {
        this.src = src;
      }
      play(): Promise<void> {
        const err = new Error('play() failed because the user did not interact with the document first');
        err.name = 'NotAllowedError';
        return Promise.reject(err);
      }
      pause() {}
    }

    (globalThis as any).Audio = BlockedAudio;
    (globalThis as any).window = { Audio: BlockedAudio };
    const blockedRes = await playSplashGreetingSound();
    assert.deepEqual(blockedRes, { played: false, blocked: true });

    // 4. Mock Audio untuk skenario autoplay DIIZINKAN
    const instances: AllowedAudio[] = [];
    class AllowedAudio extends BlockedAudio {
      playCalls = 0;
      pauseCalls = 0;
      constructor(src = '') {
        super(src);
        instances.push(this);
      }
      play() {
        this.playCalls++;
        return Promise.resolve();
      }
      pause() {
        this.pauseCalls++;
      }
    }

    (globalThis as any).Audio = AllowedAudio;
    (globalThis as any).window = { Audio: AllowedAudio };

    let endedCalled = false;
    const allowedRes = await playSplashGreetingSound({
      force: true,
      onEnded: () => {
        endedCalled = true;
      },
    });
    assert.deepEqual(allowedRes, { played: true, blocked: false });
    assert.equal(instances.length, 1);
    assert.equal(instances[0].src, SPLASH_GREETING_AUDIO_URL);
    assert.equal(instances[0].loop, false, 'Suara sapaan tidak boleh looping berulang');
    assert.equal(instances[0].playCalls, 1);

    // Simulasikan akhir audio & penghentian bersih
    instances[0].onended?.();
    assert.equal(endedCalled, true);

    // Pemutaran kedua harus menghentikan instance aktif jika masih berjalan
    await playSplashGreetingSound({ force: true });
    assert.equal(instances.length, 2);
    assert.equal(instances[0].pauseCalls, 0);
    stopSplashGreetingSound();
    assert.equal(instances[1].pauseCalls, 1);
  } finally {
    stopSplashGreetingSound();
    (globalThis as any).localStorage = origStorage;
    (globalThis as any).window = origWindow;
    (globalThis as any).Audio = origAudio;
  }

  // 5. Verifikasi struktur SplashScreen sesuai desain terbaru (tanpa tombol Suara: ON, Lewati, Aktifkan Suara Sapaan; memiliki Masuk Outlet)
  const splashSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/SplashScreen.tsx'),
    'utf-8'
  );
  assert.equal(splashSource.includes('Masuk Outlet'), true, 'SplashScreen wajib memiliki tombol Masuk Outlet');
  assert.equal(splashSource.includes('Aktifkan Suara Sapaan'), false, 'Tombol Aktifkan Suara Sapaan harus dihapus');
  assert.equal(splashSource.includes('Suara:'), false, 'Tombol Suara ON/OFF tidak boleh ada di SplashScreen');
  assert.equal(splashSource.includes('>Lewati<'), false, 'Tombol Lewati tidak boleh ada di SplashScreen');
});
