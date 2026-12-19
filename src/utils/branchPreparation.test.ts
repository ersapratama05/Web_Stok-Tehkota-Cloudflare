import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BranchPreparationError,
  prepareBranchWorkspace,
  resolveAccessibleBranch,
} from './branchPreparation';
import { User } from '../types';

const kasirSuyudono: User = {
  id: 'u_kasir_suyudono',
  username: 'kasir_suyudono',
  name: 'Kasir Suyudono',
  email: 'suyudono@tehkota.local',
  role: 'kasir',
  branch: 'Suyudono',
};

const ownerUser: User = {
  id: 'u_owner',
  username: 'owner',
  name: 'Owner Teh Kota',
  email: 'owner@tehkota.local',
  role: 'admin',
  branch: 'All',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('resolveAccessibleBranch mengarahkan cabang sesuai hak akses Kasir vs Owner', () => {
  // Kasir Suyudono tetap terkunci ke Suyudono meskipun preferredBranch Sompok
  assert.equal(resolveAccessibleBranch(kasirSuyudono, 'Sompok'), 'Suyudono');
  // Owner dapat membuka cabang pilihan yang ada (Sompok / Suyudono)
  assert.equal(resolveAccessibleBranch(ownerUser, 'Sompok'), 'Sompok');
  assert.equal(resolveAccessibleBranch(ownerUser, 'Suyudono'), 'Suyudono');
});

test('prepareBranchWorkspace selesai seketika setelah data siap tanpa durasi tunda tetap', async () => {
  const requestedUrls: string[] = [];
  const start = Date.now();

  const mockFetch = async (input: RequestInfo | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url === '/api/auth/me') {
      return jsonResponse({ user: kasirSuyudono });
    }
    if (url.startsWith('/api/records?branch=Suyudono')) {
      return jsonResponse({ records: [] });
    }
    if (url.startsWith('/api/dashboard?branch=Suyudono')) {
      return jsonResponse({
        totalOmsetKotor: 1500000,
        totalOmsetBersih: 1200000,
        rekapCount: 3,
        totalGulaHabis: 6,
        totalCupTerjual: 210,
        recentRekapan: [],
      });
    }
    if (url.startsWith('/api/transfers')) {
      return jsonResponse({
        transfers: [
          { id: 't1', receiverBranch: 'Sompok' },
          { id: 't2', receiverBranch: 'Suyudono' },
        ],
      });
    }
    return new Response(null, { status: 404 });
  };

  const result = await prepareBranchWorkspace({
    preferredBranch: 'Sompok',
    fallbackUser: kasirSuyudono,
    fetchImpl: mockFetch,
  });

  const elapsed = Date.now() - start;
  assert.ok(elapsed < 500, `Loading harus langsung selesai tanpa fixed delay (elapsed=${elapsed}ms)`);
  assert.equal(result.activeBranch, 'Suyudono');
  assert.equal(result.dashboardStats.totalOmsetBersih, 1200000);
  assert.equal(result.pendingTransferCount, 1);
  assert.equal(result.ownerSummary, null);
  assert.equal(
    requestedUrls.some((u) => u.includes('/api/dashboard/owner-summary')),
    false,
    'Kasir tidak boleh memuat ringkasan khusus Owner'
  );
});

