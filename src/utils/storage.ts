import { Branch, DashboardStats, MonthlyReportData, RekapRecord } from '../types';
import { calculateOmsetKotor, getCurrentMonthStr } from './calculations';

const DRAFT_PREFIX = 'tehkota_draft_';
const SYNC_QUEUE_KEY = 'tehkota_sync_queue';
const CACHE_RECORDS_KEY = 'tehkota_cached_records';

export interface SyncQueueItem {
  id: string;
  action: 'save_record';
  record: RekapRecord & {
    expectedUpdatedAt?: string;
    clientId?: string;
    deviceId?: string;
    clientMutationId?: string;
  };
  queuedAt: string;
  clientMutationId?: string;
  clientId?: string;
  deviceId?: string;
  baseUpdatedAt?: string;
}

export function saveLocalDraft(branch: string, date: string, record: Partial<RekapRecord>): boolean {
  try {
    const key = `${DRAFT_PREFIX}${branch}_${date}`;
    localStorage.setItem(key, JSON.stringify({
      ...record,
      savedAt: new Date().toISOString(),
    }));
    return true;
  } catch (err) {
    console.warn('Failed to save local draft:', err);
    return false;
  }
}

export function getLocalDraft(branch: string, date: string): RekapRecord | null {
  try {
    const key = `${DRAFT_PREFIX}${branch}_${date}`;
    const item = localStorage.getItem(key);
    if (!item) return null;
    return JSON.parse(item);
  } catch {
    return null;
  }
}

export function removeLocalDraft(branch: string, date: string): void {
  try {
    const key = `${DRAFT_PREFIX}${branch}_${date}`;
    localStorage.removeItem(key);
  } catch (err) {
    console.warn('Failed to remove local draft:', err);
  }
}

export function clearBranchDrafts(branch: string): void {
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (branch === 'All' && key.startsWith(DRAFT_PREFIX)) {
        keysToRemove.push(key);
      } else if (key.startsWith(`${DRAFT_PREFIX}${branch}_`)) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
  } catch (err) {
    console.warn('Failed to clear branch drafts:', err);
  }
}

