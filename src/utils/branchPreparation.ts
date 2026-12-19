import {
  Branch,
  BranchTransfer,
  DashboardStats,
  OwnerSummaryData,
  RekapRecord,
  User,
} from '../types';
import { apiFetch } from './api';
import { getCurrentMonthStr } from './calculations';

export class BranchPreparationError extends Error {
  readonly isUnauthorized: boolean;
  readonly isTimeout: boolean;

  constructor(message: string, options?: { isUnauthorized?: boolean; isTimeout?: boolean }) {
    super(message);
    this.name = 'BranchPreparationError';
    this.isUnauthorized = Boolean(options?.isUnauthorized);
    this.isTimeout = Boolean(options?.isTimeout);
  }
}

export interface BranchPreparationResult {
  user: User;
  activeBranch: Branch;
  records: RekapRecord[];
  dashboardStats: DashboardStats;
  ownerSummary: OwnerSummaryData | null;
  pendingTransferCount: number;
}

export interface PrepareBranchOptions {
  preferredBranch: Branch;
  fallbackUser: User;
  skipAuthVerification?: boolean;
  fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export function resolveAccessibleBranch(user: User, preferredBranch: Branch): Branch {
  if (user.role !== 'admin' && user.branch !== 'All') {
    return user.branch;
  }
  return preferredBranch === 'Suyudono' ? 'Suyudono' : 'Sompok';
}

async function readJsonSafe<T>(res: Response): Promise<T | null> {
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return null;
  }
  return res.json().catch(() => null);
}

/**
 * Menyiapkan sesi pengguna, verifikasi hak akses cabang, dan memuat data awal cabang
 * sebelum mengarahkan pengguna ke halaman cabang. Tidak memakai durasi tunda tetap.
 */
export async function prepareBranchWorkspace(
  options: PrepareBranchOptions
): Promise<BranchPreparationResult> {
  const {
    preferredBranch,
    fallbackUser,
    skipAuthVerification = false,
    fetchImpl = apiFetch,
    signal,
    timeoutMs = 12000,
  } = options;

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    // 1. Verifikasi sesi & hak akses pengguna aktif (lewati jika baru saja verifikasi via login/quick-login)
    let verifiedUser = fallbackUser;
    if (!skipAuthVerification) {
      const meRes = await fetchImpl('/api/auth/me', { signal: controller.signal });
      if (meRes.status === 401) {
        throw new BranchPreparationError(
          'Sesi login Anda tidak valid atau telah berakhir. Silakan masuk kembali.',
          { isUnauthorized: true }
        );
      }
      if (!meRes.ok) {
        const errBody = await readJsonSafe<{ error?: string }>(meRes);
        throw new BranchPreparationError(
          errBody?.error || 'Gagal memverifikasi sesi akun Teh Kota. Silakan coba lagi.'
        );
      }

      const meData = await readJsonSafe<{ user?: User }>(meRes);
      if (meData?.user) {
        verifiedUser = meData.user;
      }
    }
    const targetBranch = resolveAccessibleBranch(verifiedUser, preferredBranch);
    const recordsBranchQuery = verifiedUser.role === 'admin' ? 'All' : targetBranch;

    // 2. Muat data cabang, rekapan operasional, & status pengiriman secara paralel
    const requests: [
      Promise<Response>,
      Promise<Response>,
      Promise<Response>,
      Promise<Response | null>,
    ] = [
      fetchImpl(`/api/records?branch=${encodeURIComponent(recordsBranchQuery)}`, {
        signal: controller.signal,
      }),
      fetchImpl(`/api/dashboard?branch=${encodeURIComponent(targetBranch)}`, {
        signal: controller.signal,
      }),
      fetchImpl('/api/transfers?status=Menunggu+Diterima', {
        signal: controller.signal,
      }),
      verifiedUser.role === 'admin'
        ? fetchImpl(
            `/api/dashboard/owner-summary?period=month&month=${encodeURIComponent(getCurrentMonthStr())}`,
            { signal: controller.signal }
          )
        : Promise.resolve(null),
    ];

    const [recordsRes, dashboardRes, transfersRes, ownerRes] = await Promise.all(requests);

    if (recordsRes.status === 401 || dashboardRes.status === 401) {
      throw new BranchPreparationError(
        'Sesi login berakhir saat memuat data cabang. Silakan masuk kembali.',
        { isUnauthorized: true }
      );
    }

    if (!recordsRes.ok) {
      const errBody = await readJsonSafe<{ error?: string }>(recordsRes);
      throw new BranchPreparationError(
        errBody?.error || `Gagal memuat data rekapan Cabang ${targetBranch}.`
      );
    }

    if (!dashboardRes.ok) {
      const errBody = await readJsonSafe<{ error?: string }>(dashboardRes);
      throw new BranchPreparationError(
        errBody?.error || `Gagal menyiapkan ringkasan Cabang ${targetBranch}.`
      );
    }

    const [recordsJson, dashboardJson, transfersJson, ownerJson] = await Promise.all([
      readJsonSafe<{ records?: RekapRecord[] }>(recordsRes),
      readJsonSafe<DashboardStats>(dashboardRes),
      transfersRes.ok ? readJsonSafe<{ transfers?: BranchTransfer[] }>(transfersRes) : Promise.resolve(null),
      ownerRes && ownerRes.ok ? readJsonSafe<OwnerSummaryData>(ownerRes) : Promise.resolve(null),
    ]);

    if (!dashboardJson) {
      throw new BranchPreparationError(
        `Respons data Cabang ${targetBranch} tidak valid. Silakan coba lagi.`
      );
    }

    const transfersList = Array.isArray(transfersJson?.transfers) ? transfersJson.transfers : [];
    const pendingTransferCount =
      verifiedUser.role === 'admin'
        ? transfersList.length
        : transfersList.filter((t) => t.receiverBranch === verifiedUser.branch).length;

    return {
      user: verifiedUser,
      activeBranch: targetBranch,
      records: Array.isArray(recordsJson?.records) ? recordsJson.records : [],
      dashboardStats: dashboardJson,
      ownerSummary: ownerJson,
      pendingTransferCount,
    };
  } catch (err: unknown) {
    if (err instanceof BranchPreparationError) {
      throw err;
    }
    if (timedOut) {
      throw new BranchPreparationError(
        'Waktu pemuatan habis saat menyiapkan cabang. Periksa koneksi internet lalu coba lagi.',
        { isTimeout: true }
      );
    }
    if ((err as { name?: string })?.name === 'AbortError') {
      throw err;
    }
    throw new BranchPreparationError(
      'Gagal memuat data cabang. Periksa koneksi internet Anda lalu coba lagi.'
    );
  } finally {
    clearTimeout(timeoutHandle);
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