test('prepareBranchWorkspace memuat ringkasan multi-cabang untuk Owner sesuai alur pilihan cabang', async () => {
  const mockFetch = async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/auth/me') return jsonResponse({ user: ownerUser });
    if (url.startsWith('/api/records?branch=All')) return jsonResponse({ records: [] });
    if (url.startsWith('/api/dashboard?branch=Sompok')) {
      return jsonResponse({
        totalOmsetKotor: 2500000,
        totalOmsetBersih: 2000000,
        rekapCount: 5,
        totalGulaHabis: 10,
        totalCupTerjual: 400,
        recentRekapan: [],
      });
    }
    if (url.startsWith('/api/transfers')) return jsonResponse({ transfers: [{ id: 't1' }, { id: 't2' }] });
    if (url.startsWith('/api/dashboard/owner-summary')) {
      return jsonResponse({
        startDate: '2026-12-01',
        endDate: '2026-12-31',
        combined: { omsetKotor: 5000000, omsetBersih: 4100000, pengeluaran: 400000, qris: 500000, totalGulaHabis: 20, totalCupTerjual: 800 },
        sompok: { branch: 'Sompok', omsetKotor: 2500000, omsetBersih: 2000000, totalGulaHabis: 10, totalCupTerjual: 400, totalInQty: 0, totalOutQty: 0, lowStockItems: [] },
        suyudono: { branch: 'Suyudono', omsetKotor: 2500000, omsetBersih: 2100000, totalGulaHabis: 10, totalCupTerjual: 400, totalInQty: 0, totalOutQty: 0, lowStockItems: [] },
        pendingTransfers: [],
        recentTransfers: [],
        recentAuditLogs: [],
      });
    }
    return new Response(null, { status: 404 });
  };

  const result = await prepareBranchWorkspace({
    preferredBranch: 'Sompok',
    fallbackUser: ownerUser,
    fetchImpl: mockFetch,
  });

  assert.equal(result.activeBranch, 'Sompok');
  assert.equal(result.pendingTransferCount, 2);
  assert.ok(result.ownerSummary, 'Owner harus menerima ringkasan gabungan multi-cabang');
  assert.equal(result.ownerSummary?.sompok.branch, 'Sompok');
  assert.equal(result.ownerSummary?.suyudono.branch, 'Suyudono');
});

test('prepareBranchWorkspace menghentikan loading dengan pesan kesalahan saat server gagal atau timeout', async () => {
  // 1. Server error (500)
  await assert.rejects(
    () =>
      prepareBranchWorkspace({
        preferredBranch: 'Sompok',
        fallbackUser: ownerUser,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url === '/api/auth/me') return jsonResponse({ user: ownerUser });
          return jsonResponse({ error: 'Database sedang sibuk' }, 500);
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof BranchPreparationError);
      assert.match(err.message, /Database sedang sibuk/);
      return true;
    }
  );

  // 2. Request tergantung -> wajib timeout agar tidak terjadi loading tanpa henti
  await assert.rejects(
    () =>
      prepareBranchWorkspace({
        preferredBranch: 'Sompok',
        fallbackUser: kasirSuyudono,
        timeoutMs: 40,
        fetchImpl: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      }),
    (err: unknown) => {
      assert.ok(err instanceof BranchPreparationError);
      assert.equal(err.isTimeout, true);
      return true;
    }
  );

  // 3. Sesi 401 -> ditandai isUnauthorized
  await assert.rejects(
    () =>
      prepareBranchWorkspace({
        preferredBranch: 'Sompok',
        fallbackUser: ownerUser,
        fetchImpl: async () => jsonResponse({ error: 'Unauthorized' }, 401),
      }),
    (err: unknown) => {
      assert.ok(err instanceof BranchPreparationError);
      assert.equal(err.isUnauthorized, true);
      return true;
    }
  );
});

test('Stage 2: skipAuthVerification melewati panggilan duplikat /api/auth/me saat baru login', async () => {
  const requestedUrls: string[] = [];
  const mockFetch = async (input: RequestInfo | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.startsWith('/api/records?branch=Suyudono')) {
      return jsonResponse({ records: [] });
    }
    if (url.startsWith('/api/dashboard?branch=Suyudono')) {
      return jsonResponse({
        totalOmsetKotor: 900000,
        totalOmsetBersih: 750000,
        rekapCount: 2,
        totalGulaHabis: 4,
        totalCupTerjual: 150,
        recentRekapan: [],
      });
    }
    if (url.startsWith('/api/transfers')) {
      return jsonResponse({ transfers: [] });
    }
    return new Response(null, { status: 404 });
  };

  const result = await prepareBranchWorkspace({
    preferredBranch: 'Suyudono',
    fallbackUser: kasirSuyudono,
    skipAuthVerification: true,
    fetchImpl: mockFetch,
  });

  assert.equal(result.activeBranch, 'Suyudono');
  assert.equal(result.dashboardStats.totalOmsetKotor, 900000);
  assert.equal(
    requestedUrls.some((u) => u === '/api/auth/me'),
    false,
    'Login baru tidak boleh memanggil /api/auth/me berulang'
  );
});
