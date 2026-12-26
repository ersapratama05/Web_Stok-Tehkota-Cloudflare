import {
  AuditLogEntry,
  Branch,
  ClosingLogEntry,
  ClosingStatusResponse,
  PendingDraftAlert,
  RekapRecord,
} from '../src/types';
import {
  calculateGulaKemarinCarryover,
  calculateHabisGula,
  calculateOmsetAkhir,
  calculateOmsetKotor,
  calculateProductEceranPcsSO,
  calculateStokAkhir,
  calculateTotalPengeluaran,
  getJakartaDateTimeParts,
  hasMeaningfulDraftContent,
  isProductSoCalculatorItem,
  isValidGulaNumber,
  normalizeSoValue,
  resolvePreviousGulaCarryover,
  validateGulaDetail,
} from '../src/utils/calculations';
import { createInitialStockRows, TEH_KOTA_ITEMS } from '../src/utils/itemsList';
import { db } from './db';
import { isCloudflareWorkersRuntime } from './security';

export interface CarryoverResult {
  hasPrevious: boolean;
  hasPreviousGula: boolean;
  previousGulaIncomplete: boolean;
  previousFinalPending: boolean;
  pendingPreviousDate?: string;
  previousDate?: string;
  previousRecordId?: string;
  stocks: Record<string, number>;
  gulaKemarin: number;
}

export interface AutoClosingRunResult {
  executed: boolean;
  skippedReason?: string;
  serverWibTime: string;
  todayWib: string;
  hourWib: number;
  closedRecords: RekapRecord[];
  cascadedRecords: RekapRecord[];
  failedLogs: ClosingLogEntry[];
  skippedEmptyCount: number;
}

let lastCatchupCheckMs = 0;
let activeCatchupPromise: Promise<AutoClosingRunResult | null> | null = null;

/**
 * Menentukan apakah sebuah draf layak ditutup otomatis oleh sistem (Auto-Closing 22.00 WIB).
 * - Closing otomatis HANYA memfinalisasi draf untuk tanggal HARI INI (`date === todayWib`) saat waktu Asia/Jakarta >= 22:00 WIB.
 * - Draf tanggal masa depan (`date > todayWib`) maupun tanggal lampau (`date < todayWib`) TIDAK ditutup otomatis;
 *   draf tanggal lampau yang masih terbuka tetap ditampilkan ke Owner/Kasir untuk ditinjau & diselesaikan secara manual.
 */
export function isDraftEligibleForAutoClosing(
  record: Pick<RekapRecord, 'status' | 'date'>,
  now: Date = new Date()
): boolean {
  if (!record || record.status !== 'draft' || !record.date) return false;
  const { dateStr: todayWib, hour } = getJakartaDateTimeParts(now);
  return record.date === todayWib && hour >= 22;
}

export async function getCarryoverForDate(branch: Branch, targetDate: string): Promise<CarryoverResult> {
  const recentPrior = await db.getRecords({ branch, beforeDate: targetDate, limit: 30 });
  const hasFinal = recentPrior.some((r) => r.status !== 'draft');
  const finalizedCandidates = hasFinal
    ? []
    : await db.getRecords({ branch, beforeDate: targetDate, status: 'final', limit: 5 });

  const byKey = new Map<string, RekapRecord>();
  for (const r of [...recentPrior, ...finalizedCandidates]) {
    if (r.branch === branch && typeof r.date === 'string' && r.date < targetDate) {
      const key = `${r.branch}_${r.date}`;
      if (!byKey.has(key)) {
        byKey.set(key, r);
      }
    }
  }

  const allBranch = Array.from(byKey.values());
  const priorRecords = [...allBranch].sort((a, b) => b.date.localeCompare(a.date));

  const immediatePrev = priorRecords[0];
  const previousFinalPending = Boolean(immediatePrev && immediatePrev.status === 'draft');
  const finalizedPrior = priorRecords.find((r) => r.status !== 'draft');

  const sugarCarryover = resolvePreviousGulaCarryover(allBranch, branch, targetDate);

  if (!finalizedPrior) {
    const map: Record<string, number> = {};
    for (const item of TEH_KOTA_ITEMS) {
      map[item.name] = item.defaultSa;
    }
    return {
      hasPrevious: false,
      hasPreviousGula: false,
      previousGulaIncomplete: sugarCarryover.isIncomplete || previousFinalPending,
      previousFinalPending,
      pendingPreviousDate: previousFinalPending ? immediatePrev?.date : undefined,
      previousDate: undefined,
      previousRecordId: undefined,
      stocks: map,
      gulaKemarin: 0,
    };
  }

  const map: Record<string, number> = {};
  for (const item of finalizedPrior.stocks) {
    map[item.name] = item.st;
  }

  return {
    hasPrevious: true,
    hasPreviousGula: sugarCarryover.hasPreviousGula,
    previousGulaIncomplete: sugarCarryover.isIncomplete || previousFinalPending,
    previousFinalPending,
    pendingPreviousDate: previousFinalPending ? immediatePrev?.date : undefined,
    previousDate: finalizedPrior.date,
    previousRecordId: finalizedPrior.id,
    stocks: map,
    gulaKemarin: sugarCarryover.gulaKemarin,
  };
}