export function addToSyncQueue(
  record: RekapRecord & {
    expectedUpdatedAt?: string;
    clientId?: string;
    deviceId?: string;
    clientMutationId?: string;
  }
): string | null {
  try {
    const raw = localStorage.getItem(SYNC_QUEUE_KEY);
    const queue: SyncQueueItem[] = raw ? JSON.parse(raw) : [];
    const filtered = queue.filter(
      (q) => q.record.id !== record.id && !(q.record.branch === record.branch && q.record.date === record.date)
    );
    const queueId = `sync_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    filtered.push({
      id: queueId,
      action: 'save_record',
      record,
      queuedAt: new Date().toISOString(),
      clientMutationId: record.clientMutationId,
      clientId: record.clientId,
      deviceId: record.deviceId,
      baseUpdatedAt: record.expectedUpdatedAt,
    });
    localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(filtered));
    return queueId;
  } catch (err) {
    console.error('Failed to add to sync queue:', err);
    return null;
  }
}

export function getSyncQueue(): SyncQueueItem[] {
  try {
    const raw = localStorage.getItem(SYNC_QUEUE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function removeFromSyncQueue(id?: string, branch?: string, date?: string): void {
  try {
    if (branch === 'All') {
      localStorage.removeItem(SYNC_QUEUE_KEY);
      return;
    }
    const queue = getSyncQueue();
    if (queue.length === 0) return;
    const filtered = queue.filter((q) => {
      if (id && q.record?.id === id) return false;
      if (branch && date && q.record?.branch === branch && q.record?.date === date) return false;
      if (branch && !id && !date && q.record?.branch === branch) return false;
      return true;
    });
    localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(filtered));
  } catch (err) {
    console.warn('Failed to remove from sync queue:', err);
  }
}

export function removeSyncQueueIds(ids: string[]): void {
  try {
    if (!ids || ids.length === 0) return;
    const idSet = new Set(ids);
    const queue = getSyncQueue();
    const remaining = queue.filter((q) => !idSet.has(q.id));
    if (remaining.length === 0) {
      localStorage.removeItem(SYNC_QUEUE_KEY);
    } else {
      localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(remaining));
    }
  } catch (err) {
    console.warn('Failed to prune sync queue:', err);
  }
}

export function removeSyncQueueByMutationId(mutationId: string | null | undefined): void {
  if (!mutationId) return;
  try {
    const queue = getSyncQueue();
    if (queue.length === 0) return;
    const remaining = queue.filter(
      (q) => q.clientMutationId !== mutationId && q.record?.clientMutationId !== mutationId
    );
    if (remaining.length === queue.length) return;
    if (remaining.length === 0) {
      localStorage.removeItem(SYNC_QUEUE_KEY);
    } else {
      localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(remaining));
    }
  } catch (err) {
    console.warn('Failed to remove sync queue item by mutationId:', err);
  }
}

export function removeSyncQueueIfNotNewer(branch: string, date: string, cutoffIso: string): void {
  try {
    const cutoffMs = new Date(cutoffIso).getTime();
    if (Number.isNaN(cutoffMs)) return;
    const queue = getSyncQueue();
    if (queue.length === 0) return;
    const remaining = queue.filter((q) => {
      if (q.record?.branch !== branch || q.record?.date !== date) return true;
      const queuedMs = new Date(q.queuedAt || 0).getTime();
      return !Number.isNaN(queuedMs) && queuedMs > cutoffMs;
    });
    if (remaining.length === queue.length) return;
    if (remaining.length === 0) {
      localStorage.removeItem(SYNC_QUEUE_KEY);
    } else {
      localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(remaining));
    }
  } catch (err) {
    console.warn('Failed to prune older sync queue item:', err);
  }
}

export function clearSyncQueue(): void {
  try {
    localStorage.removeItem(SYNC_QUEUE_KEY);
  } catch (err) {
    console.error('Failed to clear sync queue:', err);
  }
}

export function setCachedRecords(records: RekapRecord[]): void {
  try {
    localStorage.setItem(CACHE_RECORDS_KEY, JSON.stringify(records));
  } catch (err) {
    console.warn('Failed to cache records:', err);
  }
}

export function getCachedRecords(): RekapRecord[] {
  try {
    const raw = localStorage.getItem(CACHE_RECORDS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function saveRecordToLocal(record: RekapRecord): void {
  try {
    const existing = getCachedRecords();
    const idx = existing.findIndex((r) => r.id === record.id || (r.branch === record.branch && r.date === record.date));
    if (idx >= 0) {
      const prevUpdatedMs = new Date(existing[idx].updatedAt || 0).getTime();
      const nextUpdatedMs = new Date(record.updatedAt || 0).getTime();
      // Prevent stale SSE/poll echoes from regressing a newer cached record
      if (
        Number.isFinite(prevUpdatedMs) &&
        Number.isFinite(nextUpdatedMs) &&
        prevUpdatedMs > nextUpdatedMs
      ) {
        return;
      }
      existing[idx] = record;
    } else {
      existing.unshift(record);
    }
    setCachedRecords(existing);
  } catch (err) {
    console.warn('Failed to save record locally:', err);
  }
}

export function removeRecordFromLocalCache(id?: string, branch?: string, date?: string): void {
  try {
    if (branch === 'All') {
      setCachedRecords([]);
      return;
    }
    const existing = getCachedRecords();
    const filtered = existing.filter((r) => {
      if (id && r.id === id) return false;
      if (branch && date && r.branch === branch && r.date === date) return false;
      if (branch && !id && !date && r.branch === branch) return false;
      return true;
    });
    setCachedRecords(filtered);
  } catch (err) {
    console.warn('Failed to remove record from local cache:', err);
  }
}

export function clearBranchCacheAndQueue(branch: Branch | 'All'): void {
  clearBranchDrafts(branch);
  removeRecordFromLocalCache(undefined, branch, undefined);
  removeFromSyncQueue(undefined, branch, undefined);
}

export function getLocalRecords(branch?: Branch | 'All'): RekapRecord[] {
  const records = getCachedRecords();
  if (!branch || branch === 'All') return records;
  return records.filter((r) => r.branch === branch);
}

export function computeLocalDashboardStats(branch?: Branch | 'All', monthStr?: string): DashboardStats {
  const targetMonth = monthStr || getCurrentMonthStr();
  const allRecords = getLocalRecords(branch);
  const monthly = allRecords.filter((r) => r.date.startsWith(targetMonth));
  const finalRecs = monthly.filter((r) => r.status !== 'draft');
  const draftRecs = monthly.filter((r) => r.status === 'draft');

  let totalOmsetKotor = 0;
  let totalOmsetBersih = 0;
  let totalPengeluaran = 0;
  let totalQris = 0;

  for (const r of finalRecs) {
    const pengeluaran = Number(r.totalPengeluaran) || 0;
    const qrisVal = Number(r.qris) || 0;
    const omsetBersih = Number(r.omsetAkhir) || 0;
    totalOmsetKotor += calculateOmsetKotor(pengeluaran, qrisVal, omsetBersih);
    totalOmsetBersih += omsetBersih;
    totalPengeluaran += pengeluaran;
    totalQris += qrisVal;
  }

  let draftOmsetKotor = 0;
  let draftOmsetBersih = 0;
  let draftPengeluaran = 0;
  let draftQris = 0;

  for (const r of draftRecs) {
    const pengeluaran = Number(r.totalPengeluaran) || 0;
    const qrisVal = Number(r.qris) || 0;
    const omsetBersih = Number(r.omsetAkhir) || 0;
    draftOmsetKotor += calculateOmsetKotor(pengeluaran, qrisVal, omsetBersih);
    draftOmsetBersih += omsetBersih;
    draftPengeluaran += pengeluaran;
    draftQris += qrisVal;
  }

  const sortedRecent = [...allRecords]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 7);

  return {
    branch: branch || 'All',
    monthStr: targetMonth,
    totalOmsetKotor,
    totalOmsetBersih,
    totalPengeluaran,
    totalQris,
    rekapCount: finalRecs.length,
    draftOmsetKotor,
    draftOmsetBersih,
    draftPengeluaran,
    draftQris,
    draftCount: draftRecs.length,
    recentRekapan: sortedRecent,
  };
}

export function computeLocalMonthlyReport(branch?: Branch | 'All', monthStr?: string): MonthlyReportData {
  const targetMonth = monthStr || getCurrentMonthStr();
  const [yearStr, monthNumStr] = targetMonth.split('-');
  const year = parseInt(yearStr, 10) || 2026;
  const month = parseInt(monthNumStr, 10) || 1;
  const daysInMonth = new Date(year, month, 0).getDate();

  const records = getLocalRecords(branch).filter((r) => r.date.startsWith(targetMonth));
  const recordsByDate = new Map<string, RekapRecord[]>();
  records.forEach((r) => {
    const arr = recordsByDate.get(r.date) || [];
    arr.push(r);
    recordsByDate.set(r.date, arr);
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

  for (const r of records) {
    const pengeluaran = Number(r.totalPengeluaran) || 0;
    const qrisVal = Number(r.qris) || 0;
    const omsetBersih = Number(r.omsetAkhir) || 0;
    const kotor = calculateOmsetKotor(pengeluaran, qrisVal, omsetBersih);
    const gulaVal = r.gulaDetail?.habisGula || 0;

    if (r.status === 'draft') {
      draftCount++;
      draftOmsetKotor += kotor;
      draftOmsetBersih += omsetBersih;
      draftPengeluaran += pengeluaran;
      draftQris += qrisVal;
      draftGulaHabis += gulaVal;
    } else {
      finalDaysCount++;
      totalOmsetKotor += kotor;
      totalOmsetBersih += omsetBersih;
      totalPengeluaran += pengeluaran;
      totalQris += qrisVal;
      totalGulaHabis += gulaVal;
    }
  }

  const dayNames = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
  const dailyData = [];

  for (let d = 1; d <= daysInMonth; d++) {
    const dayStr = String(d).padStart(2, '0');
    const fullDate = `${targetMonth}-${dayStr}`;
    const dateObj = new Date(Date.UTC(year, month - 1, d, 12, 0, 0));
    const dayName = dayNames[dateObj.getUTCDay()];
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

  return {
    branch: branch || 'All',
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
  };
}