export async function cascadeSubsequentRecords(
  branch: Branch,
  fromDate: string,
  startStocks: RekapRecord['stocks']
): Promise<RekapRecord[]> {
  let sourceRecord: RekapRecord | undefined;
  let afterRecords: RekapRecord[];
  if (isCloudflareWorkersRuntime()) {
    // Sequential queries avoid pipelining on the single per-request Hyperdrive pg.Client
    sourceRecord = await db.getRecordByBranchDate(branch, fromDate);
    afterRecords = await db.getRecords({ branch, afterDate: fromDate });
  } else {
    [sourceRecord, afterRecords] = await Promise.all([
      db.getRecordByBranchDate(branch, fromDate),
      db.getRecords({ branch, afterDate: fromDate }),
    ]);
  }
  if (sourceRecord && sourceRecord.status === 'draft') {
    return [];
  }

  const subsequentRecords = afterRecords
    .filter((r) => r.date > fromDate)
    .sort((a, b) => a.date.localeCompare(b.date));

  if (subsequentRecords.length === 0) return [];

  const updatedRecords: RekapRecord[] = [];
  let currentPrevStocks = startStocks;
  let currentPrevGula = sourceRecord?.gulaDetail;

  for (const subRecord of subsequentRecords) {
    let changed = false;
    const prevStMap: Record<string, number> = {};
    for (const item of currentPrevStocks) {
      prevStMap[item.name] = item.st;
    }

    for (const row of subRecord.stocks) {
      if (prevStMap[row.name] !== undefined && row.sa !== prevStMap[row.name]) {
        row.sa = prevStMap[row.name];
        row.st = calculateStokAkhir(row.sa, row.inQty, row.outQty);
        changed = true;
      }
    }

    if (
      subRecord.status === 'draft' &&
      currentPrevGula &&
      isValidGulaNumber(currentPrevGula.sisaGula) &&
      isValidGulaNumber(currentPrevGula.gulaCair)
    ) {
      const nextGulaKemarin = calculateGulaKemarinCarryover(
        currentPrevGula.sisaGula,
        currentPrevGula.gulaCair
      );
      if (subRecord.gulaDetail) {
        if (subRecord.gulaDetail.gulaKemarin !== nextGulaKemarin) {
          subRecord.gulaDetail = {
            ...subRecord.gulaDetail,
            gulaKemarin: nextGulaKemarin,
            habisGula: calculateHabisGula(
              subRecord.gulaDetail.gulaAmbil,
              nextGulaKemarin,
              subRecord.gulaDetail.sisaGula,
              subRecord.gulaDetail.gulaCair
            ),
          };
          changed = true;
        }
      } else {
        subRecord.gulaDetail = {
          gulaAmbil: 0,
          gulaKemarin: nextGulaKemarin,
          sisaGula: 0,
          gulaCair: 0,
          habisGula: nextGulaKemarin,
        };
        changed = true;
      }
    }

    if (changed) {
      subRecord.updatedAt = new Date().toISOString();
      updatedRecords.push(subRecord);
    }

    if (subRecord.status === 'draft') {
      break;
    }
    currentPrevStocks = subRecord.stocks;
    currentPrevGula = subRecord.gulaDetail;
  }

  if (updatedRecords.length > 0) {
    await db.upsertRecordsBatch(updatedRecords);
  }

  return updatedRecords;
}

export async function recalculateBranchChainAfterDelete(
  branch: Branch,
  deletedDate: string
): Promise<RekapRecord[]> {
  let priorCandidates: RekapRecord[];
  let afterRecords: RekapRecord[];
  if (isCloudflareWorkersRuntime()) {
    priorCandidates = await db.getRecords({ branch, beforeDate: deletedDate, status: 'final', limit: 1 });
    afterRecords = await db.getRecords({ branch, afterDate: deletedDate });
  } else {
    [priorCandidates, afterRecords] = await Promise.all([
      db.getRecords({ branch, beforeDate: deletedDate, status: 'final', limit: 1 }),
      db.getRecords({ branch, afterDate: deletedDate }),
    ]);
  }
  const priorFinalRecords = priorCandidates
    .filter((r) => r.date < deletedDate && r.status !== 'draft')
    .sort((a, b) => b.date.localeCompare(a.date));
  const subsequentRecords = afterRecords
    .filter((r) => r.date > deletedDate)
    .sort((a, b) => a.date.localeCompare(b.date));

  if (subsequentRecords.length === 0) return [];

  const updatedRecords: RekapRecord[] = [];
  const startMap = new Map<string, number>();
  if (priorFinalRecords[0]) {
    for (const item of priorFinalRecords[0].stocks) {
      startMap.set(item.name, item.st);
    }
  } else {
    for (const def of TEH_KOTA_ITEMS) {
      startMap.set(def.name, def.defaultSa);
    }
  }

  let currentMap = startMap;
  for (const subRecord of subsequentRecords) {
    let changed = false;
    for (const row of subRecord.stocks) {
      const expectedSa = currentMap.get(row.name);
      if (expectedSa !== undefined && row.sa !== expectedSa) {
        row.sa = expectedSa;
        row.st = calculateStokAkhir(row.sa, row.inQty, row.outQty);
        changed = true;
      }
    }
    if (changed) {
      subRecord.updatedAt = new Date().toISOString();
      updatedRecords.push(subRecord);
    }
    if (subRecord.status === 'draft') {
      break;
    }
    const nextMap = new Map<string, number>();
    for (const row of subRecord.stocks) {
      nextMap.set(row.name, row.st);
    }
    currentMap = nextMap;
  }
  if (updatedRecords.length > 0) {
    await db.upsertRecordsBatch(updatedRecords);
  }
  return updatedRecords;
}

export async function runAutoClosingJob(runOptions: {
  trigger: 'cron' | 'catchup' | 'manual' | 'server_timer';
  actor?: string;
  targetBranch?: Branch;
  targetDate?: string;
  forceIgnoreGula?: boolean;
  now?: Date;
  waitForRecentEditMs?: number;
}): Promise<AutoClosingRunResult> {
  const now = runOptions.now || new Date();
  const wib = getJakartaDateTimeParts(now);
  const lockValue = `lock_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  const acquired = await db.acquireMetaLock('auto_closing_lock', lockValue, 55000);
  if (!acquired) {
    return {
      executed: false,
      skippedReason: 'Proses closing sedang berjalan di instance lain.',
      serverWibTime: `${wib.timeStr} WIB`,
      todayWib: wib.dateStr,
      hourWib: wib.hour,
      closedRecords: [],
      cascadedRecords: [],
      failedLogs: [],
      skippedEmptyCount: 0,
    };
  }

  const closedRecords: RekapRecord[] = [];
  const cascadedRecords: RekapRecord[] = [];
  const failedLogs: ClosingLogEntry[] = [];
  let skippedEmptyCount = 0;

  try {
    const candidateRecords = await db.getRecords({
      ...(runOptions.targetBranch ? { branch: runOptions.targetBranch } : {}),
      date: runOptions.targetDate || wib.dateStr,
      status: 'draft',
    });

    const candidates = candidateRecords
      .filter((r) => {
        if (r.status !== 'draft') return false;
        if (runOptions.targetBranch && r.branch !== runOptions.targetBranch) return false;
        if (runOptions.targetDate) {
          return r.date === runOptions.targetDate;
        }
        return isDraftEligibleForAutoClosing(r, now);
      })
      .sort((a, b) => a.branch.localeCompare(b.branch) || a.date.localeCompare(b.date));

    const waitWindowMs = runOptions.waitForRecentEditMs ?? 2500;
    const isWorkersRuntime = process.env.CLOUDFLARE_WORKERS === '1';
    if (waitWindowMs > 0 && !isWorkersRuntime) {
      const hasVeryRecentEdit = candidates.some((c) => {
        const updatedMs = new Date(c.updatedAt || 0).getTime();
        return Number.isFinite(updatedMs) && now.getTime() - updatedMs >= 0 && now.getTime() - updatedMs <= 3000;
      });
      if (hasVeryRecentEdit) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(waitWindowMs, 3000)));
      }
    }

    for (const candidate of candidates) {
      const latest = await db.getRecordByBranchDate(candidate.branch, candidate.date);
      if (!latest || latest.status !== 'draft') {
        continue;
      }

      const prevLog = await db.getClosingLogByBranchDate(latest.branch, latest.date);
      const attemptCount = (prevLog?.attemptCount || 0) + 1;
      const attemptIso = new Date().toISOString();

      if (!hasMeaningfulDraftContent(latest)) {
        skippedEmptyCount++;
        const skippedEntry: ClosingLogEntry = {
          id: prevLog?.id || `clog_${latest.branch.toLowerCase()}_${latest.date.replace(/-/g, '')}`,
          branch: latest.branch,
          date: latest.date,
          status: 'skipped_empty',
          triggerSource: runOptions.trigger,
          reason: 'Draf kosong tanpa transaksi/stok input diabaikan agar tidak membentuk rekapan final kosong.',
          attemptCount,
          lastAttemptAt: attemptIso,
          recordId: latest.id,
        };
        await db.upsertClosingLog(skippedEntry);
        continue;
      }

      const carryover = await getCarryoverForDate(latest.branch, latest.date);
      if (carryover.previousFinalPending) {
        const failEntry: ClosingLogEntry = {
          id: prevLog?.id || `clog_${latest.branch.toLowerCase()}_${latest.date.replace(/-/g, '')}`,
          branch: latest.branch,
          date: latest.date,
          status: 'pending_review',
          triggerSource: runOptions.trigger,
          reason: `Menunggu finalisasi rekapan tanggal ${carryover.pendingPreviousDate} yang masih berstatus DRAF agar Saldo Awal (SA) tidak keliru.`,
          attemptCount,
          lastAttemptAt: attemptIso,
          recordId: latest.id,
        };
        await db.upsertClosingLog(failEntry);
        failedLogs.push(failEntry);
        continue;
      }

      let normalizedGula = latest.gulaDetail;
      if (latest.gulaDetail) {
        const gCheck = validateGulaDetail(latest.gulaDetail);
        if (!gCheck.valid && !runOptions.forceIgnoreGula) {
          const failEntry: ClosingLogEntry = {
            id: prevLog?.id || `clog_${latest.branch.toLowerCase()}_${latest.date.replace(/-/g, '')}`,
            branch: latest.branch,
            date: latest.date,
            status: 'failed',
            triggerSource: runOptions.trigger,
            reason: gCheck.error || 'Perhitungan gula belum valid untuk closing.',
            attemptCount,
            lastAttemptAt: attemptIso,
            recordId: latest.id,
          };
          await db.upsertClosingLog(failEntry);
          failedLogs.push(failEntry);
          continue;
        }
        const effectiveKemarin = carryover.hasPreviousGula
          ? carryover.gulaKemarin
          : Math.max(0, Number(latest.gulaDetail.gulaKemarin) || 0);
        normalizedGula = {
          gulaAmbil: Math.max(0, Number(latest.gulaDetail.gulaAmbil) || 0),
          gulaKemarin: effectiveKemarin,
          sisaGula: Math.max(0, Number(latest.gulaDetail.sisaGula) || 0),
          gulaCair: Math.max(0, Number(latest.gulaDetail.gulaCair) || 0),
          habisGula: calculateHabisGula(
            latest.gulaDetail.gulaAmbil,
            effectiveKemarin,
            latest.gulaDetail.sisaGula,
            latest.gulaDetail.gulaCair
          ),
        };
      } else if (carryover.hasPreviousGula) {
        normalizedGula = {
          gulaAmbil: 0,
          gulaKemarin: carryover.gulaKemarin,
          sisaGula: carryover.gulaKemarin,
          gulaCair: 0,
          habisGula: 0,
        };
      }

      const baseRows = createInitialStockRows(carryover.stocks);
      const existingStockMap = new Map((latest.stocks || []).map((s) => [s.name, s]));
      const reconciledStocks = baseRows.map((base) => {
        const row = existingStockMap.get(base.name);
        if (!row) return base;
        const hasProductDetail =
          isProductSoCalculatorItem(row.name) && row.soDetail && typeof row.soDetail === 'object';
        const normalizedSoDetail = hasProductDetail
          ? {
              eceran: Math.max(0, Number(row.soDetail!.eceran) || 0),
              pcs: Math.max(0, Number(row.soDetail!.pcs) || 0),
              calculatedSo: calculateProductEceranPcsSO(row.soDetail!.eceran, row.soDetail!.pcs),
            }
          : undefined;
        const anchoredSa = carryover.hasPrevious
          ? carryover.stocks[row.name] ?? base.sa
          : Number(row.sa) || 0;
        const inQty = Math.max(0, Number(row.inQty) || 0);
        const outQty = Math.max(0, Number(row.outQty) || 0);
        return {
          ...base,
          ...row,
          sa: anchoredSa,
          inQty,
          outQty,
          st: calculateStokAkhir(anchoredSa, inQty, outQty),
          so: normalizedSoDetail ? normalizedSoDetail.calculatedSo : normalizeSoValue(row.so),
          ...(normalizedSoDetail ? { soDetail: normalizedSoDetail } : {}),
        };
      });

      const totalPengeluaran = calculateTotalPengeluaran(latest.expenses || []);
      const qrisNum = Number(latest.qris) || 0;
      const omsetAkhir =
        latest.omsetAkhir !== undefined && latest.omsetAkhir !== null
          ? Number(latest.omsetAkhir) || 0
          : calculateOmsetAkhir(latest.totalOmset || 0, totalPengeluaran, qrisNum);
      const totalOmset = calculateOmsetKotor(totalPengeluaran, qrisNum, omsetAkhir);

      const closedIso = new Date().toISOString();
      const closedWib = getJakartaDateTimeParts(new Date(closedIso));
      const isSystem = runOptions.trigger !== 'manual';
      const actorName = isSystem ? 'Sistem Auto-Closing' : runOptions.actor || 'Owner Teh Kota';
      const closingNote = isSystem
        ? `Ditutup otomatis oleh sistem pada pukul ${closedWib.timeStr.slice(0, 5)} WIB`
        : `Diselesaikan & ditutup manual oleh ${actorName}`;

      const auditEntry: AuditLogEntry = {
        id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        recordId: latest.id,
        entityType: 'rekap',
        branch: latest.branch,
        date: latest.date,
        editedBy: actorName,
        timestamp: closedIso,
        note: closingNote,
        changes: [
          {
            field: 'status',
            label: 'Closing Rekapan',
            before: 'DRAF',
            after: isSystem
              ? `FINAL (Ditutup otomatis oleh sistem • Omset Rp ${totalOmset.toLocaleString('id-ID')})`
              : `FINAL (Diselesaikan ${actorName} • Omset Rp ${totalOmset.toLocaleString('id-ID')})`,
          },
        ],
      };

      const finalizedRecord: RekapRecord = {
        ...latest,
        status: 'saved',
        closedBySystem: isSystem,
        closedBy: isSystem ? 'system' : actorName,
        autoClosedAt: closedIso,
        closingNote,
        updatedAt: closedIso,
        lastEditedBy: actorName,
        lastEditedAt: closedIso,
        revisionCount: (latest.revisionCount || 0) + 1,
        stocks: reconciledStocks,
        totalPengeluaran,
        qris: qrisNum,
        omsetAkhir,
        totalOmset,
        gulaDetail: normalizedGula,
        auditLogs: [auditEntry, ...(latest.auditLogs || [])],
      };

      await db.upsertRecord(finalizedRecord);
      await db.appendAuditLog(auditEntry);
      closedRecords.push(finalizedRecord);

      const cascaded = await cascadeSubsequentRecords(
        finalizedRecord.branch,
        finalizedRecord.date,
        finalizedRecord.stocks
      );
      cascadedRecords.push(...cascaded);

      const successLog: ClosingLogEntry = {
        id: prevLog?.id || `clog_${finalizedRecord.branch.toLowerCase()}_${finalizedRecord.date.replace(/-/g, '')}`,
        branch: finalizedRecord.branch,
        date: finalizedRecord.date,
        status: 'success',
        triggerSource: runOptions.trigger,
        reason: closingNote,
        attemptCount,
        lastAttemptAt: closedIso,
        resolvedAt: closedIso,
        resolvedBy: actorName,
        recordId: finalizedRecord.id,
      };
      await db.upsertClosingLog(successLog);
    }

    await db.setMeta(
      'last_auto_closing_run',
      JSON.stringify({
        at: new Date().toISOString(),
        wibDate: wib.dateStr,
        wibTime: `${wib.timeStr} WIB`,
        trigger: runOptions.trigger,
        closedCount: closedRecords.length,
        failedCount: failedLogs.length,
      })
    );

    return {
      executed: true,
      serverWibTime: `${wib.timeStr} WIB`,
      todayWib: wib.dateStr,
      hourWib: wib.hour,
      closedRecords,
      cascadedRecords,
      failedLogs,
      skippedEmptyCount,
    };
  } finally {
    await db.releaseMetaLock('auto_closing_lock', lockValue);
  }
}

export async function runAutoClosingCatchupIfNeeded(
  trigger: 'catchup' | 'server_timer' = 'catchup',
  options?: { now?: Date; bypassThrottle?: boolean }
): Promise<AutoClosingRunResult | null> {
  const nowMs = options?.now ? options.now.getTime() : Date.now();
  if (!options?.bypassThrottle && nowMs - lastCatchupCheckMs < 30000) {
    return null;
  }
  if (activeCatchupPromise && !options?.bypassThrottle) {
    return activeCatchupPromise;
  }

  const runTask = async (): Promise<AutoClosingRunResult | null> => {
    lastCatchupCheckMs = nowMs;

    const now = new Date(nowMs);
    const wib = getJakartaDateTimeParts(now);
    if (wib.hour < 22) {
      return null;
    }

    const todayDrafts = await db.getRecords({ date: wib.dateStr, status: 'draft' });
    const eligibleDrafts = todayDrafts.filter(
      (r) => isDraftEligibleForAutoClosing(r, now) && hasMeaningfulDraftContent(r)
    );
    if (eligibleDrafts.length === 0) {
      return null;
    }

    let hasRetryableDraft = false;
    for (const draft of eligibleDrafts) {
      const prevLog = await db.getClosingLogByBranchDate(draft.branch, draft.date);
      if (!prevLog || (prevLog.status !== 'failed' && prevLog.status !== 'pending_review')) {
        hasRetryableDraft = true;
        break;
      }

      const attemptMs = new Date(prevLog.lastAttemptAt || 0).getTime();
      const draftUpdatedMs = new Date(draft.updatedAt || 0).getTime();
      if (!Number.isFinite(attemptMs) || !Number.isFinite(draftUpdatedMs) || draftUpdatedMs > attemptMs) {
        hasRetryableDraft = true;
        break;
      }

      if (prevLog.status === 'pending_review') {
        const updatedPrior = await db.getRecords({
          branch: draft.branch,
          beforeDate: draft.date,
          since: prevLog.lastAttemptAt,
          limit: 1,
        });
        if (updatedPrior.length > 0) {
          hasRetryableDraft = true;
          break;
        }
      }
    }

    if (!hasRetryableDraft) {
      return null;
    }

    return runAutoClosingJob({
      trigger,
      now,
      waitForRecentEditMs: 0,
    });
  };

  activeCatchupPromise = runTask().finally(() => {
    activeCatchupPromise = null;
  });

  return activeCatchupPromise;
}

export async function getClosingStatusSummary(
  branchFilter?: Branch | 'All',
  now: Date = new Date()
): Promise<ClosingStatusResponse> {
  const wib = getJakartaDateTimeParts(now);

  let allRecords: RekapRecord[];
  let recentLogs: ClosingLogEntry[];
  let lastRunRaw: string | null;
  if (isCloudflareWorkersRuntime()) {
    allRecords = await db.getRecords({
      ...(branchFilter && branchFilter !== 'All' ? { branch: branchFilter } : {}),
      status: 'draft',
    });
    recentLogs = await db.getClosingLogs({ branch: branchFilter, limit: 30 });
    lastRunRaw = await db.getMeta('last_auto_closing_run');
  } else {
    [allRecords, recentLogs, lastRunRaw] = await Promise.all([
      db.getRecords({
        ...(branchFilter && branchFilter !== 'All' ? { branch: branchFilter } : {}),
        status: 'draft',
      }),
      db.getClosingLogs({ branch: branchFilter, limit: 30 }),
      db.getMeta('last_auto_closing_run'),
    ]);
  }

  let lastAutoClosingRunAt: string | null = null;
  let lastAutoClosingTrigger: string | null = null;
  if (lastRunRaw) {
    try {
      const parsed = JSON.parse(lastRunRaw);
      lastAutoClosingRunAt = parsed.at || null;
      lastAutoClosingTrigger = parsed.trigger || null;
    } catch {}
  }

  const logByKey = new Map<string, ClosingLogEntry>();
  for (const l of recentLogs) {
    logByKey.set(`${l.branch}_${l.date}`, l);
  }

  const pendingDrafts: PendingDraftAlert[] = [];
  for (const r of allRecords) {
    if (r.status !== 'draft') continue;
    if (!hasMeaningfulDraftContent(r)) continue;
    const isPastDue = r.date < wib.dateStr;
    if (!isPastDue && !isDraftEligibleForAutoClosing(r, now)) continue;

    const log = logByKey.get(`${r.branch}_${r.date}`);
    const closingStatus: PendingDraftAlert['closingStatus'] =
      log?.status === 'failed'
        ? 'failed'
        : log?.status === 'pending_review'
        ? 'pending_review'
        : 'pending_closing';

    pendingDrafts.push({
      id: r.id,
      branch: r.branch,
      date: r.date,
      updatedAt: r.updatedAt,
      createdBy: r.lastEditedBy || r.createdBy,
      reason:
        log?.reason ||
        (r.date < wib.dateStr
          ? 'Rekapan tanggal sebelumnya masih berstatus DRAF dan belum closing final.'
          : 'Waktu closing 22.00 WIB telah lewat, draf menunggu penyelesaian closing.'),
      closingStatus,
      omsetKotor: calculateOmsetKotor(r.totalPengeluaran || 0, r.qris || 0, r.omsetAkhir || 0),
      omsetBersih: Number(r.omsetAkhir) || 0,
    });
  }

  pendingDrafts.sort((a, b) => b.date.localeCompare(a.date));

  return {
    serverWibTime: `${wib.timeStr} WIB`,
    todayWib: wib.dateStr,
    hourWib: wib.hour,
    lastAutoClosingRunAt,
    lastAutoClosingTrigger,
    pendingDrafts,
    recentLogs,
  };
}
