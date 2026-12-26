import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'pg';
import worker from './worker';
import {
  AuditLogEntry,
  Branch,
  BranchTransfer,
  ClosingLogEntry,
  RekapRecord,
} from '../src/types';
import { createInitialStockRows } from '../src/utils/itemsList';
import { calculateStokAkhir, getJakartaDateTimeParts } from '../src/utils/calculations';
import {
  DatabaseUnavailableError,
  db,
  isProductionLike,
  runInRequestScope,
  shouldSkipSchemaBootstrap,
  withDatabaseClient,
} from './db';
import app, { clearAuthUserCache, clearRateLimits, getServerSyncMode } from './app';
import {
  hashPassword,
  LegacyHashUnsupportedInWorkersError,
  PBKDF2_ALGORITHM,
  PBKDF2_ITERATIONS,
  SCRYPT_KEYLEN,
  SCRYPT_OPTIONS,
  signSessionToken,
  signSseTicket,
  verifyPassword,
  verifySessionToken,
  verifySseTicket,
} from './security';

if (!process.env.AUTH_SECRET) {
  process.env.AUTH_SECRET = 'tehkota-test-suite-auth-secret-32chars-minimum-key';
}
import {
  cascadeSubsequentRecords,
  getCarryoverForDate,
  getClosingStatusSummary,
  isDraftEligibleForAutoClosing,
  recalculateBranchChainAfterDelete,
  runAutoClosingCatchupIfNeeded,
  runAutoClosingJob,
} from './closing';

interface MemoryStore {
  records: RekapRecord[];
  auditLogs: AuditLogEntry[];
  closingLogs: ClosingLogEntry[];
  transfers?: BranchTransfer[];
  backups?: any[];
  meta: Record<string, string>;
  locks: Map<string, string>;
  failNextMutation?: boolean;
}

function attachInMemoryDbMock(t: test.TestContext, store: MemoryStore) {
  if (!store.transfers) store.transfers = [];
  if (!store.backups) store.backups = [];

  t.mock.method(
    db,
    'getRecords',
    async (filter?: {
      branch?: string;
      month?: string;
      date?: string;
      startDate?: string;
      endDate?: string;
      beforeDate?: string;
      afterDate?: string;
      status?: 'draft' | 'final';
      since?: string;
      search?: string;
      limit?: number;
    }) => {
      let list = store.records.map((r) => structuredClone(r));
      if (filter?.branch && filter.branch !== 'All') {
        list = list.filter((r) => r.branch === filter.branch);
      }
      if (filter?.month) {
        list = list.filter((r) => r.date.startsWith(filter.month!));
      }
      if (filter?.date) {
        list = list.filter((r) => r.date === filter.date);
      }
      if (filter?.startDate) {
        list = list.filter((r) => r.date >= filter.startDate!);
      }
      if (filter?.endDate) {
        list = list.filter((r) => r.date <= filter.endDate!);
      }
      if (filter?.beforeDate) {
        list = list.filter((r) => r.date < filter.beforeDate!);
      }
      if (filter?.afterDate) {
        list = list.filter((r) => r.date > filter.afterDate!);
      }
      if (filter?.status === 'draft') {
        list = list.filter((r) => r.status === 'draft');
      } else if (filter?.status === 'final') {
        list = list.filter((r) => r.status !== 'draft');
      }
      if (filter?.since) {
        list = list.filter((r) => r.updatedAt > filter.since!);
      }
      if (filter?.search && filter.search.trim()) {
        const q = filter.search.trim().toLowerCase();
        list = list.filter(
          (r) =>
            r.date.toLowerCase().includes(q) ||
            (r.createdBy || '').toLowerCase().includes(q) ||
            (r.notes || '').toLowerCase().includes(q) ||
            (r.catatanGrab || '').toLowerCase().includes(q) ||
            (r.catatanBarang || '').toLowerCase().includes(q)
        );
      }
      list.sort((a, b) => b.date.localeCompare(a.date));
      if (filter?.limit && filter.limit > 0) {
        list = list.slice(0, filter.limit);
      }
      return list;
    }
  );

  t.mock.method(db, 'getRecordById', async (id: string) => {
    const found = store.records.find((r) => r.id === id);
    return found ? structuredClone(found) : undefined;
  });

  t.mock.method(
    db,
    'deleteRecordWithAudit',
    async (id: string, auditFactory: (deleted: RekapRecord) => AuditLogEntry) => {
      const idx = store.records.findIndex((r) => r.id === id);
      if (idx === -1) return null;
      const [deleted] = store.records.splice(idx, 1);
      const auditEntry = auditFactory(structuredClone(deleted));
      store.auditLogs.unshift(structuredClone(auditEntry));
      return {
        deleted: structuredClone(deleted),
        auditEntry: structuredClone(auditEntry),
        remainingCount: store.records.length,
      };
    }
  );

  t.mock.method(db, 'getRecordByBranchDate', async (branch: Branch, date: string) => {
    const found = store.records.find((r) => r.branch === branch && r.date === date);
    return found ? structuredClone(found) : undefined;
  });

  t.mock.method(db, 'getRecordsByBranchDates', async (items: Array<{ branch: Branch; date: string }>) => {
    const pairSet = new Set(items.map((i) => `${i.branch}:::${i.date}`));
    return store.records
      .filter((r) => pairSet.has(`${r.branch}:::${r.date}`))
      .map((r) => structuredClone(r));
  });

  t.mock.method(db, 'upsertRecord', async (record: RekapRecord) => {
    const clone = structuredClone(record);
    const idx = store.records.findIndex(
      (r) => r.id === clone.id || (r.branch === clone.branch && r.date === clone.date)
    );
    if (idx >= 0) store.records[idx] = clone;
    else store.records.push(clone);
    return clone;
  });

  t.mock.method(db, 'upsertRecordsBatch', async (records: RekapRecord[]) => {
    for (const record of records) {
      const clone = structuredClone(record);
      const idx = store.records.findIndex(
        (r) => r.id === clone.id || (r.branch === clone.branch && r.date === clone.date)
      );
      if (idx >= 0) store.records[idx] = clone;
      else store.records.push(clone);
    }
    return records;
  });

  t.mock.method(db, 'appendAuditLog', async (entry: AuditLogEntry) => {
    store.auditLogs.unshift(structuredClone(entry));
    return entry;
  });

  t.mock.method(db, 'appendAuditLogsBatch', async (entries: AuditLogEntry[]) => {
    for (const entry of entries) {
      store.auditLogs.unshift(structuredClone(entry));
    }
    return entries;
  });

  t.mock.method(db, 'acquireMetaLock', async (key: string, lockValue: string) => {
    if (store.locks.has(key)) return false;
    store.locks.set(key, lockValue);
    return true;
  });

  t.mock.method(db, 'releaseMetaLock', async (key: string, lockValue: string) => {
    if (store.locks.get(key) === lockValue) {
      store.locks.delete(key);
    }
  });

  t.mock.method(db, 'getMeta', async (key: string) => store.meta[key] ?? null);
  t.mock.method(db, 'setMeta', async (key: string, value: string) => {
    store.meta[key] = value;
  });
  t.mock.method(db, 'getHealthCounts', async () => ({
    recordsCount: store.records.length,
    transfersCount: (store.transfers || []).length,
    usersCount: 3,
  }));

  t.mock.method(db, 'getClosingLogs', async (filter?: { branch?: string; limit?: number }) => {
    let list = store.closingLogs.map((l) => structuredClone(l));
    if (filter?.branch && filter.branch !== 'All') {
      list = list.filter((l) => l.branch === filter.branch);
    }
    return list.slice(0, filter?.limit || 50);
  });

  t.mock.method(db, 'getClosingLogByBranchDate', async (branch: Branch, date: string) => {
    const found = store.closingLogs.find((l) => l.branch === branch && l.date === date);
    return found ? structuredClone(found) : undefined;
  });

  t.mock.method(db, 'upsertClosingLog', async (entry: ClosingLogEntry) => {
    const clone = structuredClone(entry);
    const idx = store.closingLogs.findIndex(
      (l) => l.branch === clone.branch && l.date === clone.date
    );
    if (idx >= 0) store.closingLogs[idx] = clone;
    else store.closingLogs.unshift(clone);
    return clone;
  });

  t.mock.method(
    db,
    'getAuditLogs',
    async (filter?: {
      branch?: string;
      recordId?: string;
      since?: string;
      includeGlobal?: boolean;
      limit?: number;
    }) => {
      let list = store.auditLogs.map((l) => structuredClone(l));
      if (filter?.branch && filter.branch !== 'All') {
        list = list.filter(
          (l) => l.branch === filter.branch || (filter.includeGlobal && l.branch === 'All')
        );
      }
      if (filter?.recordId) {
        list = list.filter((l) => l.recordId === filter.recordId);
      }
      if (filter?.since) {
        list = list.filter((l) => l.timestamp > filter.since!);
      }
      list.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      return list.slice(0, filter?.limit || 100);
    }
  );

  t.mock.method(
    db,
    'getTransfers',
    async (filter?: {
      branch?: string;
      status?: string;
      startDate?: string;
      endDate?: string;
      since?: string;
      search?: string;
      limit?: number;
    }) => {
      let list = (store.transfers || []).map((tr) => structuredClone(tr));
      if (filter?.branch && filter.branch !== 'All') {
        list = list.filter(
          (tr) => tr.senderBranch === filter.branch || tr.receiverBranch === filter.branch
        );
      }
      if (filter?.status && filter.status !== 'All') {
        list = list.filter((tr) => tr.status === filter.status);
      }
      if (filter?.startDate) {
        list = list.filter((tr) => tr.date >= filter.startDate!);
      }
      if (filter?.endDate) {
        list = list.filter((tr) => tr.date <= filter.endDate!);
      }
      if (filter?.since) {
        list = list.filter((tr) => tr.updatedAt > filter.since!);
      }
      if (filter?.search && filter.search.trim()) {
        const q = filter.search.trim().toLowerCase();
        list = list.filter(
          (tr) =>
            tr.transferNumber.toLowerCase().includes(q) ||
            (tr.senderName || '').toLowerCase().includes(q) ||
            (tr.receiverName || '').toLowerCase().includes(q) ||
            (tr.notes || '').toLowerCase().includes(q) ||
            tr.items.some((i) => i.itemName.toLowerCase().includes(q))
        );
      }
      list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      if (filter?.limit && filter.limit > 0) {
        list = list.slice(0, filter.limit);
      }
      return list;
    }
  );

  t.mock.method(db, 'getTransferById', async (id: string) => {
    const found = (store.transfers || []).find((t) => t.id === id);
    return found ? structuredClone(found) : undefined;
  });

  t.mock.method(db, 'countTransfersByDate', async (date: string) => {
    return (store.transfers || []).filter((t) => t.date === date).length;
  });

  t.mock.method(db, 'upsertTransfer', async (transfer: BranchTransfer) => {
    if (!store.transfers) store.transfers = [];
    const clone = structuredClone(transfer);
    const idx = store.transfers.findIndex((t) => t.id === clone.id);
    if (idx >= 0) store.transfers[idx] = clone;
    else store.transfers.unshift(clone);
    return clone;
  });

  t.mock.method(db, 'executeTransferCreateAtomic', async (params: any) => {
    if (store.failNextMutation) {
      throw new Error('Simulated database failure during transfer creation');
    }
    if (!store.transfers) store.transfers = [];
    const { transfer, cleanItems, operatorName, getCarryover } = params;

    const existingTr = store.transfers.find((t) => t.id === transfer.id);
    if (existingTr) {
      const senderRec = store.records.find((r) => r.branch === transfer.senderBranch && r.date === transfer.date);
      return { transfer: structuredClone(existingTr), senderRecord: senderRec ? structuredClone(senderRec) : undefined, isDuplicate: true };
    }

    const recentSameTr = store.transfers.find(
      (t) =>
        t.senderBranch === transfer.senderBranch &&
        t.receiverBranch === transfer.receiverBranch &&
        t.date === transfer.date &&
        t.status === 'Menunggu Diterima' &&
        new Date(t.updatedAt || t.createdAt).getTime() >= Date.now() - 15_000 &&
        t.items.length === cleanItems.length &&
        t.items.every(
          (ci: any, idx: number) => ci.itemName === cleanItems[idx]?.itemName && ci.sentQty === cleanItems[idx]?.sentQty
        )
    );
    if (recentSameTr) {
      const senderRec = store.records.find((r) => r.branch === transfer.senderBranch && r.date === transfer.date);
      return { transfer: structuredClone(recentSameTr), senderRecord: senderRec ? structuredClone(senderRec) : undefined, isDuplicate: true };
    }

    const snapRecords = structuredClone(store.records);
    const snapTransfers = structuredClone(store.transfers);
    const snapAuditLogs = structuredClone(store.auditLogs);

    try {
      let senderRecord = store.records.find((r) => r.branch === transfer.senderBranch && r.date === transfer.date);
      if (!senderRecord) {
        const carryover = getCarryover ? await getCarryover(transfer.senderBranch, transfer.date) : { stocks: {} };
        senderRecord = {
          id: `rek_${transfer.senderBranch.toLowerCase()}_${transfer.date.replace(/-/g, '')}`,
          branch: transfer.senderBranch,
          date: transfer.date,
          timeStr: '10:00:00',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          createdBy: operatorName,
          status: 'draft',
          stocks: createInitialStockRows(carryover.stocks),
          expenses: [],
          totalOmset: 0,
          totalPengeluaran: 0,
          qris: 0,
          omsetAkhir: 0,
          notes: '',
          revisionCount: 0,
          auditLogs: [],
        };
        store.records.push(senderRecord);
      }

      const { applyStockMutationToRecord } = await import('./db');
      const { record: updatedRecord, auditEntry } = applyStockMutationToRecord(senderRecord, {
        items: cleanItems,
        direction: 'out',
        useActualQty: false,
        operatorName,
        transferNumber: transfer.transferNumber,
      });

      const rIdx = store.records.findIndex((r) => r.id === updatedRecord.id);
      if (rIdx >= 0) store.records[rIdx] = updatedRecord;
      else store.records.push(updatedRecord);

      store.auditLogs.unshift(auditEntry);
      store.transfers.unshift(structuredClone(transfer));

      return { transfer: structuredClone(transfer), senderRecord: structuredClone(updatedRecord), isDuplicate: false };
    } catch (err) {
      store.records = snapRecords;
      store.transfers = snapTransfers;
      store.auditLogs = snapAuditLogs;
      throw err;
    }
  });

  t.mock.method(db, 'executeTransferConfirmAtomic', async (params: any) => {
    if (store.failNextMutation) {
      throw new Error('Simulated database failure during transfer confirmation');
    }
    if (!store.transfers) store.transfers = [];
    const { transferId, receiverName, confirmedBy, confirmationNote, submittedItems, getCarryover } = params;
    const transfer = store.transfers.find((t) => t.id === transferId) || (await db.getTransferById(transferId));
    if (!transfer) {
      const err = new Error('Catatan pengiriman tidak ditemukan');
      (err as any).statusCode = 404;
      throw err;
    }

    const now = new Date().toISOString();
    const confirmDate = transfer.date;

    if (transfer.status === 'Diterima' || transfer.status === 'Ada Selisih' || transfer.stockAppliedToReceiver) {
      const receiverRec = store.records.find((r) => r.branch === transfer.receiverBranch && r.date === transfer.date);
      return { transfer: structuredClone(transfer), receiverRecord: receiverRec ? structuredClone(receiverRec) : undefined, isAlreadyConfirmed: true };
    }
    if (transfer.status !== 'Menunggu Diterima') {
      const err = new Error(`Pengiriman sudah diproses sebelumnya (Status: ${transfer.status}).`);
      (err as any).statusCode = 409;
      throw err;
    }

    const snapRecords = structuredClone(store.records);
    const snapTransfers = structuredClone(store.transfers);
    const snapAuditLogs = structuredClone(store.auditLogs);

    try {
      let hasDiscrepancy = false;
      const confirmedItems = transfer.items.map((orig) => {
        const submitted = Array.isArray(submittedItems)
          ? submittedItems.find((i: any) => i.id === orig.id || i.itemName === orig.itemName)
          : null;
        const actualQty =
          submitted && submitted.actualQty !== undefined
            ? Math.max(0, Math.round(Number(submitted.actualQty) * 100) / 100)
            : orig.sentQty;
        const discrepancy = Math.round((actualQty - orig.sentQty) * 100) / 100;
        if (discrepancy !== 0) hasDiscrepancy = true;
        return {
          ...orig,
          actualQty,
          discrepancy,
          note: submitted?.note ? String(submitted.note).trim() : orig.note,
        };
      });

      const stockTargetDate = confirmDate >= transfer.date ? confirmDate : transfer.date;
      let receiverRecord = store.records.find((r) => r.branch === transfer.receiverBranch && r.date === stockTargetDate);
      if (!receiverRecord) {
        const carryover = getCarryover ? await getCarryover(transfer.receiverBranch, stockTargetDate) : { stocks: {} };
        receiverRecord = {
          id: `rek_${transfer.receiverBranch.toLowerCase()}_${stockTargetDate.replace(/-/g, '')}`,
          branch: transfer.receiverBranch,
          date: stockTargetDate,
          timeStr: '10:00:00',
          createdAt: now,
          updatedAt: now,
          createdBy: `${receiverName} (${confirmedBy})`,
          status: 'draft',
          stocks: createInitialStockRows(carryover.stocks),
          expenses: [],
          totalOmset: 0,
          totalPengeluaran: 0,
          qris: 0,
          omsetAkhir: 0,
          notes: '',
          revisionCount: 0,
          auditLogs: [],
        };
        store.records.push(receiverRecord);
      }

      const { applyStockMutationToRecord } = await import('./db');
      const { record: updatedRecord, auditEntry: recordAudit } = applyStockMutationToRecord(receiverRecord, {
        items: confirmedItems,
        direction: 'in',
        useActualQty: true,
        operatorName: `${receiverName} (${confirmedBy})`,
        transferNumber: transfer.transferNumber,
      });

      const newStatus = hasDiscrepancy ? 'Ada Selisih' : 'Diterima';
      const confirmAudit: AuditLogEntry = {
        id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        recordId: transfer.transferNumber,
        entityType: 'transfer',
        branch: transfer.receiverBranch,
        date: stockTargetDate,
        editedBy: `${receiverName} (${confirmedBy})`,
        timestamp: now,
        note: confirmationNote || `Konfirmasi penerimaan status: ${newStatus}`,
        changes: confirmedItems.map((ci) => ({
          field: ci.itemName,
          label: ci.itemName,
          before: `Kirim ${ci.sentQty} ${ci.unit}`,
          after: `Terima ${ci.actualQty} ${ci.unit}${ci.discrepancy ? ` (Selisih ${ci.discrepancy})` : ''}`,
        })),
      };

      const updatedTransfer: BranchTransfer = {
        ...transfer,
        items: confirmedItems,
        receiverName,
        status: newStatus,
        confirmedBy,
        confirmedAt: now,
        confirmationNote: String(confirmationNote || '').trim(),
        updatedAt: now,
        stockAppliedToReceiver: true,
        auditLogs: [confirmAudit, ...(transfer.auditLogs || [])],
      };

      const rIdx = store.records.findIndex((r) => r.id === updatedRecord.id);
      if (rIdx >= 0) store.records[rIdx] = updatedRecord;
      else store.records.push(updatedRecord);

      store.auditLogs.unshift(recordAudit, confirmAudit);
      const tIdx = store.transfers.findIndex((t) => t.id === updatedTransfer.id);
      if (tIdx >= 0) store.transfers[tIdx] = updatedTransfer;
      else store.transfers.unshift(updatedTransfer);

      return { transfer: structuredClone(updatedTransfer), receiverRecord: structuredClone(updatedRecord), isAlreadyConfirmed: false };
    } catch (err) {
      store.records = snapRecords;
      store.transfers = snapTransfers;
      store.auditLogs = snapAuditLogs;
      throw err;
    }
  });

  t.mock.method(db, 'executeTransferCancelAtomic', async (params: any) => {
    if (store.failNextMutation) {
      throw new Error('Simulated database failure during transfer cancellation');
    }
    if (!store.transfers) store.transfers = [];
    const { transferId, reason, cancelledBy, isAdmin, userBranch } = params;
    const transfer = store.transfers.find((t) => t.id === transferId) || (await db.getTransferById(transferId));
    if (!transfer) {
      const err = new Error('Catatan pengiriman tidak ditemukan');
      (err as any).statusCode = 404;
      throw err;
    }
    if (transfer.status === 'Dibatalkan') {
      return { transfer: structuredClone(transfer), isAlreadyCancelled: true };
    }
    if (transfer.status !== 'Menunggu Diterima' && !isAdmin) {
      const err = new Error('Pengiriman yang sudah dikonfirmasi hanya dapat dibatalkan/dikoreksi oleh Owner.');
      (err as any).statusCode = 403;
      throw err;
    }
    if (!isAdmin && userBranch !== transfer.senderBranch) {
      const err = new Error('Hanya cabang pengirim atau Owner yang dapat membatalkan.');
      (err as any).statusCode = 403;
      throw err;
    }

    const snapRecords = structuredClone(store.records);
    const snapTransfers = structuredClone(store.transfers);
    const snapAuditLogs = structuredClone(store.auditLogs);

    try {
      const { applyStockMutationToRecord, formatDateJakarta } = await import('./db');
      let updatedSenderRecord: RekapRecord | undefined;
      let updatedReceiverRecord: RekapRecord | undefined;
      const now = new Date().toISOString();

      if (transfer.stockAppliedToSender) {
        const senderRec = store.records.find((r) => r.branch === transfer.senderBranch && r.date === transfer.date);
        if (senderRec) {
          const { record, auditEntry } = applyStockMutationToRecord(senderRec, {
            items: transfer.items,
            direction: 'out',
            useActualQty: false,
            reverse: true,
            operatorName: cancelledBy,
            transferNumber: transfer.transferNumber,
          });
          updatedSenderRecord = record;
          const sIdx = store.records.findIndex((r) => r.id === record.id);
          if (sIdx >= 0) store.records[sIdx] = record;
          store.auditLogs.unshift(auditEntry);
        }
      }

      if (transfer.stockAppliedToReceiver) {
        const confirmDate =
          transfer.confirmedAt && !Number.isNaN(new Date(transfer.confirmedAt).getTime())
            ? formatDateJakarta(new Date(transfer.confirmedAt))
            : transfer.date;
        const targetReceiverDate = confirmDate >= transfer.date ? confirmDate : transfer.date;
        const receiverRec = store.records.find((r) => r.branch === transfer.receiverBranch && r.date === targetReceiverDate);
        if (receiverRec) {
          const { record, auditEntry } = applyStockMutationToRecord(receiverRec, {
            items: transfer.items,
            direction: 'in',
            useActualQty: true,
            reverse: true,
            operatorName: cancelledBy,
            transferNumber: transfer.transferNumber,
          });
          updatedReceiverRecord = record;
          const rIdx = store.records.findIndex((r) => r.id === record.id);
          if (rIdx >= 0) store.records[rIdx] = record;
          store.auditLogs.unshift(auditEntry);
        }
      }

      const cancelAudit: AuditLogEntry = {
        id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        recordId: transfer.transferNumber,
        entityType: 'transfer',
        branch: transfer.senderBranch,
        date: transfer.date,
        editedBy: cancelledBy,
        timestamp: now,
        note: `Pembatalan pengiriman: ${reason}`,
        changes: [
          {
            field: 'status',
            label: 'Status Pengiriman',
            before: transfer.status,
            after: 'Dibatalkan (stok dikembalikan)',
          },
        ],
      };

      const updated: BranchTransfer = {
        ...transfer,
        status: 'Dibatalkan',
        cancelledBy,
        cancelledAt: now,
        cancelReason: String(reason),
        stockAppliedToSender: false,
        stockAppliedToReceiver: false,
        updatedAt: now,
        auditLogs: [cancelAudit, ...(transfer.auditLogs || [])],
      };

      const tIdx = store.transfers.findIndex((t) => t.id === updated.id);
      if (tIdx >= 0) store.transfers[tIdx] = updated;
      store.auditLogs.unshift(cancelAudit);

      return {
        transfer: structuredClone(updated),
        senderRecord: updatedSenderRecord ? structuredClone(updatedSenderRecord) : undefined,
        receiverRecord: updatedReceiverRecord ? structuredClone(updatedReceiverRecord) : undefined,
        isAlreadyCancelled: false,
      };
    } catch (err) {
      store.records = snapRecords;
      store.transfers = snapTransfers;
      store.auditLogs = snapAuditLogs;
      throw err;
    }
  });

  t.mock.method(db, 'getBackupById', async (id: string) => {
    const found = (store.backups || []).find((b: any) => b.id === id);
    return found ? structuredClone(found) : undefined;
  });

  t.mock.method(db, 'listBackups', async () => {
    return (store.backups || []).map((b: any) => ({
      id: b.id,
      createdAt: b.createdAt,
      createdBy: b.createdBy,
      note: b.note,
      recordsCount: b.recordsCount,
      transfersCount: b.transfersCount,
      usersCount: b.usersCount,
    }));
  });

  t.mock.method(db, 'createBackup', async (createdBy: string, note: string) => {
    if (!store.backups) store.backups = [];
    const id = `backup_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();
    const newBackup: any = {
      id,
      createdAt: now,
      createdBy,
      note,
      recordsCount: store.records.length,
      transfersCount: (store.transfers || []).length,
      usersCount: 3,
      snapshot: {
        records: structuredClone(store.records),
        transfers: structuredClone(store.transfers || []),
        auditLogs: structuredClone(store.auditLogs),
        users: [
          { id: 'usr_owner', username: 'owner', name: 'Owner Teh Kota', role: 'admin', branch: 'All', active: true },
          { id: 'usr_sompok', username: 'kasir_sompok', name: 'Kasir Sompok', role: 'kasir', branch: 'Sompok', active: true },
          { id: 'usr_suyudono', username: 'kasir_suyudono', name: 'Kasir Suyudono', role: 'kasir', branch: 'Suyudono', active: true },
        ],
      },
    };
    store.backups.unshift(newBackup);
    if (store.backups.length > 25) {
      store.backups = store.backups.slice(0, 25);
    }
    return {
      id: newBackup.id,
      createdAt: newBackup.createdAt,
      createdBy: newBackup.createdBy,
      note: newBackup.note,
      recordsCount: newBackup.recordsCount,
      transfersCount: newBackup.transfersCount,
      usersCount: newBackup.usersCount,
    };
  });

  t.mock.method(db, 'restoreBackup', async (id: string, restoredBy?: string, preloadedSnapshot?: any) => {
    const found = (store.backups || []).find((b: any) => b.id === id);
    const snap = found?.snapshot || preloadedSnapshot;
    if (!snap) return null;

    const prevRecords = structuredClone(store.records);
    const prevTransfers = structuredClone(store.transfers || []);
    const prevAuditLogs = structuredClone(store.auditLogs);

    try {
      store.records = structuredClone(snap.records || []);
      if (store.failNextMutation) {
        throw new Error('Simulated database failure during restore');
      }
      store.transfers = structuredClone(snap.transfers || []);
      store.auditLogs.unshift({
        id: `audit_restore_${Date.now()}`,
        recordId: id,
        entityType: 'backup',
        branch: 'All',
        date: new Date().toISOString().slice(0, 10),
        editedBy: restoredBy || 'Owner Teh Kota',
        timestamp: new Date().toISOString(),
        note: `Restore database dari snapshot ${id}`,
        changes: [
          {
            field: 'restore',
            label: 'Restore Database',
            before: 'Data sebelumnya',
            after: `${store.records.length} rekapan, ${(store.transfers || []).length} pengiriman dipulihkan`,
          },
        ],
      });
      return {
        restoredRecords: store.records.length,
        restoredTransfers: (store.transfers || []).length,
      };
    } catch (err) {
      store.records = prevRecords;
      store.transfers = prevTransfers;
      store.auditLogs = prevAuditLogs;
      throw err;
    }
  });

  t.mock.method(db, 'getUsers', async () => [
    { id: 'usr_owner', username: 'owner', passwordHash: 'secret_hash', name: 'Owner', email: 'owner@test.com', role: 'admin', branch: 'All', active: true },
  ]);

  t.mock.method(
    db,
    'getSyncWatermark',
    async (filter?: { branch?: string; transferBranch?: string; auditBranch?: string }) => {
      const recSource =
        filter?.branch && filter.branch !== 'All'
          ? store.records.filter((r) => r.branch === filter.branch)
          : store.records;
      const trSource =
        filter?.transferBranch && filter.transferBranch !== 'All'
          ? (store.transfers || []).filter(
              (tr) =>
                tr.senderBranch === filter.transferBranch ||
                tr.receiverBranch === filter.transferBranch
            )
          : (store.transfers || []);
      const auSource =
        filter?.auditBranch && filter.auditBranch !== 'All'
          ? store.auditLogs.filter((l) => l.branch === filter.auditBranch || l.branch === 'All')
          : store.auditLogs;

      const maxTs = (items: Array<string | undefined>): string | null => {
        let bestMs = -Infinity;
        let bestIso: string | null = null;
        for (const ts of items) {
          if (!ts) continue;
          const ms = new Date(ts).getTime();
          if (!Number.isNaN(ms) && ms > bestMs) {
            bestMs = ms;
            bestIso = new Date(ms).toISOString();
          }
        }
        return bestIso;
      };

      return {
        maxRecordAt: maxTs(recSource.map((r) => r.updatedAt || r.createdAt)),
        maxTransferAt: maxTs(trSource.map((tr) => tr.updatedAt || tr.createdAt)),
        maxAuditAt: maxTs(auSource.map((l) => l.timestamp)),
      };
    }
  );
}

function makeRecord(overrides: Partial<RekapRecord> = {}): RekapRecord {
  const branch = overrides.branch || 'Sompok';
  const date = overrides.date || '2026-12-13';
  const stocks = overrides.stocks || createInitialStockRows({ CUP: 100, LEMON: 20 });
  return {
    id: `rek_${branch.toLowerCase()}_${date.replace(/-/g, '')}`,
    branch,
    date,
    timeStr: '15:00:00',
    createdAt: '2026-12-13T08:00:00.000Z',
    updatedAt: '2026-12-13T08:00:00.000Z',
    createdBy: `Kasir ${branch}`,
    status: 'draft',
    stocks,
    expenses: [{ id: 'exp_1', name: 'Es Batu', amount: 25000 }],
    totalOmset: 625000,
    totalPengeluaran: 25000,
    qris: 100000,
    omsetAkhir: 500000,
    gulaDetail: {
      gulaAmbil: 10,
      gulaKemarin: 4,
      sisaGula: 3,
      gulaCair: 1,
      habisGula: 10,
    },
    catatanGrab: '',
    catatanBarang: '',
    notes: '',
    auditLogs: [],
    ...overrides,
  };
}

test('isDraftEligibleForAutoClosing menghormati zona waktu Asia/Jakarta 22.00 WIB dan hanya memilih tanggal hari ini', () => {
  // 2026-12-13 21:59:59 WIB = 14:59:59 UTC -> BELUM saatnya closing
  const before2200 = new Date('2026-12-13T14:59:59.000Z');
  assert.equal(getJakartaDateTimeParts(before2200).hour, 21);
  assert.equal(isDraftEligibleForAutoClosing({ status: 'draft', date: '2026-12-13' }, before2200), false);

  // 2026-12-13 22:00:00 WIB = 15:00:00 UTC -> SUDAH saatnya closing hari ini
  const at2200 = new Date('2026-12-13T15:00:00.000Z');
  assert.equal(getJakartaDateTimeParts(at2200).hour, 22);
  assert.equal(isDraftEligibleForAutoClosing({ status: 'draft', date: '2026-12-13' }, at2200), true);

  // Draf tanggal lampau TIDAK ditutup otomatis oleh cron; harus ditinjau & diselesaikan Owner
  assert.equal(isDraftEligibleForAutoClosing({ status: 'draft', date: '2026-12-12' }, before2200), false);
  assert.equal(isDraftEligibleForAutoClosing({ status: 'draft', date: '2026-12-12' }, at2200), false);

  // Draf tanggal masa depan TIDAK PERNAH ditutup otomatis
  assert.equal(isDraftEligibleForAutoClosing({ status: 'draft', date: '2026-12-14' }, at2200), false);

  // Rekapan final tidak perlu closing
  assert.equal(isDraftEligibleForAutoClosing({ status: 'saved', date: '2026-12-13' }, at2200), false);
});

test('runAutoClosingJob hanya memfinalisasi tanggal hari ini per cabang dan tetap menampilkan draf lampau ke Owner', async (t) => {
  const store: MemoryStore = {
    records: [
      makeRecord({ id: 'rek_sompok_20261213', branch: 'Sompok', date: '2026-12-13', status: 'draft' }),
      makeRecord({ id: 'rek_suyudono_20261212', branch: 'Suyudono', date: '2026-12-12', status: 'draft' }),
    ],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const at2205Wib = new Date('2026-12-13T15:05:00.000Z');
  const cronRes = await runAutoClosingJob({
    trigger: 'cron',
    now: at2205Wib,
    waitForRecentEditMs: 0,
  });

  // Hanya hari ini (Sompok 2026-12-13) yang ditutup otomatis
  assert.equal(cronRes.closedRecords.length, 1);
  assert.equal(cronRes.closedRecords[0].branch, 'Sompok');
  assert.equal(cronRes.closedRecords[0].date, '2026-12-13');
  assert.equal(store.records.find((r) => r.id === 'rek_sompok_20261213')?.status, 'saved');
  // Draf tanggal lampau Suyudono 2026-12-12 tetap berstatus draft & tidak hilang
  assert.equal(store.records.find((r) => r.id === 'rek_suyudono_20261212')?.status, 'draft');

  // Tetap muncul pada pendingDrafts agar Owner dapat meninjau & menyelesaikan
  const summary = await getClosingStatusSummary('All', at2205Wib);
  assert.equal(
    summary.pendingDrafts.some((p) => p.branch === 'Suyudono' && p.date === '2026-12-12'),
    true
  );

  // Owner dapat menyelesaikan secara manual untuk cabang & tanggal spesifik tersebut
  const manualRes = await runAutoClosingJob({
    trigger: 'manual',
    actor: 'Owner Teh Kota',
    targetBranch: 'Suyudono',
    targetDate: '2026-12-12',
    now: at2205Wib,
    waitForRecentEditMs: 0,
  });
  assert.equal(manualRes.closedRecords.length, 1);
  assert.equal(store.records.find((r) => r.id === 'rek_suyudono_20261212')?.status, 'saved');
  assert.equal(store.records.length, 2);
});

test('runAutoClosingJob memfinalisasi draf valid pukul 22.00 WIB, menandai sistem, dan bersifat idempoten', async (t) => {
  const stocks = createInitialStockRows({ CUP: 150 });
  const cup = stocks.find((s) => s.name === 'CUP')!;
  cup.inQty = 50;
  cup.outQty = 80;
  cup.st = calculateStokAkhir(cup.sa, cup.inQty, cup.outQty); // 120
  cup.so = 120;

  const store: MemoryStore = {
    records: [makeRecord({ branch: 'Sompok', date: '2026-12-13', status: 'draft', stocks })],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const at2200Wib = new Date('2026-12-13T15:00:05.000Z'); // 22:00:05 WIB
  const firstRun = await runAutoClosingJob({
    trigger: 'cron',
    now: at2200Wib,
    waitForRecentEditMs: 0,
  });

  assert.equal(firstRun.executed, true);
  assert.equal(firstRun.closedRecords.length, 1);
  assert.equal(firstRun.failedLogs.length, 0);
  assert.equal(firstRun.closedRecords[0].status, 'saved');
  assert.equal(firstRun.closedRecords[0].closedBySystem, true);
  assert.equal(firstRun.closedRecords[0].closedBy, 'system');
  assert.match(firstRun.closedRecords[0].closingNote || '', /Ditutup otomatis oleh sistem/);
  assert.equal(store.records[0].status, 'saved');
  assert.equal(store.closingLogs[0].status, 'success');

  // Idempotent second run -> must NOT create duplicates or re-close
  const secondRun = await runAutoClosingJob({
    trigger: 'cron',
    now: at2200Wib,
    waitForRecentEditMs: 0,
  });
  assert.equal(secondRun.closedRecords.length, 0);
  assert.equal(store.records.length, 1);
});

test('runAutoClosingJob mengabaikan draf kosong dan menahan draf gula invalid sambil mencatat log gagal', async (t) => {
  const emptyStocks = createInitialStockRows({ CUP: 100 });
  const emptyDraft = makeRecord({
    id: 'rek_sompok_20261213',
    branch: 'Sompok',
    date: '2026-12-13',
    status: 'draft',
    stocks: emptyStocks,
    expenses: [],
    totalOmset: 0,
    totalPengeluaran: 0,
    qris: 0,
    omsetAkhir: 0,
    gulaDetail: { gulaAmbil: 0, gulaKemarin: 0, sisaGula: 0, gulaCair: 0, habisGula: 0 },
  });

  const invalidGulaDraft = makeRecord({
    id: 'rek_suyudono_20261213',
    branch: 'Suyudono',
    date: '2026-12-13',
    status: 'draft',
    gulaDetail: {
      gulaAmbil: 2,
      gulaKemarin: 2,
      sisaGula: 8, // 2 + 2 - 8 - 1 = -5 (invalid!)
      gulaCair: 1,
      habisGula: -5,
    },
  });

  const store: MemoryStore = {
    records: [emptyDraft, invalidGulaDraft],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const at2205Wib = new Date('2026-12-13T15:05:00.000Z');
  const res = await runAutoClosingJob({
    trigger: 'cron',
    now: at2205Wib,
    waitForRecentEditMs: 0,
  });

  assert.equal(res.closedRecords.length, 0);
  assert.equal(res.skippedEmptyCount, 1);
  assert.equal(res.failedLogs.length, 1);
  assert.equal(res.failedLogs[0].branch, 'Suyudono');
  assert.equal(res.failedLogs[0].status, 'failed');
  // Data draf gagal TIDAK dihapus dan tetap berstatus draft agar bisa diperbaiki kasir
  assert.equal(store.records.find((r) => r.branch === 'Suyudono')?.status, 'draft');

  // getClosingStatusSummary menampilkan draf Suyudono di pendingDrafts, sedangkan draf kosong Sompok tidak muncul
  const summary = await getClosingStatusSummary('All', at2205Wib);
  assert.equal(summary.pendingDrafts.some((p) => p.branch === 'Suyudono' && p.closingStatus === 'failed'), true);
  assert.equal(summary.pendingDrafts.some((p) => p.branch === 'Sompok'), false);
});

import { computeLocalDashboardStats, computeLocalMonthlyReport } from '../src/utils/storage';

test('getCarryoverForDate mengabaikan draf belum final dan menandai previousFinalPending', async (t) => {
  const finalDay1Stocks = createInitialStockRows();
  finalDay1Stocks.find((s) => s.name === 'CUP')!.st = 180;

  const draftDay2Stocks = createInitialStockRows({ CUP: 180 });
  const draftDay2Cup = draftDay2Stocks.find((s) => s.name === 'CUP')!;
  draftDay2Cup.outQty = 50;
  draftDay2Cup.st = 130;

  const store: MemoryStore = {
    records: [
      makeRecord({
        branch: 'Sompok',
        date: '2026-12-11',
        status: 'saved',
        stocks: finalDay1Stocks,
        gulaDetail: { gulaAmbil: 10, gulaKemarin: 0, sisaGula: 5, gulaCair: 2, habisGula: 3 },
      }),
      makeRecord({
        branch: 'Sompok',
        date: '2026-12-12',
        status: 'draft', // belum final!
        stocks: draftDay2Stocks,
        gulaDetail: { gulaAmbil: 5, gulaKemarin: 7, sisaGula: 9, gulaCair: 1, habisGula: 2 },
      }),
    ],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const carryoverDay3 = await getCarryoverForDate('Sompok', '2026-12-13');
  assert.equal(carryoverDay3.previousFinalPending, true);
  assert.equal(carryoverDay3.pendingPreviousDate, '2026-12-12');
  // SA mengambil hari final (2026-12-11 -> 180), BUKAN ST sementara draf (130)
  assert.equal(carryoverDay3.stocks['CUP'], 180);
  // Gula kemarin belum terkonfirmasi karena hari sebelumnya masih draft
  assert.equal(carryoverDay3.hasPreviousGula, false);
});

test('getCarryoverForDate tetap menemukan stok final sebelumnya meski terdapat >30 record draf berurutan', async (t) => {
  const finalStocks = createInitialStockRows();
  finalStocks.find((s) => s.name === 'CUP')!.st = 245;

  const records: RekapRecord[] = [
    makeRecord({
      id: 'rek_sompok_20261001',
      branch: 'Sompok',
      date: '2026-10-01',
      status: 'saved',
      stocks: finalStocks,
      gulaDetail: { gulaAmbil: 10, gulaKemarin: 0, sisaGula: 4, gulaCair: 1, habisGula: 5 },
    }),
  ];

  // Tambahkan 35 draf berurutan (melebihi limit: 30 pada query recentPrior)
  for (let i = 1; i <= 35; i++) {
    const d = new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10);
    records.push(
      makeRecord({
        id: `rek_sompok_${d.replace(/-/g, '')}`,
        branch: 'Sompok',
        date: d,
        status: 'draft',
        stocks: createInitialStockRows({ CUP: 10 }),
      })
    );
  }

  const store: MemoryStore = {
    records,
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const carryover = await getCarryoverForDate('Sompok', '2026-11-10');
  assert.equal(carryover.hasPrevious, true);
  assert.equal(carryover.previousDate, '2026-10-01');
  assert.equal(carryover.stocks['CUP'], 245);
  assert.equal(carryover.previousFinalPending, true);
});

test('Omzet DRAF dipisahkan sebagai omzet sementara dan tidak masuk total Final sebelum closing', () => {
  const memMap = new Map<string, string>();
  const origLocalStorage = (globalThis as any).localStorage;
  (globalThis as any).localStorage = {
    getItem: (k: string) => memMap.get(k) ?? null,
    setItem: (k: string, v: string) => { memMap.set(k, v); },
    removeItem: (k: string) => { memMap.delete(k); },
    clear: () => { memMap.clear(); },
    key: (i: number) => Array.from(memMap.keys())[i] ?? null,
    get length() { return memMap.size; },
  };

  try {
    const finalRec = makeRecord({
      branch: 'Sompok',
      date: '2026-12-11',
      status: 'saved',
      totalPengeluaran: 50000,
      qris: 150000,
      omsetAkhir: 800000,
      totalOmset: 1000000,
    });
    const draftRec = makeRecord({
      branch: 'Sompok',
      date: '2026-12-12',
      status: 'draft',
      totalPengeluaran: 20000,
      qris: 80000,
      omsetAkhir: 400000,
      totalOmset: 500000,
    });
    memMap.set('tehkota_cached_records', JSON.stringify([finalRec, draftRec]));

    const dash = computeLocalDashboardStats('Sompok', '2026-12');
    // Total Final hanya 11 Des (Kotor 1.000.000, Bersih 800.000)
    assert.equal(dash.rekapCount, 1);
    assert.equal(dash.totalOmsetKotor, 1000000);
    assert.equal(dash.totalOmsetBersih, 800000);
    // Draf dipisah ke omzet sementara
    assert.equal(dash.draftCount, 1);
    assert.equal(dash.draftOmsetKotor, 500000);
    assert.equal(dash.draftOmsetBersih, 400000);

    const report = computeLocalMonthlyReport('Sompok', '2026-12');
    assert.equal(report.daysCount, 1);
    assert.equal(report.totalOmsetKotor, 1000000);
    assert.equal(report.totalOmsetBersih, 800000);
    assert.equal(report.draftTotals?.count, 1);
    assert.equal(report.draftTotals?.totalOmsetKotor, 500000);
    assert.equal(report.draftTotals?.totalOmsetBersih, 400000);
    // Baris harian tetap menampilkan kedua hari dengan status masing-masing
    const day12 = report.dailyData.find((d) => d.date === '2026-12-12');
    assert.equal(day12?.hasRekap, true);
    assert.equal(day12?.status, 'draft');
    assert.equal(day12?.omsetBersih, 400000);
  } finally {
    (globalThis as any).localStorage = origLocalStorage;
  }
});

test('cascadeSubsequentRecords menyinkronkan SA/ST dan gulaKemarin pada draf hari berikutnya', async (t) => {
  const day1FinalStocks = createInitialStockRows({ CUP: 100 });
  day1FinalStocks.find((s) => s.name === 'CUP')!.st = 140;

  const day2DraftStocks = createInitialStockRows({ CUP: 0 });
  const day2Cup = day2DraftStocks.find((s) => s.name === 'CUP')!;
  day2Cup.inQty = 30;
  day2Cup.outQty = 20;
  day2Cup.st = 10;

  const store: MemoryStore = {
    records: [
      makeRecord({
        branch: 'Suyudono',
        date: '2026-12-12',
        status: 'saved',
        stocks: day1FinalStocks,
        gulaDetail: { gulaAmbil: 10, gulaKemarin: 2, sisaGula: 4, gulaCair: 1.5, habisGula: 6.5 },
      }),
      makeRecord({
        branch: 'Suyudono',
        date: '2026-12-13',
        status: 'draft',
        stocks: day2DraftStocks,
        gulaDetail: { gulaAmbil: 6, gulaKemarin: 0, sisaGula: 3, gulaCair: 1, habisGula: 2 },
      }),
    ],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const updated = await cascadeSubsequentRecords('Suyudono', '2026-12-12', day1FinalStocks);
  assert.equal(updated.length, 1);
  const day2After = store.records.find((r) => r.date === '2026-12-13')!;
  assert.equal(day2After.stocks.find((s) => s.name === 'CUP')?.sa, 140);
  assert.equal(day2After.stocks.find((s) => s.name === 'CUP')?.st, 150); // 140 + 30 - 20
  assert.equal(day2After.gulaDetail?.gulaKemarin, 5.5); // 4 + 1.5
  assert.equal(day2After.gulaDetail?.habisGula, 7.5); // (6 + 5.5) - 3 - 1
});

test('API /api/records dan /api/sync melindungi rekapan FINAL dan mendeteksi konflik 2 kasir', async (t) => {
  const store: MemoryStore = {
    records: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);
  const kasirUser = {
    id: 'usr_sompok',
    username: 'kasir.sompok',
    passwordHash: 'x',
    name: 'Kasir Sompok',
    email: 'kasir.sompok@tehkota.com',
    role: 'kasir' as const,
    branch: 'Sompok' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => (id === kasirUser.id ? kasirUser : undefined));
  t.mock.method(db, 'getRecordById', async (id: string) => {
    const found = store.records.find((r) => r.id === id);
    return found ? structuredClone(found) : undefined;
  });
  t.mock.method(db, 'getAuditLogs', async () => store.auditLogs.map((a) => structuredClone(a)));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const token = signSessionToken(kasirUser);

  try {
    const baseStocks = createInitialStockRows({ CUP: 100 });
    // 1. Kasir A membuat draf -> T1
    const res1 = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-13',
        status: 'draft',
        isAutosave: true,
        stocks: baseStocks,
        omsetAkhir: 100000,
        gulaDetail: { gulaAmbil: 5, gulaKemarin: 2, sisaGula: 3, gulaCair: 1, habisGula: 3 },
      }),
    });
    assert.equal(res1.status, 200);
    const d1 = await res1.json();
    const t1 = d1.record.updatedAt;

    // 2. Kasir A memperbarui draf -> T2
    const res2 = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-13',
        status: 'draft',
        isAutosave: true,
        expectedUpdatedAt: t1,
        stocks: baseStocks,
        omsetAkhir: 220000,
        gulaDetail: { gulaAmbil: 5, gulaKemarin: 2, sisaGula: 3, gulaCair: 1, habisGula: 3 },
      }),
    });
    assert.equal(res2.status, 200);

    // 3. Kasir B mengirim expectedUpdatedAt usang (T1) -> ditolak 409 concurrent_edit
    const res3 = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-13',
        status: 'draft',
        isAutosave: true,
        expectedUpdatedAt: t1,
        stocks: baseStocks,
        omsetAkhir: 150000,
        gulaDetail: { gulaAmbil: 5, gulaKemarin: 2, sisaGula: 3, gulaCair: 1, habisGula: 3 },
      }),
    });
    assert.equal(res3.status, 409);
    const d3 = await res3.json();
    assert.equal(d3.conflictType, 'concurrent_edit');

    // 4. Auto-closing memfinalisasi Sompok 2026-12-13 pukul 22.05 WIB
    const closeRes = await runAutoClosingJob({
      trigger: 'cron',
      now: new Date('2026-12-13T15:05:00.000Z'),
      waitForRecentEditMs: 0,
    });
    assert.equal(closeRes.closedRecords.length, 1);

    // 5. Simpan draf manual (meski forceOverwrite=true) TIDAK boleh menurunkan status FINAL ke draft
    const resDowngrade = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-13',
        status: 'draft',
        isAutosave: false,
        forceOverwrite: true,
        stocks: baseStocks,
        omsetAkhir: 111000,
      }),
    });
    assert.equal(resDowngrade.status, 409);
    assert.equal((await resDowngrade.json()).conflictType, 'already_finalized');

    // 6. Antrean offline /api/sync berisi draf lama TIDAK boleh menurunkan status FINAL ke draft
    const resSync = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        queue: [
          {
            id: 'q_old_1',
            action: 'save_record',
            queuedAt: '2026-12-13T14:00:00.000Z',
            record: { ...d1.record, status: 'draft', omsetAkhir: 99000 },
          },
        ],
      }),
    });
    assert.equal(resSync.status, 200);
    const syncData = await resSync.json();
    assert.equal(syncData.synced, 0);
    assert.equal(syncData.skippedFinalized, 1);
    assert.equal(store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-13')?.status, 'saved');
    assert.equal(store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-13')?.omsetAkhir, 220000);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 1: runAutoClosingJob queries only draft on target date and catchup skips unchanged failed drafts', async (t) => {
  const store: MemoryStore = {
    records: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const capturedFilters: Array<Record<string, unknown> | undefined> = [];
  const baseGetRecords = db.getRecords.bind(db);
  t.mock.method(db, 'getRecords', async (filter?: any) => {
    capturedFilters.push(filter ? { ...filter } : undefined);
    return baseGetRecords(filter);
  });

  // Historical final record that must not be fetched/processed
  store.records.push(
    makeRecord({
      branch: 'Sompok',
      date: '2026-12-10',
      status: 'saved',
      omsetAkhir: 300000,
    })
  );

  // Today draft with invalid negative gula (causes failed closing log)
  const failedDraft = makeRecord({
    branch: 'Sompok',
    date: '2026-12-13',
    status: 'draft',
    omsetAkhir: 250000,
    updatedAt: '2026-12-13T15:01:00.000Z',
    gulaDetail: {
      gulaAmbil: 1,
      gulaKemarin: 1,
      sisaGula: 5,
      gulaCair: 0,
      habisGula: -3,
    },
  });
  store.records.push(failedDraft);

  const at2205Wib = new Date('2026-12-13T15:05:00.000Z'); // 22:05 WIB

  // 1. Initial catchup runs closing -> records failed log and uses scoped { date, status: 'draft' } filter
  const firstRun = await runAutoClosingCatchupIfNeeded('catchup', {
    now: at2205Wib,
    bypassThrottle: true,
  });
  assert.ok(firstRun);
  assert.equal(firstRun.executed, true);
  assert.equal(firstRun.failedLogs.length, 1);
  assert.equal(firstRun.failedLogs[0].status, 'failed');
  assert.ok(
    capturedFilters.some((f) => f && f.date === '2026-12-13' && f.status === 'draft'),
    'Closing job must filter db.getRecords by date and status draft'
  );

  // Set lastAttemptAt after failedDraft.updatedAt explicitly for deterministic check
  const log = store.closingLogs[0];
  log.lastAttemptAt = '2026-12-13T15:05:00.000Z';

  // 2. Subsequent catchup WITHOUT any draft edit MUST skip running closing job again
  const secondRun = await runAutoClosingCatchupIfNeeded('catchup', {
    now: new Date('2026-12-13T15:06:00.000Z'),
    bypassThrottle: true,
  });
  assert.equal(secondRun, null);
  assert.equal(store.closingLogs[0].attemptCount, 1);

  // 3. Cashier fixes gula & updates draft -> updatedAt > lastAttemptAt -> catchup immediately retries & closes!
  const storedDraft = store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-13')!;
  storedDraft.updatedAt = '2026-12-13T15:07:00.000Z';
  storedDraft.gulaDetail = {
    gulaAmbil: 5,
    gulaKemarin: 2,
    sisaGula: 3,
    gulaCair: 1,
    habisGula: 3,
  };

  const thirdRun = await runAutoClosingCatchupIfNeeded('catchup', {
    now: new Date('2026-12-13T15:07:30.000Z'),
    bypassThrottle: true,
  });
  assert.ok(thirdRun);
  assert.equal(thirdRun.closedRecords.length, 1);
  assert.equal(store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-13')?.status, 'saved');
});

test('Stage 1: POST /api/transfers/:id/cancel uses Asia/Jakarta confirmDate across UTC midnight', async (t) => {
  const store: MemoryStore = {
    records: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const receiverRecord = makeRecord({
    branch: 'Suyudono',
    date: '2026-12-14', // 2026-12-13T18:30:00.000Z is 2026-12-14 01:30 WIB!
    status: 'draft',
    stocks: createInitialStockRows({ CUP: 100 }).map((s) =>
      s.name === 'CUP' ? { ...s, inQty: 50, st: 150 } : s
    ),
  });
  const senderRecord = makeRecord({
    branch: 'Sompok',
    date: '2026-12-13',
    status: 'draft',
    stocks: createInitialStockRows({ CUP: 200 }).map((s) =>
      s.name === 'CUP' ? { ...s, outQty: 50, st: 150 } : s
    ),
  });
  store.records.push(senderRecord, receiverRecord);

  const transfer: BranchTransfer = {
    id: 'trf_midnight_test',
    transferNumber: 'TRF-TEST-001',
    date: '2026-12-13',
    senderBranch: 'Sompok',
    receiverBranch: 'Suyudono',
    senderName: 'Kasir Sompok',
    receiverName: 'Kasir Suyudono',
    items: [
      {
        id: 'item_cup',
        itemName: 'CUP',
        unit: 'pcs',
        sentQty: 50,
        actualQty: 50,
        discrepancy: 0,
      },
    ],
    status: 'Diterima',
    createdBy: 'Kasir Sompok',
    createdAt: '2026-12-13T14:00:00.000Z',
    confirmedBy: 'Kasir Suyudono',
    confirmedAt: '2026-12-13T18:30:00.000Z', // 18:30 UTC = 01:30 WIB on 2026-12-14!
    updatedAt: '2026-12-13T18:30:00.000Z',
    stockAppliedToSender: true,
    stockAppliedToReceiver: true,
    auditLogs: [],
  };
  store.transfers = [transfer];

  const ownerUser = {
    id: 'owner_test',
    username: 'owner',
    passwordHash: 'x',
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => (id === ownerUser.id ? ownerUser : undefined));
  t.mock.method(db, 'getTransferById', async (id: string) =>
    id === transfer.id ? structuredClone(transfer) : undefined
  );
  t.mock.method(db, 'upsertTransfer', async (nextTransfer: BranchTransfer) => {
    Object.assign(transfer, structuredClone(nextTransfer));
    return structuredClone(transfer);
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const token = signSessionToken(ownerUser);

  try {
    const res = await fetch(`${baseUrl}/api/transfers/${transfer.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reason: 'Koreksi tanggal transfer lintas tengah malam' }),
    });
    assert.equal(res.status, 200);

    // Suyudono's incoming stock on 2026-12-14 WIB (NOT 2026-12-13 UTC) must be reversed from 50 -> 0!
    const suyudonoCup = store.records
      .find((r) => r.branch === 'Suyudono' && r.date === '2026-12-14')
      ?.stocks.find((s) => s.name === 'CUP');
    assert.equal(suyudonoCup?.inQty, 0);
    assert.equal(suyudonoCup?.st, 100);

    // Sompok's outgoing stock on 2026-12-13 must also be reversed from 50 -> 0
    const sompokCup = store.records
      .find((r) => r.branch === 'Sompok' && r.date === '2026-12-13')
      ?.stocks.find((s) => s.name === 'CUP');
    assert.equal(sompokCup?.outQty, 0);
    assert.equal(sompokCup?.st, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 2: /api/sync/poll melewati query penuh saat watermark tidak berubah dan hanya query tabel yang berubah', async (t) => {
  clearAuthUserCache();
  const initialUpdatedAt = '2026-12-16T01:00:00.000Z';
  const store: MemoryStore = {
    records: [
      makeRecord({
        branch: 'Sompok',
        date: '2026-12-16',
        updatedAt: initialUpdatedAt,
        createdAt: initialUpdatedAt,
      }),
    ],
    transfers: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const ownerUser = {
    id: 'owner_sync_poll_test',
    username: 'owner_poll',
    passwordHash: 'x',
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => (id === ownerUser.id ? ownerUser : undefined));

  const getRecordsSpy = db.getRecords as unknown as test.Mock<typeof db.getRecords>;
  const getTransfersSpy = db.getTransfers as unknown as test.Mock<typeof db.getTransfers>;
  const getAuditLogsSpy = db.getAuditLogs as unknown as test.Mock<typeof db.getAuditLogs>;

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const token = signSessionToken(ownerUser);

  try {
    // 1. Poll idle dengan since = initialUpdatedAt -> watermark tidak lebih baru -> 0 query tabel!
    const idleRes = await fetch(
      `${baseUrl}/api/sync/poll?branch=Sompok&since=${encodeURIComponent(initialUpdatedAt)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    assert.equal(idleRes.status, 200);
    const idleJson = await idleRes.json();
    assert.equal(idleJson.hasUpdates, false);
    assert.deepEqual(idleJson.records, []);
    assert.deepEqual(idleJson.transfers, []);
    assert.ok(idleJson.syncMode === 'sse' || idleJson.syncMode === 'polling_only');
    assert.equal(getRecordsSpy.mock.callCount(), 0);
    assert.equal(getTransfersSpy.mock.callCount(), 0);
    assert.equal(getAuditLogsSpy.mock.callCount(), 0);

    // 2. Ada perubahan record baru -> hanya db.getRecords yang dipanggil; transfer & audit tetap 0
    const nextUpdatedAt = '2026-12-16T01:05:00.000Z';
    store.records[0].updatedAt = nextUpdatedAt;

    const activeRes = await fetch(
      `${baseUrl}/api/sync/poll?branch=Sompok&since=${encodeURIComponent(initialUpdatedAt)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    assert.equal(activeRes.status, 200);
    const activeJson = await activeRes.json();
    assert.equal(activeJson.hasUpdates, true);
    assert.equal(activeJson.records.length, 1);
    assert.equal(activeJson.serverTime, nextUpdatedAt);
    assert.equal(getRecordsSpy.mock.callCount(), 1);
    assert.equal(getTransfersSpy.mock.callCount(), 0);
    assert.equal(getAuditLogsSpy.mock.callCount(), 0);

    // 3. Initial poll (tanpa since) -> batas bawaan 90 rekapan, 50 transfer, 30 audit logs
    const bootRes = await fetch(`${baseUrl}/api/sync/poll?branch=Sompok`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(bootRes.status, 200);
    const lastRecArgs = getRecordsSpy.mock.calls.at(-1)?.arguments[0];
    const lastTrArgs = getTransfersSpy.mock.calls.at(-1)?.arguments[0];
    const lastAuditArgs = getAuditLogsSpy.mock.calls.at(-1)?.arguments[0];
    assert.equal(lastRecArgs?.limit, 90);
    assert.equal(lastTrArgs?.limit, 50);
    assert.equal(lastAuditArgs?.limit, 30);
    assert.equal(lastAuditArgs?.includeGlobal, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 2: auth user cache mengurangi query getUserById dan di-invalidate saat PUT /api/users/:id', async (t) => {
  clearAuthUserCache();
  const store: MemoryStore = {
    records: [],
    transfers: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const ownerUser = {
    id: 'owner_cache_test',
    username: 'owner_cache',
    passwordHash: 'x',
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  const kasirUser = {
    id: 'kasir_cache_test',
    username: 'kasir_sompok_cache',
    passwordHash: 'x',
    name: 'Kasir Sompok',
    email: 'sompok@tehkota.com',
    role: 'kasir' as const,
    branch: 'Sompok' as const,
    active: true,
  };
  const usersMap = new Map<string, typeof ownerUser | typeof kasirUser>([
    [ownerUser.id, ownerUser],
    [kasirUser.id, kasirUser],
  ]);

  t.mock.method(db, 'init', async () => {});
  const getUserSpy = t.mock.method(db, 'getUserById', async (id: string) => {
    const u = usersMap.get(id);
    return u ? structuredClone(u) : undefined;
  });
  t.mock.method(db, 'upsertUser', async (nextUser: any) => {
    usersMap.set(nextUser.id, structuredClone(nextUser));
    return structuredClone(nextUser);
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const kasirToken = signSessionToken(kasirUser);
  const ownerToken = signSessionToken(ownerUser);

  try {
    // 3 request beruntun dari kasir yang sama -> db.getUserById hanya 1x (sisanya hit cache 15s)
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${kasirToken}` },
      });
      assert.equal(res.status, 200);
    }
    const kasirLookupsBeforeUpdate = getUserSpy.mock.calls.filter(
      (c) => c.arguments[0] === kasirUser.id
    ).length;
    assert.equal(kasirLookupsBeforeUpdate, 1);

    // Owner menonaktifkan akun kasir -> wajib clearAuthUserCache(kasirUser.id)
    const disableRes = await fetch(`${baseUrl}/api/users/${kasirUser.id}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(disableRes.status, 200);

    // Request kasir berikutnya harus langsung 401 (bukan menunggu TTL cache!)
    const blockedRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${kasirToken}` },
    });
    assert.equal(blockedRes.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 2: /api/records & /api/transfers menerapkan batas default dan meneruskan filter SQL tanpa memutus laporan historis', async (t) => {
  clearAuthUserCache();
  const store: MemoryStore = {
    records: [
      makeRecord({
        id: 'rec_dec',
        branch: 'Sompok',
        date: '2026-12-10',
        notes: 'Promo matcha ramai',
      }),
      makeRecord({
        id: 'rec_nov',
        branch: 'Sompok',
        date: '2026-11-05',
        notes: 'Rekap bulan lalu',
      }),
    ],
    transfers: [
      {
        id: 'trf_1',
        transferNumber: 'KRM-261210-001',
        date: '2026-12-10',
        senderBranch: 'Sompok',
        receiverBranch: 'Suyudono',
        senderName: 'Kasir Sompok',
        items: [
          {
            id: 'ti_1',
            itemName: 'CUP',
            unit: 'pcs',
            sentQty: 100,
          },
        ],
        notes: 'Kiriman CUP darurat',
        status: 'Menunggu Diterima',
        createdBy: 'Kasir Sompok',
        createdAt: '2026-12-10T05:00:00.000Z',
        updatedAt: '2026-12-10T05:00:00.000Z',
        stockAppliedToSender: true,
        stockAppliedToReceiver: false,
      },
    ],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const ownerUser = {
    id: 'owner_filter_test',
    username: 'owner_filter',
    passwordHash: 'x',
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => (id === ownerUser.id ? ownerUser : undefined));

  const getRecordsSpy = db.getRecords as unknown as test.Mock<typeof db.getRecords>;
  const getTransfersSpy = db.getTransfers as unknown as test.Mock<typeof db.getTransfers>;

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const token = signSessionToken(ownerUser);

  try {
    // 1. /api/records default (tanpa filter tanggal) -> limit 90 & search diteruskan ke SQL layer
    const recDefaultRes = await fetch(`${baseUrl}/api/records?branch=Sompok&query=matcha`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(recDefaultRes.status, 200);
    const recDefaultJson = await recDefaultRes.json();
    assert.equal(recDefaultJson.records.length, 1);
    assert.equal(recDefaultJson.records[0].id, 'rec_dec');
    assert.equal(getRecordsSpy.mock.calls.at(-1)?.arguments[0]?.limit, 90);
    assert.equal(getRecordsSpy.mock.calls.at(-1)?.arguments[0]?.search, 'matcha');

    // 2. /api/records historis dengan month -> limit diperluas ke 500
    const recMonthRes = await fetch(`${baseUrl}/api/records?branch=Sompok&month=2026-11`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(recMonthRes.status, 200);
    const recMonthJson = await recMonthRes.json();
    assert.equal(recMonthJson.records.length, 1);
    assert.equal(recMonthJson.records[0].id, 'rec_nov');
    assert.equal(getRecordsSpy.mock.calls.at(-1)?.arguments[0]?.limit, 500);
    assert.equal(getRecordsSpy.mock.calls.at(-1)?.arguments[0]?.month, '2026-11');

    // 3. /api/transfers default -> limit 60, pending -> limit 200, search & startDate/endDate diteruskan
    const trDefaultRes = await fetch(`${baseUrl}/api/transfers?branch=All`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(trDefaultRes.status, 200);
    assert.equal(getTransfersSpy.mock.calls.at(-1)?.arguments[0]?.limit, 60);

    const trPendingRes = await fetch(
      `${baseUrl}/api/transfers?status=${encodeURIComponent('Menunggu Diterima')}&search=CUP&startDate=2026-12-01&endDate=2026-12-31`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    assert.equal(trPendingRes.status, 200);
    const trPendingJson = await trPendingRes.json();
    assert.equal(trPendingJson.transfers.length, 1);
    const trArgs = getTransfersSpy.mock.calls.at(-1)?.arguments[0];
    assert.equal(trArgs?.limit, 200);
    assert.equal(trArgs?.search, 'CUP');
    assert.equal(trArgs?.startDate, '2026-12-01');
    assert.equal(trArgs?.endDate, '2026-12-31');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ====================================================
// STAGE 3 TESTS: ATOMIC TRANSACTIONS, BATCH SYNC, BACKUP & RESTORE
// ====================================================

test('Stage 3: Atomic transfer creation - deduces sender stock, creates transfer, and rollback on error leaves stock untouched', async (t) => {
  const store: MemoryStore = {
    records: [],
    auditLogs: [],
    closingLogs: [],
    transfers: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const sompokRecord = makeRecord({
    branch: 'Sompok',
    date: '2026-12-15',
    status: 'draft',
    stocks: createInitialStockRows({ CUP: 100, LEMON: 20 }),
  });
  store.records.push(sompokRecord);

  const sompokKasir = {
    id: 'usr_sompok',
    username: 'kasir_sompok',
    passwordHash: 'x',
    name: 'Kasir Sompok',
    email: 'sompok@tehkota.com',
    role: 'kasir' as const,
    branch: 'Sompok' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => (id === sompokKasir.id ? sompokKasir : undefined));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const token = signSessionToken(sompokKasir);

  try {
    // 1. Success case: Transfer created atomically
    const res1 = await fetch(`${baseUrl}/api/transfers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        date: '2026-12-15',
        senderBranch: 'Sompok',
        receiverBranch: 'Suyudono',
        senderName: 'Kasir Sompok',
        items: [{ itemName: 'CUP', sentQty: 30, unit: 'pcs' }],
      }),
    });
    assert.equal(res1.status, 201);
    const json1 = await res1.json();
    assert.equal(json1.success, true);
    assert.equal(store.transfers?.length, 1);
    assert.equal(store.transfers?.[0].status, 'Menunggu Diterima');

    // Sompok stock must be deducted: OUT=30, ST=70
    const updatedSompok = store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-15');
    const cupStock = updatedSompok?.stocks.find((s) => s.name === 'CUP');
    assert.equal(cupStock?.outQty, 30);
    assert.equal(cupStock?.st, 70);

    // 2. Failure rollback test: When database mutation fails, stock must NOT be altered
    store.failNextMutation = true;
    const res2 = await fetch(`${baseUrl}/api/transfers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        date: '2026-12-15',
        senderBranch: 'Sompok',
        receiverBranch: 'Suyudono',
        senderName: 'Kasir Sompok',
        items: [{ itemName: 'CUP', sentQty: 25, unit: 'pcs' }],
      }),
    });
    assert.equal(res2.status, 500);

    // Stock must remain unchanged at OUT=30, ST=70 and transfer count remains 1
    const rollbackedSompok = store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-15');
    const rollbackedCup = rollbackedSompok?.stocks.find((s) => s.name === 'CUP');
    assert.equal(rollbackedCup?.outQty, 30);
    assert.equal(rollbackedCup?.st, 70);
    assert.equal(store.transfers?.length, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 3: Transfer idempotency & retry prevents duplicate transfer records and double stock deduction', async (t) => {
  const store: MemoryStore = {
    records: [],
    auditLogs: [],
    closingLogs: [],
    transfers: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const sompokRecord = makeRecord({
    branch: 'Sompok',
    date: '2026-12-15',
    status: 'draft',
    stocks: createInitialStockRows({ CUP: 100 }),
  });
  store.records.push(sompokRecord);

  const sompokKasir = {
    id: 'usr_sompok',
    username: 'kasir_sompok',
    passwordHash: 'x',
    name: 'Kasir Sompok',
    email: 'sompok@tehkota.com',
    role: 'kasir' as const,
    branch: 'Sompok' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => (id === sompokKasir.id ? sompokKasir : undefined));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const token = signSessionToken(sompokKasir);

  try {
    const fixedTransferId = 'tr_retry_test_123';
    const payload = {
      id: fixedTransferId,
      date: '2026-12-15',
      senderBranch: 'Sompok',
      receiverBranch: 'Suyudono',
      senderName: 'Kasir Sompok',
      items: [{ itemName: 'CUP', sentQty: 20, unit: 'pcs' }],
    };

    // First attempt: 201 Created
    const res1 = await fetch(`${baseUrl}/api/transfers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
    assert.equal(res1.status, 201);
    assert.equal(store.transfers?.length, 1);
    let cupStock = store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-15')?.stocks.find((s) => s.name === 'CUP');
    assert.equal(cupStock?.outQty, 20);

    // Second attempt (exact same ID - e.g. retry from offline queue): Returns 200 OK without re-deducting stock
    const res2 = await fetch(`${baseUrl}/api/transfers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
    assert.equal(res2.status, 200);
    const json2 = await res2.json();
    assert.match(json2.message, /sudah pernah dibuat/);
    assert.equal(store.transfers?.length, 1);

    cupStock = store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-15')?.stocks.find((s) => s.name === 'CUP');
    assert.equal(cupStock?.outQty, 20); // Must still be 20, NOT 40!
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 3: Atomic transfer confirmation - adds receiver stock, sets status Diterima / Ada Selisih, and prevents double addition', async (t) => {
  const store: MemoryStore = {
    records: [],
    auditLogs: [],
    closingLogs: [],
    transfers: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const transfer: BranchTransfer = {
    id: 'tr_confirm_test',
    transferNumber: 'KRM-261215-001',
    date: '2026-12-15',
    senderBranch: 'Sompok',
    receiverBranch: 'Suyudono',
    items: [{ id: 'ti_1', itemName: 'CUP', sentQty: 50, unit: 'pcs' }],
    senderName: 'Kasir Sompok',
    status: 'Menunggu Diterima',
    createdBy: 'Kasir Sompok',
    createdAt: '2026-12-15T10:00:00.000Z',
    updatedAt: '2026-12-15T10:00:00.000Z',
    stockAppliedToSender: true,
    stockAppliedToReceiver: false,
    auditLogs: [],
  };
  store.transfers?.push(transfer);

  const suyudonoRecord = makeRecord({
    branch: 'Suyudono',
    date: '2026-12-15',
    status: 'draft',
    stocks: createInitialStockRows({ CUP: 40 }),
  });
  store.records.push(suyudonoRecord);

  const suyudonoKasir = {
    id: 'usr_suyudono',
    username: 'kasir_suyudono',
    passwordHash: 'x',
    name: 'Kasir Suyudono',
    email: 'suyudono@tehkota.com',
    role: 'kasir' as const,
    branch: 'Suyudono' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => (id === suyudonoKasir.id ? suyudonoKasir : undefined));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const token = signSessionToken(suyudonoKasir);

  try {
    // 1. Confirm with actual received = 48 (discrepancy: -2)
    const res1 = await fetch(`${baseUrl}/api/transfers/${transfer.id}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        receiverName: 'Kasir Suyudono',
        confirmationNote: '2 cup rusak di jalan',
        items: [{ id: 'ti_1', itemName: 'CUP', actualQty: 48 }],
      }),
    });
    if (res1.status !== 200) {
      console.log('DEBUG TEST 17 RES1:', res1.status, await res1.json());
    }
    assert.equal(res1.status, 200);
    const json1 = await res1.json();
    assert.equal(json1.transfer.status, 'Ada Selisih');
    assert.equal(json1.transfer.stockAppliedToReceiver, true);

    // Suyudono stock must have inQty=48, st=88
    const updatedSuyudono = store.records.find((r) => r.branch === 'Suyudono' && r.date === '2026-12-15');
    const cupStock = updatedSuyudono?.stocks.find((s) => s.name === 'CUP');
    assert.equal(cupStock?.inQty, 48);
    assert.equal(cupStock?.st, 88);

    // 2. Retry confirmation must be idempotent (return already confirmed without double-adding stock)
    const res2 = await fetch(`${baseUrl}/api/transfers/${transfer.id}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        receiverName: 'Kasir Suyudono',
      }),
    });
    assert.equal(res2.status, 200);
    const json2 = await res2.json();
    assert.match(json2.message, /sudah dikonfirmasi sebelumnya/);

    const checkSuyudono = store.records.find((r) => r.branch === 'Suyudono' && r.date === '2026-12-15');
    const checkCup = checkSuyudono?.stocks.find((s) => s.name === 'CUP');
    assert.equal(checkCup?.inQty, 48); // Still 48, NOT 96!
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 3: Atomic transfer cancellation - reverses sender and receiver stock within single transaction', async (t) => {
  const store: MemoryStore = {
    records: [],
    auditLogs: [],
    closingLogs: [],
    transfers: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const sompokRecord = makeRecord({
    branch: 'Sompok',
    date: '2026-12-15',
    status: 'draft',
    stocks: createInitialStockRows({ CUP: 100 }).map((s) => (s.name === 'CUP' ? { ...s, outQty: 30, st: 70 } : s)),
  });
  const suyudonoRecord = makeRecord({
    branch: 'Suyudono',
    date: '2026-12-15',
    status: 'draft',
    stocks: createInitialStockRows({ CUP: 50 }).map((s) => (s.name === 'CUP' ? { ...s, inQty: 30, st: 80 } : s)),
  });
  store.records.push(sompokRecord, suyudonoRecord);

  const transfer: BranchTransfer = {
    id: 'tr_cancel_test',
    transferNumber: 'KRM-261215-002',
    date: '2026-12-15',
    senderBranch: 'Sompok',
    receiverBranch: 'Suyudono',
    items: [{ id: 'ti_1', itemName: 'CUP', sentQty: 30, actualQty: 30, unit: 'pcs' }],
    senderName: 'Kasir Sompok',
    receiverName: 'Kasir Suyudono',
    status: 'Diterima',
    createdBy: 'Kasir Sompok',
    confirmedBy: 'Kasir Suyudono',
    confirmedAt: '2026-12-15T11:00:00.000Z',
    createdAt: '2026-12-15T10:00:00.000Z',
    updatedAt: '2026-12-15T11:00:00.000Z',
    stockAppliedToSender: true,
    stockAppliedToReceiver: true,
    auditLogs: [],
  };
  store.transfers?.push(transfer);

  const ownerUser = {
    id: 'usr_owner',
    username: 'owner',
    passwordHash: 'x',
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => (id === ownerUser.id ? ownerUser : undefined));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const token = signSessionToken(ownerUser);

  try {
    const res = await fetch(`${baseUrl}/api/transfers/${transfer.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reason: 'Koreksi salah input cabang tujuan' }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.transfer.status, 'Dibatalkan');

    // Both sender outQty and receiver inQty must be reversed to 0!
    const updatedSompok = store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-15');
    const sompokCup = updatedSompok?.stocks.find((s) => s.name === 'CUP');
    assert.equal(sompokCup?.outQty, 0);
    assert.equal(sompokCup?.st, 100);

    const updatedSuyudono = store.records.find((r) => r.branch === 'Suyudono' && r.date === '2026-12-15');
    const suyudonoCup = updatedSuyudono?.stocks.find((s) => s.name === 'CUP');
    assert.equal(suyudonoCup?.inQty, 0);
    assert.equal(suyudonoCup?.st, 50);

    // Idempotent retry cancel
    const retryRes = await fetch(`${baseUrl}/api/transfers/${transfer.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reason: 'Retry cancel' }),
    });
    assert.equal(retryRes.status, 200);
    const retryJson = await retryRes.json();
    assert.match(retryJson.message, /sudah dibatalkan sebelumnya/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 3: POST /api/sync eliminates N+1 queries via getRecordsByBranchDates, upsertRecordsBatch, and appendAuditLogsBatch', async (t) => {
  const store: MemoryStore = {
    records: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const ownerUser = {
    id: 'usr_owner',
    username: 'owner',
    passwordHash: 'x',
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => (id === ownerUser.id ? ownerUser : undefined));

  const getRecordsByBranchDatesSpy = db.getRecordsByBranchDates as unknown as test.Mock<typeof db.getRecordsByBranchDates>;
  const upsertRecordsBatchSpy = db.upsertRecordsBatch as unknown as test.Mock<typeof db.upsertRecordsBatch>;
  const appendAuditLogsBatchSpy = db.appendAuditLogsBatch as unknown as test.Mock<typeof db.appendAuditLogsBatch>;

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const token = signSessionToken(ownerUser);

  try {
    const queue = [
      { action: 'save_record', record: makeRecord({ branch: 'Sompok', date: '2026-12-10' }) },
      { action: 'save_record', record: makeRecord({ branch: 'Sompok', date: '2026-12-11' }) },
      { action: 'save_record', record: makeRecord({ branch: 'Suyudono', date: '2026-12-10' }) },
      { action: 'save_record', record: makeRecord({ branch: 'Suyudono', date: '2026-12-11' }) },
    ];

    const res = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ queue }),
    });

    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.synced, 4);

    // Verify N+1 query elimination:
    // 1. Single call to getRecordsByBranchDates for all 4 items
    assert.equal(getRecordsByBranchDatesSpy.mock.callCount(), 1);
    const queriedPairs = getRecordsByBranchDatesSpy.mock.calls[0].arguments[0];
    assert.equal(queriedPairs.length, 4);

    // 2. Single batched call to upsertRecordsBatch
    assert.equal(upsertRecordsBatchSpy.mock.callCount(), 1);
    assert.equal(upsertRecordsBatchSpy.mock.calls[0].arguments[0].length, 4);

    // 3. Single batched call to appendAuditLogsBatch
    assert.equal(appendAuditLogsBatchSpy.mock.callCount(), 1);
    assert.equal(appendAuditLogsBatchSpy.mock.calls[0].arguments[0].length, 4);

    // 4. Sequential edits to the SAME (branch, date) in one offline queue apply cleanly without false concurrent_edit
    const baseTime = Date.now() - 60_000;
    const seqRes = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        queue: [
          {
            action: 'save_record',
            queuedAt: new Date(baseTime).toISOString(),
            record: makeRecord({ branch: 'Sompok', date: '2026-12-12', qris: 10000, omsetAkhir: 50000, totalOmset: 60000 }),
          },
          {
            action: 'save_record',
            queuedAt: new Date(baseTime + 5000).toISOString(),
            record: makeRecord({ branch: 'Sompok', date: '2026-12-12', qris: 15000, omsetAkhir: 75000, totalOmset: 90000 }),
          },
        ],
      }),
    });
    assert.equal(seqRes.status, 200);
    const seqJson = await seqRes.json();
    assert.equal(seqJson.synced, 2);
    assert.equal(seqJson.skippedConflict, 0);
    const finalRec = store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-12');
    assert.equal(finalRec?.qris, 15000);
    assert.equal(finalRec?.revisionCount, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 3: Backup retention policy ensures max 25 newest backups and strips passwordHash from export', async (t) => {
  const store: MemoryStore = {
    records: [makeRecord({ branch: 'Sompok', date: '2026-12-15' })],
    auditLogs: [],
    closingLogs: [],
    transfers: [],
    backups: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const ownerUser = {
    id: 'usr_owner',
    username: 'owner',
    passwordHash: 'secret_hash_value',
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => (id === ownerUser.id ? ownerUser : undefined));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const token = signSessionToken(ownerUser);

  try {
    // 1. Create 28 backups consecutively
    for (let i = 1; i <= 28; i++) {
      const res = await fetch(`${baseUrl}/api/backups`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ note: `Backup test #${i}` }),
      });
      assert.equal(res.status, 201);
    }

    // 2. Backups in store must be capped at 25 newest
    assert.equal(store.backups?.length, 25);
    assert.equal(store.backups?.[0].note, 'Backup test #28');
    assert.equal(store.backups?.[24].note, 'Backup test #4'); // #1, #2, #3 were pruned

    // 3. Export snapshot must never include passwordHash
    const expRes = await fetch(`${baseUrl}/api/backups/export`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(expRes.status, 200);
    const expJson = await expRes.json();
    assert.ok(Array.isArray(expJson.users));
    for (const u of expJson.users) {
      assert.equal(u.passwordHash, undefined);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 3: Restore database consistency, audit logging, user preservation, and rollback on error', async (t) => {
  const baselineRecords = [
    makeRecord({ branch: 'Sompok', date: '2026-12-01' }),
    makeRecord({ branch: 'Suyudono', date: '2026-12-01' }),
  ];
  const baselineTransfers: BranchTransfer[] = [
    {
      id: 'tr_baseline',
      transferNumber: 'KRM-261201-001',
      date: '2026-12-01',
      senderBranch: 'Sompok',
      receiverBranch: 'Suyudono',
      items: [{ id: 'ti_base', itemName: 'CUP', sentQty: 10, unit: 'pcs' }],
      senderName: 'Kasir Sompok',
      status: 'Diterima',
      createdBy: 'Kasir Sompok',
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
      stockAppliedToSender: true,
      stockAppliedToReceiver: true,
      auditLogs: [],
    },
  ];

  const store: MemoryStore = {
    records: structuredClone(baselineRecords),
    auditLogs: [],
    closingLogs: [],
    transfers: structuredClone(baselineTransfers),
    backups: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const ownerUser = {
    id: 'usr_owner',
    username: 'owner',
    passwordHash: 'secret_owner_hash',
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => (id === ownerUser.id ? ownerUser : undefined));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const token = signSessionToken(ownerUser);

  try {
    // 1. Create baseline backup
    const bRes = await fetch(`${baseUrl}/api/backups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ note: 'Baseline Backup' }),
    });
    assert.equal(bRes.status, 201);
    const bJson = await bRes.json();
    const backupId = String(bJson.backup.id || '');

    // 2. Corrupt/mutate current state
    store.records.push(makeRecord({ branch: 'Sompok', date: '2026-12-25' }));
    store.records.push(makeRecord({ branch: 'Suyudono', date: '2026-12-25' }));
    assert.equal(store.records.length, 4);

    // 3. Test non-existent ID restore -> 404 (and no dummy pre-restore snapshot created)
    const initialBackupCount = store.backups?.length || 0;
    const notFoundRes = await fetch(`${baseUrl}/api/backups/non_existent_id/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(notFoundRes.status, 404);
    assert.equal(store.backups?.length, initialBackupCount);

    // 4. Test valid restore: Restores records to 2, transfers to 1, preserves users, and logs audit
    const restoreRes = await fetch(`${baseUrl}/api/backups/${backupId}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(restoreRes.status, 200);
    const restoreJson = await restoreRes.json();
    assert.equal(restoreJson.success, true);
    assert.equal(store.records.length, 2);
    assert.equal(store.transfers?.length, 1);

    // Audit log for restore must be recorded
    const restoreAudit = store.auditLogs.find((l) => l.entityType === 'backup');
    assert.ok(restoreAudit);
    assert.match(restoreAudit!.note!, /Restore database/);

    // 5. Simulate DB failure during restore -> must return 500 and rollback atomically without corrupting current state or users
    store.records.push(makeRecord({ branch: 'Sompok', date: '2026-12-26' }));
    assert.equal(store.records.length, 3);
    store.failNextMutation = true;
    const failedRestoreRes = await fetch(`${baseUrl}/api/backups/${backupId}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    store.failNextMutation = false;
    assert.equal(failedRestoreRes.status, 500);
    // State must remain 3 records (rolled back cleanly, NOT wiped to 0 or 2!)
    assert.equal(store.records.length, 3);
    assert.equal(store.transfers?.length, 1);
    const usersAfterRestore = await db.getUsers();
    assert.equal(usersAfterRestore[0]?.passwordHash, 'secret_hash');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 4: AUTH_SECRET wajib ada (fail closed) & menolak secret fallback lama', async (t) => {
  clearAuthUserCache();
  clearRateLimits();
  const prevSecret = process.env.AUTH_SECRET;
  const prevJwtSecret = process.env.JWT_SECRET;
  const store: MemoryStore = {
    records: [],
    transfers: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const sompokHash = await hashPassword('kasirpass');
  const kasirSompok = {
    id: 'usr_sompok_sec',
    username: 'kasir.sompok',
    passwordHash: sompokHash,
    name: 'Kasir Sompok',
    email: 'sompok@tehkota.com',
    role: 'kasir' as const,
    branch: 'Sompok' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUsers', async () => [structuredClone(kasirSompok)]);
  t.mock.method(db, 'getUserByUsername', async (u: string) =>
    u === kasirSompok.username ? structuredClone(kasirSompok) : undefined
  );
  t.mock.method(db, 'getUserById', async (id: string) =>
    id === kasirSompok.id ? structuredClone(kasirSompok) : undefined
  );

  // Token ditandatangani dengan fallback lama yang dihapus harus ditolak
  const legacyForged = signSessionToken(kasirSompok, 'tehkota-dev-fallback-secret-change-in-env');
  assert.equal(verifySessionToken(legacyForged).valid, false);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Hapus AUTH_SECRET -> verifikasi gagal aman & endpoint login/quick-login mengembalikan 503
    delete process.env.AUTH_SECRET;
    delete process.env.JWT_SECRET;

    assert.equal(verifySessionToken(legacyForged).valid, false);

    const loginMissingSecret = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'kasir.sompok', password: 'kasirpass' }),
    });
    assert.equal(loginMissingSecret.status, 503);

    const quickMissingSecret = await fetch(`${baseUrl}/api/auth/quick-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: 'Sompok' }),
    });
    assert.equal(quickMissingSecret.status, 503);
  } finally {
    if (prevSecret !== undefined) process.env.AUTH_SECRET = prevSecret;
    else delete process.env.AUTH_SECRET;
    if (prevJwtSecret !== undefined) process.env.JWT_SECRET = prevJwtSecret;
    else delete process.env.JWT_SECRET;
    clearRateLimits();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 4: async scrypt hash & verify + CORS ketat + health endpoint tidak membocorkan detail internal', async (t) => {
  clearAuthUserCache();
  clearRateLimits();

  // 1. WebCrypto PBKDF2-SHA256 hashing & verification (termasuk legacy plaintext needsRehash)
  const hashed = await hashPassword('RahasiaTehKota!2026');
  assert.ok(hashed.startsWith(`${PBKDF2_ALGORITHM}$${PBKDF2_ITERATIONS}$`));
  const validCheck = await verifyPassword('RahasiaTehKota!2026', hashed);
  assert.deepEqual(validCheck, { valid: true, needsRehash: false });
  const wrongCheck = await verifyPassword('Salah123', hashed);
  assert.deepEqual(wrongCheck, { valid: false, needsRehash: false });
  const legacyCheck = await verifyPassword('legacy123', 'legacy123');
  assert.deepEqual(legacyCheck, { valid: true, needsRehash: true });

  const store: MemoryStore = {
    records: [makeRecord({ branch: 'Sompok', date: '2026-12-10' })],
    transfers: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const ownerUser = {
    id: 'usr_owner_health',
    username: 'owner',
    passwordHash: hashed,
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  const kasirUser = {
    id: 'usr_kasir_health',
    username: 'kasir.sompok',
    passwordHash: hashed,
    name: 'Kasir Sompok',
    email: 'sompok@tehkota.com',
    role: 'kasir' as const,
    branch: 'Sompok' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) =>
    id === ownerUser.id ? structuredClone(ownerUser) : id === kasirUser.id ? structuredClone(kasirUser) : undefined
  );
  t.mock.method(db, 'getHealthCounts', async () => ({ recordsCount: 1, transfersCount: 0, usersCount: 2 }));
  t.mock.method(db, 'getStorageInfo', () => ({
    mode: 'postgresql' as const,
    isVercel: false,
    hasDatabaseUrl: true,
    persistentCloud: true,
    ephemeralWarning: false,
    initError: 'SENSITIVE_CONN_STRING_DETAIL',
  }));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 2. CORS ketat: Origin asing ditolak 403 & tanpa wildcard '*'
    const evilPreflight = await fetch(`${baseUrl}/api/records`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil-attacker.example' },
    });
    assert.equal(evilPreflight.status, 403);
    assert.equal(evilPreflight.headers.get('access-control-allow-origin'), null);

    const sameOriginRes = await fetch(`${baseUrl}/api/version`, {
      headers: { Origin: baseUrl },
    });
    assert.equal(sameOriginRes.status, 200);
    assert.equal(sameOriginRes.headers.get('access-control-allow-origin'), baseUrl);

    // 3. Public /api & /api/health hanya mengembalikan { status: 'ok', timestamp }
    const pubHealth = await fetch(`${baseUrl}/api/health`);
    assert.equal(pubHealth.status, 200);
    const pubJson = await pubHealth.json();
    assert.equal(pubJson.status, 'ok');
    assert.equal(pubJson.storage, undefined);
    assert.equal(pubJson.recordsCount, undefined);
    assert.equal(pubJson.defaultSecretWarning, undefined);
    assert.equal(pubJson.initError, undefined);

    const pubRoot = await fetch(`${baseUrl}/api`);
    assert.equal(pubRoot.status, 200);
    const pubRootJson = await pubRoot.json();
    assert.equal(pubRootJson.storage, undefined);

    // 4. Kasir terautentikasi melihat storage sanitized (tanpa initError, hasDatabaseUrl, recordsCount)
    const kasirToken = signSessionToken(kasirUser);
    const kasirHealth = await fetch(`${baseUrl}/api/health`, {
      headers: { Authorization: `Bearer ${kasirToken}` },
    });
    assert.equal(kasirHealth.status, 200);
    const kasirHealthJson = await kasirHealth.json();
    assert.equal(kasirHealthJson.storage?.persistentCloud, true);
    assert.equal(kasirHealthJson.storage?.initError, undefined);
    assert.equal(kasirHealthJson.storage?.hasDatabaseUrl, undefined);
    assert.equal(kasirHealthJson.recordsCount, undefined);

    // 5. Admin terautentikasi mendapat recordsCount tanpa initError atau hasDatabaseUrl
    const ownerToken = signSessionToken(ownerUser);
    const ownerHealth = await fetch(`${baseUrl}/api/health`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(ownerHealth.status, 200);
    const ownerHealthJson = await ownerHealth.json();
    assert.equal(ownerHealthJson.recordsCount, 1);
    assert.equal(ownerHealthJson.storage?.initError, undefined);
    assert.equal(ownerHealthJson.storage?.hasDatabaseUrl, undefined);
  } finally {
    clearRateLimits();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Tahap 3: Optimasi sinkronisasi SSE & polling, polling_only pada Workers, storage & syncMode pada respon auth, dan pemulihan polling', async (t) => {
  clearAuthUserCache();
  clearRateLimits();

  // 1. Verifikasi getServerSyncMode
  const prevWorkersEnv = process.env.CLOUDFLARE_WORKERS;
  const prevVercelEnv = process.env.VERCEL;
  try {
    delete process.env.CLOUDFLARE_WORKERS;
    delete process.env.VERCEL;
    assert.equal(getServerSyncMode(), 'sse', 'Default Node.js harus menggunakan sse');

    process.env.CLOUDFLARE_WORKERS = '1';
    assert.equal(getServerSyncMode(), 'polling_only', 'Cloudflare Workers harus otomatis polling_only');

    delete process.env.CLOUDFLARE_WORKERS;
    process.env.VERCEL = '1';
    assert.equal(getServerSyncMode(), 'polling_only', 'Vercel serverless harus otomatis polling_only');
  } finally {
    if (prevWorkersEnv !== undefined) process.env.CLOUDFLARE_WORKERS = prevWorkersEnv;
    else delete process.env.CLOUDFLARE_WORKERS;
    if (prevVercelEnv !== undefined) process.env.VERCEL = prevVercelEnv;
    else delete process.env.VERCEL;
  }

  // Siapkan mock database
  const passwordHash = await hashPassword('AdminOwnerSecretPass99');
  const mockUsers = [
    {
      id: 'owner-t3',
      username: 'owner_t3',
      name: 'Owner Teh Kota',
      passwordHash,
      role: 'admin',
      branch: 'All',
      active: true,
    },
    {
      id: 'kasir-sompok-t3',
      username: 'kasir_sompok',
      name: 'Kasir Sompok',
      role: 'kasir',
      branch: 'Sompok',
      active: true,
    },
    {
      id: 'kasir-suyudono-t3',
      username: 'kasir_suyudono',
      name: 'Kasir Suyudono',
      role: 'kasir',
      branch: 'Suyudono',
      active: true,
    },
  ];

  const testStore: MemoryStore = {
    records: [],
    transfers: [
      {
        id: 'tr-t3-1',
        transferNumber: 'TR-T3-001',
        date: '2026-12-17',
        senderBranch: 'Sompok',
        receiverBranch: 'Suyudono',
        senderName: 'Kasir Sompok',
        status: 'Menunggu Diterima',
        items: [{ id: 'ti-1', itemName: 'CUP', unit: 'pcs', sentQty: 100 }],
        createdBy: 'kasir-sompok-t3',
        stockAppliedToSender: true,
        stockAppliedToReceiver: false,
        createdAt: '2026-12-17T10:00:00.000Z',
        updatedAt: '2026-12-17T10:00:00.000Z',
      },
    ],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, testStore);
  t.mock.method(db, 'getUserByUsername', async (username: string) => {
    const found = mockUsers.find((u) => u.username === username);
    return found ? structuredClone(found) : undefined;
  });
  t.mock.method(db, 'getUserById', async (id: string) => {
    const found = mockUsers.find((u) => u.id === id);
    return found ? structuredClone(found) : undefined;
  });
  t.mock.method(db, 'getUsers', async () => mockUsers.map((u) => structuredClone(u)));
  t.mock.method(db, 'getActiveKasirByBranchWithRevocation', async (branch: Branch) => {
    const found = mockUsers.find((u) => u.branch === branch && u.role === 'kasir' && u.active);
    return found ? { user: structuredClone(found), revokedBeforeMs: 0 } : null;
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 2. Login Owner: respons memuat storage dan syncMode langsung
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner_t3', password: 'AdminOwnerSecretPass99' }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.ok(loginJson.token);
    assert.equal(loginJson.user.username, 'owner_t3');
    assert.ok(loginJson.syncMode);
    assert.ok(loginJson.storage);
    assert.equal(typeof loginJson.storage.mode, 'string');
    assert.equal(typeof loginJson.storage.persistentCloud, 'boolean');

    // 3. Quick Login Kasir Sompok & Suyudono: respons memuat storage dan syncMode langsung
    const qSompokRes = await fetch(`${baseUrl}/api/auth/quick-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: 'Sompok' }),
    });
    assert.equal(qSompokRes.status, 200);
    const qSompokJson = await qSompokRes.json();
    assert.ok(qSompokJson.token);
    assert.equal(qSompokJson.user.branch, 'Sompok');
    assert.ok(qSompokJson.syncMode);
    assert.ok(qSompokJson.storage);

    const qSuyudonoRes = await fetch(`${baseUrl}/api/auth/quick-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: 'Suyudono' }),
    });
    assert.equal(qSuyudonoRes.status, 200);
    const qSuyudonoJson = await qSuyudonoRes.json();
    assert.ok(qSuyudonoJson.token);
    assert.equal(qSuyudonoJson.user.branch, 'Suyudono');
    assert.ok(qSuyudonoJson.syncMode);
    assert.ok(qSuyudonoJson.storage);

    // 4. GET /api/auth/me memuat storage dan syncMode
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${loginJson.token}` },
    });
    assert.equal(meRes.status, 200);
    const meJson = await meRes.json();
    assert.ok(meJson.storage);
    assert.ok(meJson.syncMode);

    // 5. Cloudflare Workers environment: stream-ticket mengembalikan polling_only dan tiket null
    process.env.CLOUDFLARE_WORKERS = '1';
    const ticketRes = await fetch(`${baseUrl}/api/sync/stream-ticket`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${loginJson.token}`,
        'Content-Type': 'application/json',
      },
    });
    assert.equal(ticketRes.status, 200);
    const ticketJson = await ticketRes.json();
    assert.equal(ticketJson.syncMode, 'polling_only');
    assert.equal(ticketJson.ticket, null);

    // 6. Cloudflare Workers environment: GET /api/sync/stream langsung kirim polling_only dan tutup koneksi
    const streamRes = await fetch(`${baseUrl}/api/sync/stream`, {
      headers: { Authorization: `Bearer ${loginJson.token}` },
    });
    assert.equal(streamRes.status, 200);
    const streamBody = await streamRes.text();
    assert.ok(streamBody.includes('polling_only'));

    // 7. Polling multi-device & transfer data
    delete process.env.CLOUDFLARE_WORKERS;
    const pollRes = await fetch(`${baseUrl}/api/sync/poll?branch=All`, {
      headers: { Authorization: `Bearer ${loginJson.token}` },
    });
    assert.equal(pollRes.status, 200);
    const pollJson = await pollRes.json();
    assert.ok(Array.isArray(pollJson.transfers));
    assert.equal(pollJson.transfers.length, 1);
    assert.equal(pollJson.transfers[0].transferNumber, 'TR-T3-001');
  } finally {
    delete process.env.CLOUDFLARE_WORKERS;
    clearRateLimits();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 4: Rate limiting login, penolakan JWT ?token= URL, SSE short-lived ticket, dan revokasi token saat ganti sandi', async (t) => {
  clearAuthUserCache();
  clearRateLimits();
  const store: MemoryStore = {
    records: [],
    transfers: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const ownerHash = await hashPassword('OwnerPass123');
  const kasirHash = await hashPassword('KasirPass123');
  const ownerUser = {
    id: 'usr_owner_rl',
    username: 'owner_rl',
    passwordHash: ownerHash,
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  const kasirUser = {
    id: 'usr_kasir_rl',
    username: 'kasir_rl',
    passwordHash: kasirHash,
    name: 'Kasir Sompok',
    email: 'sompok@tehkota.com',
    role: 'kasir' as const,
    branch: 'Sompok' as const,
    active: true,
  };
  const usersMap = new Map<string, any>([
    [ownerUser.id, ownerUser],
    [kasirUser.id, kasirUser],
  ]);

  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUsers', async () => Array.from(usersMap.values()).map((u) => structuredClone(u)));
  t.mock.method(db, 'getUserById', async (id: string) => {
    const u = usersMap.get(id);
    return u ? structuredClone(u) : undefined;
  });
  t.mock.method(db, 'getUserByUsername', async (username: string) => {
    const found = Array.from(usersMap.values()).find((u) => u.username === username);
    return found ? structuredClone(found) : undefined;
  });
  t.mock.method(db, 'upsertUser', async (nextUser: any) => {
    usersMap.set(nextUser.id, structuredClone(nextUser));
    return structuredClone(nextUser);
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const ownerToken = signSessionToken(ownerUser);

  try {
    // 1. Query param ?token= ditolak (401) pada endpoint REST
    const kasirToken = signSessionToken(kasirUser);
    const queryTokenRes = await fetch(`${baseUrl}/api/records?token=${encodeURIComponent(kasirToken)}`);
    assert.equal(queryTokenRes.status, 401);

    // 2. SSE stream-ticket menerbitkan tiket singkat 60 detik; tiket DITOLAK pada REST (/api/records)
    const ticketRes = await fetch(`${baseUrl}/api/sync/stream-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${kasirToken}` },
    });
    assert.equal(ticketRes.status, 200);
    const ticketJson = await ticketRes.json();
    assert.ok(String(ticketJson.ticket).startsWith('tks1.'));
    assert.equal(verifySseTicket(ticketJson.ticket).valid, true);
    assert.equal(verifySessionToken(ticketJson.ticket).valid, false);

    const restWithTicketRes = await fetch(`${baseUrl}/api/records`, {
      headers: { Authorization: `Bearer ${ticketJson.ticket}` },
    });
    assert.equal(restWithTicketRes.status, 401);

    // 3. SSE endpoint menolak ?token=sessionJWT namun menerima ?ticket=
    const sseWithRawJwt = await fetch(`${baseUrl}/api/sync/stream?branch=Sompok&token=${encodeURIComponent(kasirToken)}`);
    assert.equal(sseWithRawJwt.status, 401);

    const controller = new AbortController();
    const sseWithTicket = await fetch(
      `${baseUrl}/api/sync/stream?branch=Sompok&ticket=${encodeURIComponent(ticketJson.ticket)}`,
      { signal: controller.signal }
    );
    assert.equal(sseWithTicket.status, 200);
    assert.match(sseWithTicket.headers.get('content-type') || '', /text\/event-stream/);
    controller.abort();

    // 4. Perubahan kata sandi langsung merevokasi token JWT sebelumnya
    await new Promise((r) => setTimeout(r, 10));
    const pwChangeRes = await fetch(`${baseUrl}/api/users/${kasirUser.id}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ password: 'NewKasirPass999' }),
    });
    assert.equal(pwChangeRes.status, 200);

    const oldTokenAfterReset = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${kasirToken}` },
    });
    assert.equal(oldTokenAfterReset.status, 401);

    // Login ulang dengan password baru berhasil & token baru valid
    const reloginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: kasirUser.username, password: 'NewKasirPass999' }),
    });
    assert.equal(reloginRes.status, 200);
    const reloginJson = await reloginRes.json();
    const meWithNewToken = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${reloginJson.token}` },
    });
    assert.equal(meWithNewToken.status, 200);

    // 5. Rate limiter pada /api/auth/login mengembalikan 429 setelah batas terlampaui
    // Sementara /api/sync/poll tetap tidak terblokir walaupun dipanggil 25x berurutan
    for (let i = 0; i < 25; i++) {
      const pollRes = await fetch(`${baseUrl}/api/sync/poll?branch=Sompok`, {
        headers: { Authorization: `Bearer ${reloginJson.token}` },
      });
      assert.equal(pollRes.status, 200);
    }

    let got429 = false;
    for (let i = 0; i < 20; i++) {
      const attempt = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: kasirUser.username, password: 'wrong' }),
      });
      if (attempt.status === 429) {
        got429 = true;
        assert.ok(Number(attempt.headers.get('retry-after')) >= 1);
        break;
      }
    }
    assert.equal(got429, true, 'Login brute-force wajib terkena HTTP 429');
  } finally {
    clearRateLimits();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Stage 4: RBAC memisahkan cabang sambil mengizinkan kasir edit/hapus/sync rekapan FINAL cabangnya sendiri dengan audit trail & Quick Login 1-klik tetap tanpa PIN', async (t) => {
  clearAuthUserCache();
  clearRateLimits();
  const finalRec = makeRecord({
    id: 'rek_sompok_20261205',
    branch: 'Sompok',
    date: '2026-12-05',
    status: 'saved',
    omsetAkhir: 1500000,
    totalOmset: 1500000,
  });
  const draftRec = makeRecord({
    id: 'rek_sompok_20261215',
    branch: 'Sompok',
    date: '2026-12-15',
    status: 'draft',
    omsetAkhir: 500000,
    totalOmset: 500000,
  });

  const store: MemoryStore = {
    records: [finalRec, draftRec],
    transfers: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const ownerUser = {
    id: 'usr_owner_rbac',
    username: 'owner_rbac',
    passwordHash: 'x',
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  const kasirSompok = {
    id: 'usr_sompok_rbac',
    username: 'kasir.sompok',
    passwordHash: 'x',
    name: 'Kasir Sompok',
    email: 'sompok@tehkota.com',
    role: 'kasir' as const,
    branch: 'Sompok' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUsers', async () => [structuredClone(ownerUser), structuredClone(kasirSompok)]);
  t.mock.method(db, 'getUserById', async (id: string) =>
    id === ownerUser.id ? structuredClone(ownerUser) : id === kasirSompok.id ? structuredClone(kasirSompok) : undefined
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const ownerToken = signSessionToken(ownerUser);

  try {
    // 1. Quick Login kasir tetap 1 klik tanpa PIN dan mengembalikan token kasir
    const quickRes = await fetch(`${baseUrl}/api/auth/quick-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: 'Sompok' }),
    });
    assert.equal(quickRes.status, 200);
    const quickJson = await quickRes.json();
    assert.equal(quickJson.user.role, 'kasir');
    assert.equal(quickJson.user.branch, 'Sompok');
    const kasirToken = quickJson.token;

    // 2. Kasir Sompok DIIZINKAN mengubah data FINAL cabangnya sendiri lewat POST /api/records -> 200 & audit tercatat
    const kasirOverwriteFinal = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${kasirToken}`,
      },
      body: JSON.stringify({
        ...finalRec,
        status: 'saved',
        omsetAkhir: 1600000,
        forceOverwrite: true,
      }),
    });
    assert.equal(kasirOverwriteFinal.status, 200);
    assert.equal(store.records.find((r) => r.id === finalRec.id)?.omsetAkhir, 1600000);
    assert.ok(store.auditLogs.some((l) => l.recordId === finalRec.id && l.branch === 'Sompok'));

    // 2b. Draf lama tetap TIDAK boleh menurunkan status FINAL menjadi draft -> 409 already_finalized
    const kasirDowngradeFinal = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${kasirToken}`,
      },
      body: JSON.stringify({
        ...finalRec,
        status: 'draft',
        omsetAkhir: 111,
        forceOverwrite: true,
      }),
    });
    assert.equal(kasirDowngradeFinal.status, 409);
    assert.equal((await kasirDowngradeFinal.json()).conflictType, 'already_finalized');
    assert.equal(store.records.find((r) => r.id === finalRec.id)?.status, 'saved');

    // 3. Kasir Sompok DIIZINKAN menyinkronkan revisi FINAL cabangnya sendiri lewat /api/sync
    const kasirSyncFinal = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${kasirToken}`,
      },
      body: JSON.stringify({
        queue: [
          {
            id: 'q_final_1',
            action: 'save_record',
            queuedAt: new Date(Date.now() + 5000).toISOString(),
            record: {
              ...finalRec,
              status: 'saved',
              omsetAkhir: 1650000,
            },
          },
        ],
      }),
    });
    assert.equal(kasirSyncFinal.status, 200);
    const syncJson = await kasirSyncFinal.json();
    assert.equal(syncJson.synced, 1);
    assert.equal(syncJson.skippedFinalized, 0);
    assert.equal(store.records.find((r) => r.id === finalRec.id)?.omsetAkhir, 1650000);

    // 3b. Draf offline di /api/sync tetap TIDAK boleh menurunkan status FINAL menjadi draft
    const kasirSyncDraftDowngrade = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${kasirToken}`,
      },
      body: JSON.stringify({
        queue: [
          {
            id: 'q_draft_downgrade_1',
            action: 'save_record',
            queuedAt: new Date(Date.now() + 6000).toISOString(),
            record: {
              ...finalRec,
              status: 'draft',
              omsetAkhir: 111,
            },
          },
        ],
      }),
    });
    assert.equal(kasirSyncDraftDowngrade.status, 200);
    const downgradeSyncJson = await kasirSyncDraftDowngrade.json();
    assert.equal(downgradeSyncJson.skippedFinalized, 1);
    assert.equal(store.records.find((r) => r.id === finalRec.id)?.status, 'saved');

    // 4. Kasir Sompok TETAP DILARANG mengakses/mengedit/menghapus data Cabang Suyudono -> 403
    const suyudonoFinal = makeRecord({
      id: 'rek_suyudono_20261215',
      branch: 'Suyudono',
      date: '2026-12-15',
      status: 'saved',
      omsetAkhir: 900000,
    });
    store.records.push(suyudonoFinal);

    const crossEdit = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${kasirToken}`,
      },
      body: JSON.stringify({
        ...suyudonoFinal,
        status: 'saved',
        omsetAkhir: 123,
        forceOverwrite: true,
      }),
    });
    assert.equal(crossEdit.status, 403);

    const crossDelete = await fetch(`${baseUrl}/api/records/${suyudonoFinal.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${kasirToken}` },
    });
    assert.equal(crossDelete.status, 403);
    assert.ok(store.records.find((r) => r.id === suyudonoFinal.id));

    // 5. Kasir Sompok DIIZINKAN menghapus data FINAL cabangnya sendiri lewat DELETE /api/records/:id -> 200 & audit tercatat
    const kasirDeleteFinal = await fetch(`${baseUrl}/api/records/${finalRec.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${kasirToken}` },
    });
    assert.equal(kasirDeleteFinal.status, 200);
    assert.equal(store.records.find((r) => r.id === finalRec.id), undefined);
    assert.ok(
      store.auditLogs.some(
        (l) => l.recordId === finalRec.id && l.changes?.some((c) => c.field === 'delete')
      )
    );

    // 6. Owner (admin) tetap berwenang penuh mengubah data FINAL di kedua cabang
    const ownerEditFinal = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        ...suyudonoFinal,
        status: 'saved',
        omsetAkhir: 1750000,
        forceOverwrite: true,
      }),
    });
    assert.equal(ownerEditFinal.status, 200);
    assert.equal(store.records.find((r) => r.id === suyudonoFinal.id)?.omsetAkhir, 1750000);

    // 7. Kasir tetap dapat mengedit rekapan yang masih berstatus DRAF miliknya sendiri
    const kasirEditDraft = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${kasirToken}`,
      },
      body: JSON.stringify({
        ...draftRec,
        status: 'draft',
        omsetAkhir: 650000,
      }),
    });
    assert.equal(kasirEditDraft.status, 200);
    assert.equal(store.records.find((r) => r.id === draftRec.id)?.omsetAkhir, 650000);
  } finally {
    clearRateLimits();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Quick Login asli: Sompok & Suyudono langsung masuk 1 klik tanpa PIN/pairing/approval, Owner login normal, endpoint /api/devices dihapus', async (t) => {
  clearRateLimits();
  clearAuthUserCache();
  const store: MemoryStore = {
    records: [],
    auditLogs: [],
    closingLogs: [],
    transfers: [],
    backups: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const ownerUser = {
    id: 'usr_owner_ql',
    username: 'Tehkota321',
    passwordHash: await hashPassword('OwnerRahasia123!'),
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  const kasirSompok = {
    id: 'usr_sompok_ql',
    username: 'kasir.sompok',
    passwordHash: await hashPassword('sompok123'),
    name: 'Kasir Sompok',
    email: 'sompok@tehkota.com',
    role: 'kasir' as const,
    branch: 'Sompok' as const,
    active: true,
  };
  const kasirSuyudono = {
    id: 'usr_suyudono_ql',
    username: 'kasir.suyudono',
    passwordHash: await hashPassword('suyudono123'),
    name: 'Kasir Suyudono',
    email: 'suyudono@tehkota.com',
    role: 'kasir' as const,
    branch: 'Suyudono' as const,
    active: true,
  };
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUsers', async () => [
    structuredClone(ownerUser),
    structuredClone(kasirSompok),
    structuredClone(kasirSuyudono),
  ]);
  t.mock.method(db, 'getUserById', async (id: string) =>
    [ownerUser, kasirSompok, kasirSuyudono].find((u) => u.id === id)
  );
  t.mock.method(db, 'getUserByUsername', async (username: string) =>
    [ownerUser, kasirSompok, kasirSuyudono].find((u) => u.username === username)
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Quick Login Sompok & Suyudono langsung masuk hanya dengan { branch } tanpa deviceId/token/pairing
    const qSompok = await fetch(`${baseUrl}/api/auth/quick-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: 'Sompok' }),
    });
    assert.equal(qSompok.status, 200);
    const jSompok = await qSompok.json();
    assert.ok(jSompok.token);
    assert.equal(jSompok.user.branch, 'Sompok');
    assert.equal(jSompok.user.role, 'kasir');
    assert.equal('deviceAuth' in jSompok, false);

    const qSuyudono = await fetch(`${baseUrl}/api/auth/quick-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: 'Suyudono' }),
    });
    assert.equal(qSuyudono.status, 200);
    const jSuyudono = await qSuyudono.json();
    assert.ok(jSuyudono.token);
    assert.equal(jSuyudono.user.branch, 'Suyudono');
    assert.equal(jSuyudono.user.role, 'kasir');
    assert.equal('deviceAuth' in jSuyudono, false);

    // Tidak ada metadata qd_device atau qd_pairing yang ditulis
    assert.equal(Object.keys(store.meta).some((k) => k.startsWith('qd_')), false);

    // 2. Login Owner tetap normal
    const loginOwner = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Tehkota321', password: 'OwnerRahasia123!' }),
    });
    assert.equal(loginOwner.status, 200);
    const ownerJson = await loginOwner.json();
    assert.ok(ownerJson.token);
    assert.equal(ownerJson.user.role, 'admin');

    // 3. Health Owner tidak menyertakan pendingDevicesCount / deviceAuthMode
    const healthRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Authorization: `Bearer ${ownerJson.token}` },
    });
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal('deviceAuthMode' in healthJson, false);
    assert.equal('pendingDevicesCount' in healthJson, false);

    // 4. Seluruh endpoint Device-Bound / pairing sudah dihapus (404)
    const devList = await fetch(`${baseUrl}/api/devices`, {
      headers: { Authorization: `Bearer ${ownerJson.token}` },
    });
    assert.equal(devList.status, 404);

    const devPair = await fetch(`${baseUrl}/api/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'TK-ABCD-EFGH-IJKL' }),
    });
    assert.equal(devPair.status, 404);

    // 4b. Endpoint Analisis AI sudah dihapus total (404)
    const aiEndpoint = await fetch(`${baseUrl}/api/ai/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerJson.token}`,
      },
      body: JSON.stringify({ branches: ['Sompok'] }),
    });
    assert.equal(aiEndpoint.status, 404);

    // 5. Sinkronisasi Sompok & Suyudono ke Owner tetap berjalan normal
    const rSompok = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jSompok.token}`,
      },
      body: JSON.stringify({
        id: 'rek_sompok_clean_sync',
        branch: 'Sompok',
        date: '2026-12-17',
        status: 'draft',
        stocks: createInitialStockRows(),
        expenses: [],
        totalOmset: 400000,
        qris: 100000,
      }),
    });
    const rSuyudono = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${jSuyudono.token}`,
      },
      body: JSON.stringify({
        id: 'rek_suyudono_clean_sync',
        branch: 'Suyudono',
        date: '2026-12-17',
        status: 'draft',
        stocks: createInitialStockRows(),
        expenses: [],
        totalOmset: 350000,
        qris: 50000,
      }),
    });
    assert.equal(rSompok.status, 200);
    assert.equal(rSuyudono.status, 200);

    const ownerPoll = await fetch(`${baseUrl}/api/sync/poll?branch=All`, {
      headers: { Authorization: `Bearer ${ownerJson.token}` },
    });
    assert.equal(ownerPoll.status, 200);
    const pollJson = await ownerPoll.json();
    const branches = new Set((pollJson.records || []).map((r: RekapRecord) => r.branch));
    assert.ok(branches.has('Sompok'));
    assert.ok(branches.has('Suyudono'));
  } finally {
    clearRateLimits();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Tahap 1: PBKDF2-SHA256 25.000 iterasi, kompatibilitas scrypt$ dengan needsRehash, upgrade otomatis Owner di Node.js, dan guard Workers aman', async (t) => {
  clearAuthUserCache();
  clearRateLimits();

  // 1. Format hash PBKDF2 baru (salt 16 byte = 32 hex, output 256-bit = 64 hex) dan garam acak unik
  const hashA = await hashPassword('OwnerSecret#2026');
  const hashB = await hashPassword('OwnerSecret#2026');
  assert.notEqual(hashA, hashB);
  const partsA = hashA.split('$');
  assert.equal(partsA.length, 4);
  assert.equal(partsA[0], 'pbkdf2_sha256');
  assert.equal(partsA[1], '25000');
  assert.match(partsA[2], /^[0-9a-f]{32}$/);
  assert.match(partsA[3], /^[0-9a-f]{64}$/);

  assert.deepEqual(await verifyPassword('OwnerSecret#2026', hashA), { valid: true, needsRehash: false });
  assert.deepEqual(await verifyPassword('SalahPassword', hashA), { valid: false, needsRehash: false });
  assert.deepEqual(
    await verifyPassword('OwnerSecret#2026', `pbkdf2_sha256$9999999$${partsA[2]}$${partsA[3]}`),
    { valid: false, needsRehash: false }
  );
  assert.deepEqual(
    await verifyPassword('OwnerSecret#2026', 'pbkdf2_sha256$25000$short$invalidhex'),
    { valid: false, needsRehash: false }
  );

  // 2. Hash scrypt$ legacy di Node.js: terverifikasi & menandai needsRehash=true (salah -> needsRehash=false)
  const legacySalt = crypto.randomBytes(16).toString('hex');
  const legacyDerived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt('OwnerLegacyPass!99', legacySalt, SCRYPT_KEYLEN, SCRYPT_OPTIONS, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  const legacyScryptHash = `scrypt$${legacySalt}$${legacyDerived.toString('hex')}`;

  assert.deepEqual(await verifyPassword('OwnerLegacyPass!99', legacyScryptHash), {
    valid: true,
    needsRehash: true,
  });
  assert.deepEqual(await verifyPassword('WrongLegacyPass', legacyScryptHash), {
    valid: false,
    needsRehash: false,
  });

  // 3. Guard Workers: jangan eksekusi scrypt berat di Workers, tolak aman tanpa error CPU atau mengunci akun
  await assert.rejects(
    () => verifyPassword('OwnerLegacyPass!99', legacyScryptHash, { allowLegacyScrypt: false }),
    (err: unknown) => err instanceof LegacyHashUnsupportedInWorkersError && err.statusCode === 503
  );

  // 4. End-to-end login Owner: password salah tidak mengubah hash; login benar di Node meng-upgrade ke PBKDF2 tanpa ganti password;
  //    Workers environment menolak scrypt 503 secara aman sebelum upgrade dan langsung bisa login setelah upgrade ke PBKDF2
  const store: MemoryStore = {
    records: [],
    transfers: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const ownerRecord = {
    id: 'usr_owner_tahap1',
    username: 'owner_t1',
    passwordHash: legacyScryptHash,
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };
  let savedOwner = structuredClone(ownerRecord);

  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserByUsername', async (u: string) =>
    u === savedOwner.username ? structuredClone(savedOwner) : undefined
  );
  t.mock.method(db, 'getUserById', async (id: string) =>
    id === savedOwner.id ? structuredClone(savedOwner) : undefined
  );
  t.mock.method(db, 'upsertUser', async (nextUser: any) => {
    savedOwner = structuredClone(nextUser);
    return structuredClone(savedOwner);
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const prevWorkersEnv = process.env.CLOUDFLARE_WORKERS;

  try {
    // Password salah: 401 dan hash scrypt lama tetap utuh (tidak diubah/dikunci)
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner_t1', password: 'PasswordSalah' }),
    });
    assert.equal(badLogin.status, 401);
    assert.equal(savedOwner.passwordHash, legacyScryptHash);
    assert.equal(savedOwner.active, true);

    // Simulasi Workers Free saat hash masih scrypt$: gagal aman 503 dan tidak mengunci Owner
    process.env.CLOUDFLARE_WORKERS = '1';
    const workersBeforeUpgrade = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner_t1', password: 'OwnerLegacyPass!99' }),
    });
    assert.equal(workersBeforeUpgrade.status, 503);
    assert.equal(savedOwner.passwordHash, legacyScryptHash);
    assert.equal(savedOwner.active, true);

    // Kembali ke Node.js: login dengan password yang sama berhasil 200 dan otomatis meng-upgrade hash ke pbkdf2_sha256$25000$
    delete process.env.CLOUDFLARE_WORKERS;
    const nodeUpgradeLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner_t1', password: 'OwnerLegacyPass!99' }),
    });
    assert.equal(nodeUpgradeLogin.status, 200);
    const upgradeJson = await nodeUpgradeLogin.json();
    assert.ok(upgradeJson.token);
    assert.equal(upgradeJson.user?.role, 'admin');
    assert.ok(savedOwner.passwordHash.startsWith('pbkdf2_sha256$25000$'));

    // Setelah ter-upgrade ke PBKDF2, login Owner di Workers juga berhasil 200 dengan password yang sama
    process.env.CLOUDFLARE_WORKERS = '1';
    const workersAfterUpgrade = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner_t1', password: 'OwnerLegacyPass!99' }),
    });
    assert.equal(workersAfterUpgrade.status, 200);
    const workersJson = await workersAfterUpgrade.json();
    assert.ok(workersJson.token);
    assert.equal(workersJson.user?.username, 'owner_t1');
  } finally {
    if (prevWorkersEnv === undefined) {
      delete process.env.CLOUDFLARE_WORKERS;
    } else {
      process.env.CLOUDFLARE_WORKERS = prevWorkersEnv;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Tahap 2: Abstraksi per-request pg.Client, penutupan koneksi, larangan fallback JSON di produksi, batch upsert closing, dan query auth terpadu', async (t) => {
  clearAuthUserCache();
  clearRateLimits();

  // 1. Abstraksi koneksi per-request (withDatabaseClient) mengikat client dan mengembalikan data tanpa kebocoran
  let queryExecuted = 0;
  let connectionClosed = false;
  const mockScopedClient = {
    query: async (text: string, params?: any[]) => {
      queryExecuted += 1;
      if (text.includes('tk_users')) {
        return {
          rows: [
            {
              id: 'usr_scoped_test',
              username: 'kasir.scoped',
              password_hash: 'hash123',
              name: 'Kasir Scoped',
              email: 'scoped@tehkota.com',
              role: 'kasir',
              branch: 'Sompok',
              active: true,
              updated_at: '2026-12-17T00:00:00.000Z',
              revoked_raw: '1700000000000',
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    end: async () => {
      connectionClosed = true;
    },
  };

  await withDatabaseClient(mockScopedClient as any, async () => {
    // Di dalam scope, client scoped aktif
    assert.equal(db.getActiveClient(), mockScopedClient);
    assert.equal(db.isPostgresActive(), true);

    const userWithRev = await db.getUserByIdWithRevocation('usr_scoped_test');
    assert.ok(userWithRev);
    assert.equal(userWithRev.user.username, 'kasir.scoped');
    assert.equal(userWithRev.revokedBeforeMs, 1700000000000);
  });

  // Di luar scope, client scoped otomatis lepas (tidak bocor ke request lain)
  assert.equal(db.getActiveClient(), null);
  assert.equal(queryExecuted, 1);

  // 2. Proteksi produksi: Jika mode produksi / Hyperdrive aktif, kegagalan koneksi PostgreSQL melempar DatabaseUnavailableError 503 (bukan fallback JSON)
  const prevNodeEnv = process.env.NODE_ENV;
  const prevPreventFallback = process.env.PREVENT_DB_FALLBACK;
  try {
    process.env.NODE_ENV = 'production';
    process.env.PREVENT_DB_FALLBACK = '1';
    assert.equal(isProductionLike(), true);

    // query() tanpa pool/client melempar DatabaseUnavailableError
    await assert.rejects(
      async () => {
        // Panggil query langsung pada instance db yang tidak memiliki pool/client aktif
        await (db as any).query('SELECT 1');
      },
      (err: any) => err instanceof DatabaseUnavailableError && err.statusCode === 503
    );
  } finally {
    if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv;
    else delete process.env.NODE_ENV;
    if (prevPreventFallback !== undefined) process.env.PREVENT_DB_FALLBACK = prevPreventFallback;
    else delete process.env.PREVENT_DB_FALLBACK;
  }

  // 3. Mode development/test tetap mempertahankan fallback lokal
  delete process.env.PREVENT_DB_FALLBACK;
  delete process.env.NODE_ENV;
  assert.equal(isProductionLike(), false);

  // 4. Inisialisasi: shouldSkipSchemaBootstrap aktif di Cloudflare Workers atau SKIP_DB_BOOTSTRAP
  const prevBootstrap = process.env.SKIP_DB_BOOTSTRAP;
  try {
    process.env.SKIP_DB_BOOTSTRAP = '1';
    assert.equal(shouldSkipSchemaBootstrap(), true);
  } finally {
    if (prevBootstrap !== undefined) process.env.SKIP_DB_BOOTSTRAP = prevBootstrap;
    else delete process.env.SKIP_DB_BOOTSTRAP;
  }

  // 5. Batch upsert di cascadeSubsequentRecords & recalculateBranchChainAfterDelete memanggil db.upsertRecordsBatch
  const day1Stocks = createInitialStockRows({ CUP: 200 });
  day1Stocks.find((s) => s.name === 'CUP')!.st = 250;
  const day2Stocks = createInitialStockRows({ CUP: 100 });
  const day3Stocks = createInitialStockRows({ CUP: 50 });

  const testStore: MemoryStore = {
    records: [
      makeRecord({ branch: 'Sompok', date: '2026-12-11', status: 'saved', stocks: day1Stocks }),
      makeRecord({ branch: 'Sompok', date: '2026-12-12', status: 'saved', stocks: day2Stocks }),
      makeRecord({ branch: 'Sompok', date: '2026-12-13', status: 'draft', stocks: day3Stocks }),
    ],
    transfers: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, testStore);

  const upsertRecordsBatchSpy = db.upsertRecordsBatch as unknown as test.Mock<typeof db.upsertRecordsBatch>;
  const beforeBatchCalls = upsertRecordsBatchSpy.mock.callCount();

  const cascaded = await cascadeSubsequentRecords('Sompok', '2026-12-11', day1Stocks);
  assert.equal(cascaded.length, 2);
  // Keduanya di-upsert sekaligus dalam 1 batch call (bukan Promise.all N kali)
  assert.equal(upsertRecordsBatchSpy.mock.callCount(), beforeBatchCalls + 1);

  // 6. getCarryoverForDate hanya mengeksekusi 1 query getRecords saat recentPrior sudah memiliki record final
  const getRecordsSpy = db.getRecords as unknown as test.Mock<typeof db.getRecords>;
  const beforeGetRecordsCalls = getRecordsSpy.mock.callCount();
  const carry = await getCarryoverForDate('Sompok', '2026-12-14');
  assert.equal(carry.hasPrevious, true);
  assert.equal(carry.previousDate, '2026-12-12');
  assert.equal(carry.stocks['CUP'], 250);
  // Hanya 1 query (query kedua dengan status: 'final' dilewati)
  assert.equal(getRecordsSpy.mock.callCount(), beforeGetRecordsCalls + 1);

  // 7. Quick Login 1-klik untuk Sompok dan Suyudono tetap berfungsi sempurna tanpa PIN/password
  const kasirUserSompok = {
    id: 'usr_sompok_t2',
    username: 'kasir.sompok',
    passwordHash: 'hash',
    name: 'Kasir Sompok',
    email: 'sompok@tehkota.com',
    role: 'kasir' as const,
    branch: 'Sompok' as const,
    active: true,
  };
  const kasirUserSuyudono = {
    id: 'usr_suyudono_t2',
    username: 'kasir.suyudono',
    passwordHash: 'hash',
    name: 'Kasir Suyudono',
    email: 'suyudono@tehkota.com',
    role: 'kasir' as const,
    branch: 'Suyudono' as const,
    active: true,
  };
  t.mock.method(db, 'getUsers', async () => [structuredClone(kasirUserSompok), structuredClone(kasirUserSuyudono)]);
  t.mock.method(db, 'getUserById', async (id: string) =>
    id === kasirUserSompok.id ? structuredClone(kasirUserSompok) : id === kasirUserSuyudono.id ? structuredClone(kasirUserSuyudono) : undefined
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const qSompok = await fetch(`${baseUrl}/api/auth/quick-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: 'Sompok' }),
    });
    assert.equal(qSompok.status, 200);
    const jSompok = await qSompok.json();
    assert.ok(jSompok.token);
    assert.equal(jSompok.user.branch, 'Sompok');

    const qSuyudono = await fetch(`${baseUrl}/api/auth/quick-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: 'Suyudono' }),
    });
    assert.equal(qSuyudono.status, 200);
    const jSuyudono = await qSuyudono.json();
    assert.ok(jSuyudono.token);
    assert.equal(jSuyudono.user.branch, 'Suyudono');
  } finally {
    clearRateLimits();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Tahap 7: Worker Express JSON adapter (GET/POST/PUT), CORS 204, error handling, dan konfigurasi staging', async (t) => {
  clearAuthUserCache();
  clearRateLimits();

  // 1. Verifikasi wrangler.jsonc memiliki compatibility_flags: ["nodejs_compat"] serta binding & cron utuh
  const wranglerRaw = fs.readFileSync(path.resolve(process.cwd(), 'wrangler.jsonc'), 'utf-8');
  const wranglerCfg = JSON.parse(wranglerRaw);
  assert.ok(Array.isArray(wranglerCfg.compatibility_flags));
  assert.ok(wranglerCfg.compatibility_flags.includes('nodejs_compat'));
  assert.equal(wranglerCfg.assets?.binding, 'ASSETS');
  assert.equal(wranglerCfg.hyperdrive?.[0]?.binding, 'HYPERDRIVE');
  assert.deepEqual(wranglerCfg.triggers?.crons, ['0 15 * * *']);

  // 2. Verifikasi public/_headers memiliki aturan no-cache untuk /registerSW.js dan aset PWA utama
  const headersRaw = fs.readFileSync(path.resolve(process.cwd(), 'public/_headers'), 'utf-8');
  assert.match(headersRaw, /\/registerSW\.js\s+Cache-Control:\s*no-cache,\s*no-store,\s*must-revalidate/);
  assert.match(headersRaw, /\/sw\.js\s+Cache-Control:\s*no-cache,\s*no-store,\s*must-revalidate/);
  assert.match(headersRaw, /\/index\.html\s+Cache-Control:\s*no-cache,\s*no-store,\s*must-revalidate/);

  // 3. Simulasi endpoint melalui worker.fetch() (tanpa server HTTP Node, murni Fetch Handler)
  const ownerPass = 'OwnerTahap7Pass!';
  const ownerHash = await hashPassword(ownerPass);
  const usersList = [
    {
      id: 'usr_owner_t7',
      username: 'Tehkota321',
      passwordHash: ownerHash,
      name: 'Owner Teh Kota',
      email: 'owner@tehkota.com',
      role: 'admin' as const,
      branch: 'All' as const,
      active: true,
    },
    {
      id: 'usr_sompok_t7',
      username: 'kasir.sompok',
      passwordHash: await hashPassword('sompok123'),
      name: 'Kasir Sompok',
      email: 'sompok@tehkota.com',
      role: 'kasir' as const,
      branch: 'Sompok' as const,
      active: true,
    },
    {
      id: 'usr_suyudono_t7',
      username: 'kasir.suyudono',
      passwordHash: await hashPassword('suyudono123'),
      name: 'Kasir Suyudono',
      email: 'suyudono@tehkota.com',
      role: 'kasir' as const,
      branch: 'Suyudono' as const,
      active: true,
    },
  ];

  const store: MemoryStore = {
    records: [],
    transfers: [],
    auditLogs: [],
    closingLogs: [],
    backups: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUsers', async () => usersList.map((u) => structuredClone(u)));
  t.mock.method(db, 'getUserById', async (id: string) => {
    const u = usersList.find((item) => item.id === id);
    return u ? structuredClone(u) : undefined;
  });
  t.mock.method(db, 'getUserByUsername', async (username: string) => {
    const u = usersList.find((item) => item.username.toLowerCase() === username.toLowerCase());
    return u ? structuredClone(u) : undefined;
  });
  t.mock.method(db, 'getUserByUsernameWithRevocation', async (username: string) => {
    const u = usersList.find((item) => item.username.toLowerCase() === username.toLowerCase());
    return u ? { user: structuredClone(u), revokedBeforeMs: 0 } : null;
  });
  t.mock.method(db, 'getUserByIdWithRevocation', async (id: string) => {
    const u = usersList.find((item) => item.id === id);
    return u ? { user: structuredClone(u), revokedBeforeMs: 0 } : null;
  });
  t.mock.method(db, 'getActiveKasirByBranchWithRevocation', async (branch: Branch) => {
    const u = usersList.find((item) => item.branch === branch && item.role === 'kasir' && item.active !== false);
    return u ? { user: structuredClone(u), revokedBeforeMs: 0 } : null;
  });
  t.mock.method(db, 'upsertUser', async (nextUser: any) => {
    const idx = usersList.findIndex((u) => u.id === nextUser.id);
    if (idx >= 0) usersList[idx] = structuredClone(nextUser);
    else usersList.push(structuredClone(nextUser));
    return structuredClone(nextUser);
  });
  t.mock.method(db, 'exportSnapshot', async () => ({
    users: usersList.map((u) => structuredClone(u)),
    records: store.records.map((r) => structuredClone(r)),
    transfers: (store.transfers || []).map((tr) => structuredClone(tr)),
    auditLogs: store.auditLogs.map((a) => structuredClone(a)),
  }));
  t.mock.method(db, 'listBackups', async () => (store.backups || []).map((b) => structuredClone(b)));
  t.mock.method(db, 'createBackup', async (createdBy: string, note: string) => {
    const created = {
      id: `bak_t7_${(store.backups || []).length + 1}`,
      createdAt: new Date().toISOString(),
      createdBy,
      note,
      recordsCount: store.records.length,
      transfersCount: (store.transfers || []).length,
      usersCount: usersList.length,
      snapshot: {
        users: usersList.map((u) => structuredClone(u)),
        records: store.records.map((r) => structuredClone(r)),
        transfers: (store.transfers || []).map((tr) => structuredClone(tr)),
        auditLogs: store.auditLogs.map((a) => structuredClone(a)),
      },
    };
    store.backups!.unshift(created);
    return {
      id: created.id,
      createdAt: created.createdAt,
      createdBy: created.createdBy,
      note: created.note,
      recordsCount: created.recordsCount,
      transfersCount: created.transfersCount,
      usersCount: created.usersCount,
    };
  });
  t.mock.method(db, 'getBackupById', async (id: string) => {
    const found = (store.backups || []).find((b) => b.id === id);
    return found ? structuredClone(found) : undefined;
  });
  t.mock.method(db, 'restoreBackup', async (_id: string, _actor: string, snapshot: any) => {
    store.records = snapshot.records.map((r: any) => structuredClone(r));
    store.transfers = snapshot.transfers.map((tr: any) => structuredClone(tr));
    return {
      restoredRecords: store.records.length,
      restoredTransfers: (store.transfers || []).length,
      restoredUsers: snapshot.users.length,
    };
  });

  const workerEnv = {
    NODE_ENV: 'production',
    AUTH_SECRET: process.env.AUTH_SECRET,
    APP_URL: 'https://tehkota.workers.dev',
    ASSETS: {
      fetch: async () => new Response('<html>SPA Shell</html>', { status: 200 }),
    },
  };
  const mockCtx = { waitUntil: () => {} };

  const prevWorkers = process.env.CLOUDFLARE_WORKERS;
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    // 3a. GET /api/health & CORS Preflight OPTIONS 204
    const healthRes = await worker.fetch(new Request('https://tehkota.workers.dev/api/health'), workerEnv, mockCtx);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, 'ok');

    const preflightRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/records', {
        method: 'OPTIONS',
        headers: { Origin: 'https://tehkota.workers.dev' },
      }),
      workerEnv,
      mockCtx
    );
    assert.equal(preflightRes.status, 204);

    // 3b. POST /api/auth/login (tanpa header content-length maupun dengan content-length) -> tidak crash di raw-body/express.json()
    const ownerLoginRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'Tehkota321', password: ownerPass }),
      }),
      workerEnv,
      mockCtx
    );
    assert.equal(ownerLoginRes.status, 200);
    const ownerLoginJson = await ownerLoginRes.json();
    assert.ok(ownerLoginJson.token);
    assert.equal(ownerLoginJson.user.role, 'admin');
    assert.equal(ownerLoginJson.syncMode, 'polling_only');

    // Dengan header Content-Length eksplisit (reproduksi temuan audit raw-body pipes)
    const sompokBodyStr = JSON.stringify({ branch: 'Sompok' });
    const quickSompokRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/auth/quick-login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(sompokBodyStr, 'utf8')),
        },
        body: sompokBodyStr,
      }),
      workerEnv,
      mockCtx
    );
    assert.equal(quickSompokRes.status, 200);
    const quickSompokJson = await quickSompokRes.json();
    assert.ok(quickSompokJson.token);
    assert.equal(quickSompokJson.user.branch, 'Sompok');
    assert.equal(quickSompokJson.syncMode, 'polling_only');

    const quickSuyudonoRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/auth/quick-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch: 'Suyudono' }),
      }),
      workerEnv,
      mockCtx
    );
    assert.equal(quickSuyudonoRes.status, 200);
    const quickSuyudonoJson = await quickSuyudonoRes.json();
    assert.ok(quickSuyudonoJson.token);
    assert.equal(quickSuyudonoJson.user.branch, 'Suyudono');

    // 3c. Malformed JSON pada POST tidak menjadi 404 melainkan 400 JSON
    const badJsonRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/auth/quick-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid-json',
      }),
      workerEnv,
      mockCtx
    );
    assert.equal(badJsonRes.status, 400);

    // 3d. PUT request (/api/users/:id) dengan JSON body melalui Worker Express adapter
    const putUserRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/users/usr_sompok_t7', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerLoginJson.token}`,
        },
        body: JSON.stringify({ name: 'Kasir Sompok Updated' }),
      }),
      workerEnv,
      mockCtx
    );
    assert.equal(putUserRes.status, 200);
    const putUserJson = await putUserRes.json();
    assert.equal(putUserJson.user.name, 'Kasir Sompok Updated');

    // 3e. POST /api/records (Rekapan Sompok) & POST /api/transfers
    const createRecRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/records', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${quickSompokJson.token}`,
        },
        body: JSON.stringify({
          branch: 'Sompok',
          date: '2026-12-17',
          status: 'draft',
          stocks: createInitialStockRows(),
          expenses: [],
          totalOmset: 500000,
          qris: 100000,
        }),
      }),
      workerEnv,
      mockCtx
    );
    assert.equal(createRecRes.status, 200);
    assert.equal(store.records.length, 1);

    const createTransferRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/transfers', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${quickSompokJson.token}`,
        },
        body: JSON.stringify({
          date: '2026-12-17',
          senderBranch: 'Sompok',
          receiverBranch: 'Suyudono',
          notes: 'Kirim dari Worker test',
          items: [{ itemName: 'CUP', sentQty: 10, unit: 'pcs' }],
        }),
      }),
      workerEnv,
      mockCtx
    );
    assert.equal(createTransferRes.status, 201);
    assert.equal(store.transfers!.length, 1);

    // 3f. GET /api/backups/export, POST /api/backups, dan POST /api/backups/:id/restore
    const createBakRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/backups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerLoginJson.token}`,
        },
        body: JSON.stringify({ note: 'Snapshot Tahap 7' }),
      }),
      workerEnv,
      mockCtx
    );
    assert.equal(createBakRes.status, 201);
    const createBakJson = await createBakRes.json();

    const exportRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/backups/export', {
        headers: { Authorization: `Bearer ${ownerLoginJson.token}` },
      }),
      workerEnv,
      mockCtx
    );
    assert.equal(exportRes.status, 200);
    const exportText = await exportRes.text();
    assert.equal(exportText.includes('\n  '), false);
    const exported = JSON.parse(exportText);
    assert.equal(exported.records.length, 1);
    assert.equal(exported.transfers.length, 1);

    const restoreRes = await worker.fetch(
      new Request(`https://tehkota.workers.dev/api/backups/${createBakJson.backup.id}/restore`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerLoginJson.token}`,
        },
        body: JSON.stringify({}),
      }),
      workerEnv,
      mockCtx
    );
    assert.equal(restoreRes.status, 200);
    const restoreJson = await restoreRes.json();
    assert.equal(restoreJson.success, true);

    // 3g. Route tidak dikenal mengembalikan JSON 404 (dan fallback ASSETS untuk non-/api)
    const unknownApiRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/tidak-ada'),
      workerEnv,
      mockCtx
    );
    assert.equal(unknownApiRes.status, 404);

    const spaRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/dashboard'),
      workerEnv,
      mockCtx
    );
    assert.equal(spaRes.status, 200);
    assert.match(await spaRes.text(), /SPA Shell/);
  } finally {
    clearRateLimits();
    if (prevWorkers === undefined) delete process.env.CLOUDFLARE_WORKERS;
    else process.env.CLOUDFLARE_WORKERS = prevWorkers;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});

test('Tahap 7: Siklus hidup koneksi per-request runInRequestScope() + env.HYPERDRIVE pada fetch dan scheduled cron', async (t) => {
  clearAuthUserCache();
  clearRateLimits();

  let connectCalls = 0;
  let endCalls = 0;
  let failNextConnect = false;
  let activeClientSeenInsideQuery = false;

  const sompokRow = {
    id: 'usr_sompok_hd',
    username: 'kasir.sompok',
    password_hash: 'hash_sompok',
    name: 'Kasir Sompok',
    email: 'sompok@tehkota.com',
    role: 'kasir',
    branch: 'Sompok',
    active: true,
    updated_at: '2026-12-17T00:00:00.000Z',
    revoked_raw: null,
  };

  t.mock.method(Client.prototype, 'connect', async function (this: any) {
    connectCalls += 1;
    if (failNextConnect) {
      throw new Error('Hyperdrive upstream timeout');
    }
  });
  t.mock.method(Client.prototype, 'end', async function (this: any) {
    endCalls += 1;
  });
  t.mock.method(Client.prototype, 'query', async function (this: any, sql: string) {
    if (db.getActiveClient()) {
      activeClientSeenInsideQuery = true;
    }
    if (typeof sql === 'string' && sql.includes('tk_users')) {
      return { rows: [sompokRow], rowCount: 1 } as any;
    }
    if (typeof sql === 'string' && sql.includes('tk_records')) {
      return { rows: [], rowCount: 0 } as any;
    }
    if (typeof sql === 'string' && sql.includes('tk_app_meta')) {
      return { rows: [], rowCount: 0 } as any;
    }
    return { rows: [], rowCount: 0 } as any;
  });

  const hdEnv = {
    NODE_ENV: 'production',
    AUTH_SECRET: process.env.AUTH_SECRET,
    HYPERDRIVE: {
      connectionString: 'postgres://user:pass@hd-staging.hyperdrive.local:5432/postgres',
    },
  };
  const waited: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => {
      waited.push(p);
    },
  };

  const prevWorkers = process.env.CLOUDFLARE_WORKERS;
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    // 1. Fetch POST /api/auth/quick-login dengan env.HYPERDRIVE menggunakan runInRequestScope & menutup client setelah selesai
    const res = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/auth/quick-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch: 'Sompok' }),
      }),
      hdEnv,
      ctx
    );
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.user.branch, 'Sompok');
    assert.equal(json.storage.mode, 'postgresql');
    assert.equal(json.storage.persistentCloud, true);
    assert.equal(connectCalls, 1);
    assert.equal(endCalls, 1);
    assert.equal(activeClientSeenInsideQuery, true);
    // Pastikan tidak ada koneksi aktif bocor di luar siklus request
    assert.equal(db.getActiveClient(), null);

    // 2. Scheduled cron handler juga berjalan dalam runInRequestScope dan menutup client di akhir eksekusi
    await worker.scheduled({ cron: '0 15 * * *', scheduledTime: Date.now() }, hdEnv, ctx);
    await Promise.all(waited);
    assert.equal(connectCalls, 2);
    assert.equal(endCalls, 2);
    assert.equal(db.getActiveClient(), null);

    // 3. CORS preflight OPTIONS tidak membuka koneksi database sia-sia
    const preflightRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/records', {
        method: 'OPTIONS',
        headers: { Origin: 'https://tehkota.workers.dev' },
      }),
      hdEnv,
      ctx
    );
    assert.equal(preflightRes.status, 204);
    assert.equal(connectCalls, 2);
    assert.equal(endCalls, 2);

    // 4. Kegagalan koneksi Hyperdrive harus mengembalikan 503 secara aman (bukan fallback JSON tersembunyi)
    failNextConnect = true;
    const failedRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/auth/quick-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch: 'Sompok' }),
      }),
      hdEnv,
      ctx
    );
    assert.equal(failedRes.status, 503);
    const failedJson = await failedRes.json();
    assert.match(failedJson.error, /Hyperdrive|PostgreSQL/i);
    assert.equal(db.getActiveClient(), null);
  } finally {
    clearRateLimits();
    if (prevWorkers === undefined) delete process.env.CLOUDFLARE_WORKERS;
    else process.env.CLOUDFLARE_WORKERS = prevWorkers;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});

test('Cloudflare Workers bootstrap: tabel dibuat bila belum ada, tk_users kosong diisi 3 akun dasar via env tanpa data dummy, aman saat request bersamaan, dan tidak menimpa akun lama', async (t) => {
  clearAuthUserCache();
  clearRateLimits();
  db.resetWorkerBootstrapState();

  const customOwnerUser = 'OwnerTestCF';
  const customOwnerPass = 'OwnerSecretCF_2026!';
  const customSompokPass = 'SompokSecretCF_2026!';
  const customSuyudonoPass = 'SuyudonoSecretCF_2026!';

  let tablesCreated = false;
  let ddlCount = 0;
  let userInsertCount = 0;
  let nonUserDataInsertCount = 0;
  let catalogCheckCount = 0;
  let seedTxLocked = false;
  const lockWaiters: Array<() => void> = [];
  const storedUsers: Array<{
    id: string;
    username: string;
    password_hash: string;
    name: string;
    email: string;
    role: string;
    branch: string;
    active: boolean;
    updated_at: string;
  }> = [];

  const acquireAdvisoryLock = async () => {
    if (!seedTxLocked) {
      seedTxLocked = true;
      return;
    }
    await new Promise<void>((resolve) => lockWaiters.push(resolve));
    seedTxLocked = true;
  };
  const releaseAdvisoryLock = () => {
    seedTxLocked = false;
    const next = lockWaiters.shift();
    if (next) next();
  };

  t.mock.method(Client.prototype, 'connect', async function (this: any) {});
  t.mock.method(Client.prototype, 'end', async function (this: any) {});
  t.mock.method(Client.prototype, 'query', async function (this: any, sql: string, params?: any[]) {
    const text = typeof sql === 'string' ? sql : '';

    if (text.includes("to_regclass('public.tk_users')")) {
      catalogCheckCount += 1;
      return {
        rows: [
          {
            u: tablesCreated,
            r: tablesCreated,
            t: tablesCreated,
            a: tablesCreated,
            b: tablesCreated,
            m: tablesCreated,
            c: tablesCreated,
          },
        ],
        rowCount: 1,
      } as any;
    }
    if (text.includes('CREATE TABLE IF NOT EXISTS tk_users')) {
      ddlCount += 1;
      tablesCreated = true;
      return { rows: [], rowCount: 0 } as any;
    }
    if (text.includes('pg_advisory_xact_lock')) {
      await acquireAdvisoryLock();
      this.__holdsSeedLock = true;
      return { rows: [], rowCount: 1 } as any;
    }
    if (text === 'COMMIT' || text === 'ROLLBACK') {
      if (this.__holdsSeedLock) {
        this.__holdsSeedLock = false;
        releaseAdvisoryLock();
      }
      return { rows: [], rowCount: 0 } as any;
    }
    if (text === 'BEGIN' || text.includes('SAVEPOINT')) {
      return { rows: [], rowCount: 0 } as any;
    }
    if (text.trim() === 'SELECT 1 FROM tk_users LIMIT 1') {
      return storedUsers.length > 0 ? { rows: [{ '?column?': 1 }], rowCount: 1 } : ({ rows: [], rowCount: 0 } as any);
    }
    if (text.includes('INSERT INTO tk_users')) {
      const [id, username, password_hash, name, email, role, branch, active, updated_at] = params || [];
      const exists = storedUsers.some((u) => u.id === id || u.username.toLowerCase() === String(username).toLowerCase());
      if (!exists) {
        userInsertCount += 1;
        storedUsers.push({ id, username, password_hash, name, email, role, branch, active, updated_at });
      }
      return { rows: [], rowCount: exists ? 0 : 1 } as any;
    }
    if (/INSERT INTO tk_(records|transfers|audit_logs|backups)/i.test(text)) {
      nonUserDataInsertCount += 1;
      return { rows: [], rowCount: 0 } as any;
    }
    if (text.includes('FROM tk_users') && text.includes('WHERE u.branch = $1')) {
      const branch = params?.[0];
      const match = storedUsers.find((u) => u.branch === branch && u.role === 'kasir' && u.active);
      return match
        ? ({ rows: [{ ...match, revoked_raw: null }], rowCount: 1 } as any)
        : ({ rows: [], rowCount: 0 } as any);
    }
    if (text.includes('FROM tk_users') && /LOWER\((u\.)?username\)\s*=\s*\$1/.test(text)) {
      const username = String(params?.[0] || '').toLowerCase();
      const match = storedUsers.find((u) => u.username.toLowerCase() === username);
      return match
        ? ({ rows: [{ ...match, revoked_raw: null }], rowCount: 1 } as any)
        : ({ rows: [], rowCount: 0 } as any);
    }
    return { rows: [], rowCount: 0 } as any;
  });

  const savedEnv = {
    CLOUDFLARE_WORKERS: process.env.CLOUDFLARE_WORKERS,
    NODE_ENV: process.env.NODE_ENV,
    SKIP_DB_BOOTSTRAP: process.env.SKIP_DB_BOOTSTRAP,
    OWNER_USERNAME: process.env.OWNER_USERNAME,
    OWNER_PASSWORD: process.env.OWNER_PASSWORD,
    KASIR_SOMPOK_PASSWORD: process.env.KASIR_SOMPOK_PASSWORD,
    KASIR_SUYUDONO_PASSWORD: process.env.KASIR_SUYUDONO_PASSWORD,
  };
  delete process.env.SKIP_DB_BOOTSTRAP;
  delete process.env.OWNER_USERNAME;
  delete process.env.OWNER_PASSWORD;
  delete process.env.KASIR_SOMPOK_PASSWORD;
  delete process.env.KASIR_SUYUDONO_PASSWORD;

  const hdEnv = {
    NODE_ENV: 'production',
    AUTH_SECRET: process.env.AUTH_SECRET,
    OWNER_USERNAME: customOwnerUser,
    OWNER_PASSWORD: customOwnerPass,
    KASIR_SOMPOK_PASSWORD: customSompokPass,
    KASIR_SUYUDONO_PASSWORD: customSuyudonoPass,
    HYPERDRIVE: {
      connectionString: 'postgres://user:pass@hd-staging.hyperdrive.local:5432/postgres',
    },
  };
  const ctx = { waitUntil: () => {} };

  try {
    // 1. Dua request pertama bersamaan pada DB kosong (tabel belum ada & tk_users kosong)
    const [sompokRes, suyudonoRes] = await Promise.all([
      worker.fetch(
        new Request('https://tehkota.workers.dev/api/auth/quick-login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ branch: 'Sompok' }),
        }),
        hdEnv,
        ctx
      ),
      worker.fetch(
        new Request('https://tehkota.workers.dev/api/auth/quick-login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ branch: 'Suyudono' }),
        }),
        hdEnv,
        ctx
      ),
    ]);

    assert.equal(sompokRes.status, 200);
    assert.equal(suyudonoRes.status, 200);
    assert.equal(storedUsers.length, 3, 'Harus tepat 3 akun dasar tanpa duplikat');
    assert.equal(userInsertCount, 3, 'Insert akun dasar hanya terjadi sekali meskipun request bersamaan');
    assert.equal(nonUserDataInsertCount, 0, 'Tidak boleh menyisipkan rekapan/transaksi/dummy ke Supabase');
    assert.equal(tablesCreated, true);
    assert.equal(ddlCount >= 1, true);

    // 2. Owner login bekerja dengan OWNER_USERNAME / OWNER_PASSWORD dari env
    const ownerRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: customOwnerUser, password: customOwnerPass }),
      }),
      hdEnv,
      ctx
    );
    assert.equal(ownerRes.status, 200);
    const ownerJson = await ownerRes.json();
    assert.equal(ownerJson.user.role, 'admin');

    // 3. Request berikutnya di isolate yang sama tidak menjalankan DDL maupun cek katalog ulang
    const catalogBefore = catalogCheckCount;
    const ddlBefore = ddlCount;
    const warmRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/auth/quick-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch: 'Sompok' }),
      }),
      hdEnv,
      ctx
    );
    assert.equal(warmRes.status, 200);
    assert.equal(catalogCheckCount, catalogBefore, 'Tidak boleh cek katalog berulang pada request hangat');
    assert.equal(ddlCount, ddlBefore, 'Tidak boleh menjalankan DDL berulang pada request hangat');

    // 4. Isolate baru dengan tabel sudah ada & akun sudah ada -> 0 DDL dan password hash lama tidak ditimpa
    const existingOwnerHash = storedUsers.find((u) => u.id === 'usr_owner')!.password_hash;
    db.resetWorkerBootstrapState();
    const ddlBeforeExisting = ddlCount;
    const insertBeforeExisting = userInsertCount;
    const existingRes = await worker.fetch(
      new Request('https://tehkota.workers.dev/api/auth/quick-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch: 'Suyudono' }),
      }),
      { ...hdEnv, OWNER_PASSWORD: 'DifferentPasswordShouldNeverOverwrite!' },
      ctx
    );
    assert.equal(existingRes.status, 200);
    assert.equal(ddlCount, ddlBeforeExisting, 'Tabel sudah ada -> 0 DDL');
    assert.equal(userInsertCount, insertBeforeExisting, 'tk_users sudah terisi -> 0 INSERT');
    assert.equal(
      storedUsers.find((u) => u.id === 'usr_owner')!.password_hash,
      existingOwnerHash,
      'Password akun lama tidak boleh ditimpa'
    );
  } finally {
    db.resetWorkerBootstrapState();
    clearRateLimits();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('Multi-device conflict guard, same-session multi-tab, idempotency & offline reconnect /api/sync (Sompok & Suyudono)', async (t) => {
  const store: MemoryStore = {
    records: [],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };
  attachInMemoryDbMock(t, store);

  const sompokUser = {
    id: 'usr_sompok_mc',
    username: 'kasir.sompok',
    passwordHash: 'x',
    name: 'Kasir Sompok',
    email: 'sompok@tehkota.com',
    role: 'kasir' as const,
    branch: 'Sompok' as const,
    active: true,
  };
  const suyudonoUser = {
    id: 'usr_suyudono_mc',
    username: 'kasir.suyudono',
    passwordHash: 'x',
    name: 'Kasir Suyudono',
    email: 'suyudono@tehkota.com',
    role: 'kasir' as const,
    branch: 'Suyudono' as const,
    active: true,
  };
  const ownerUser = {
    id: 'usr_owner_mc',
    username: 'owner',
    passwordHash: 'x',
    name: 'Owner Teh Kota',
    email: 'owner@tehkota.com',
    role: 'admin' as const,
    branch: 'All' as const,
    active: true,
  };

  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => {
    if (id === sompokUser.id) return sompokUser;
    if (id === suyudonoUser.id) return suyudonoUser;
    if (id === ownerUser.id) return ownerUser;
    return undefined;
  });
  t.mock.method(db, 'getRecordById', async (id: string) => {
    const found = store.records.find((r) => r.id === id);
    return found ? structuredClone(found) : undefined;
  });
  t.mock.method(db, 'getAuditLogs', async () => store.auditLogs.map((a) => structuredClone(a)));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const sompokToken = signSessionToken(sompokUser);
  const suyudonoToken = signSessionToken(suyudonoUser);
  const ownerToken = signSessionToken(ownerUser);
  const baseStocks = createInitialStockRows({ CUP: 100 });
  const gulaOk = { gulaAmbil: 5, gulaKemarin: 2, sisaGula: 3, gulaCair: 1, habisGula: 3 };

  try {
    // 1. Autosave normal (Sompok, dev_a, tab_1) -> T1
    const r1 = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sompokToken}`,
        'X-Client-Id': 'tab_1',
        'X-Device-Id': 'dev_a',
      },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-19',
        status: 'draft',
        isAutosave: true,
        clientMutationId: 'mut_1',
        stocks: baseStocks,
        omsetAkhir: 100000,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    const t1 = d1.record.updatedAt;
    assert.equal(d1.record.lastClientId, 'tab_1');
    assert.equal(d1.record.lastDeviceId, 'dev_a');
    assert.equal(d1.record.lastMutationId, 'mut_1');

    // 2. Idempotent retry of mut_1 after simulated dropped response -> 200 deduplicated (NO 409)
    const r1Retry = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sompokToken}`,
        'X-Client-Id': 'tab_1',
        'X-Device-Id': 'dev_a',
      },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-19',
        status: 'draft',
        isAutosave: true,
        clientMutationId: 'mut_1',
        stocks: baseStocks,
        omsetAkhir: 100000,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(r1Retry.status, 200);
    const d1Retry = await r1Retry.json();
    assert.equal(d1Retry.deduplicated, true);

    // 3. Manual save queued after autosave using fresh updatedAt T1 -> T2
    const r2 = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sompokToken}`,
        'X-Client-Id': 'tab_1',
        'X-Device-Id': 'dev_a',
      },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-19',
        status: 'draft',
        isAutosave: false,
        expectedUpdatedAt: t1,
        clientMutationId: 'mut_2',
        stocks: baseStocks,
        omsetAkhir: 250000,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    const t2 = d2.record.updatedAt;

    // 4. Two tabs from same session (dev_a, tab_2, same user) saving with stale T1 -> NO false multi-device 409
    const rTab2 = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sompokToken}`,
        'X-Client-Id': 'tab_2',
        'X-Device-Id': 'dev_a',
      },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-19',
        status: 'draft',
        isAutosave: false,
        expectedUpdatedAt: t1,
        clientMutationId: 'mut_3',
        stocks: baseStocks,
        omsetAkhir: 300000,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(rTab2.status, 200, 'Dua tab dari sesi/perangkat & user yang sama tidak boleh kena 409 palsu');
    const dTab2 = await rTab2.json();
    const t3 = dTab2.record.updatedAt;

    // 5a. External device (dev_b) with stale T2 -> MUST return 409 concurrent_edit
    const rExtDev = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sompokToken}`,
        'X-Client-Id': 'tab_ext',
        'X-Device-Id': 'dev_b',
      },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-19',
        status: 'draft',
        isAutosave: false,
        expectedUpdatedAt: t2,
        clientMutationId: 'mut_ext',
        stocks: baseStocks,
        omsetAkhir: 99999,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(rExtDev.status, 409, 'Perangkat berbeda dengan timestamp usang wajib HTTP 409');
    assert.equal((await rExtDev.json()).conflictType, 'concurrent_edit');

    // 5b. Different user (Owner) on SAME device (dev_a) with stale T2 -> MUST return 409 concurrent_edit
    const rDiffUser = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
        'X-Client-Id': 'tab_owner',
        'X-Device-Id': 'dev_a',
      },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-19',
        status: 'draft',
        isAutosave: false,
        expectedUpdatedAt: t2,
        clientMutationId: 'mut_owner_stale',
        stocks: baseStocks,
        omsetAkhir: 88888,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(rDiffUser.status, 409, 'Pengguna berbeda dengan timestamp usang tetap wajib HTTP 409');
    assert.equal((await rDiffUser.json()).conflictType, 'concurrent_edit');

    // 6a. Offline queue reconnect: superseded older item from SAME device & user -> skippedSuperseded (NOT conflict)
    const olderQueuedAt = new Date(new Date(t3).getTime() - 10_000).toISOString();
    const syncSuperseded = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sompokToken}`,
        'X-Client-Id': 'tab_1',
        'X-Device-Id': 'dev_a',
      },
      body: JSON.stringify({
        clientId: 'tab_1',
        deviceId: 'dev_a',
        queue: [
          {
            id: 'q_sup_1',
            action: 'save_record',
            queuedAt: olderQueuedAt,
            clientId: 'tab_1',
            deviceId: 'dev_a',
            clientMutationId: 'mut_old_offline',
            record: { ...d1.record, expectedUpdatedAt: t1, omsetAkhir: 111000 },
          },
        ],
      }),
    });
    assert.equal(syncSuperseded.status, 200);
    const supData = await syncSuperseded.json();
    assert.equal(supData.skippedSuperseded, 1);
    assert.equal(supData.skippedConflict, 0);
    assert.equal(store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-19')?.omsetAkhir, 300000);

    // 6b. Offline queue reconnect: newer edit from SAME device & user (even with stale expectedUpdatedAt) -> synced cleanly
    const newerQueuedAt = new Date(new Date(t3).getTime() + 10_000).toISOString();
    const syncNewerSameDev = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sompokToken}`,
        'X-Client-Id': 'tab_1',
        'X-Device-Id': 'dev_a',
      },
      body: JSON.stringify({
        clientId: 'tab_1',
        deviceId: 'dev_a',
        queue: [
          {
            id: 'q_new_1',
            action: 'save_record',
            queuedAt: newerQueuedAt,
            clientId: 'tab_1',
            deviceId: 'dev_a',
            clientMutationId: 'mut_new_offline',
            record: { ...d1.record, expectedUpdatedAt: t1, omsetAkhir: 375000 },
          },
        ],
      }),
    });
    assert.equal(syncNewerSameDev.status, 200);
    const newerData = await syncNewerSameDev.json();
    assert.equal(newerData.synced, 1);
    assert.equal(newerData.skippedConflict, 0);
    assert.equal(store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-19')?.omsetAkhir, 375000);

    // 6c. Offline queue reconnect: stale edit from EXTERNAL device (dev_b) -> skippedConflict = 1
    const syncExtConflict = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sompokToken}`,
        'X-Client-Id': 'tab_ext',
        'X-Device-Id': 'dev_b',
      },
      body: JSON.stringify({
        clientId: 'tab_ext',
        deviceId: 'dev_b',
        queue: [
          {
            id: 'q_ext_1',
            action: 'save_record',
            queuedAt: olderQueuedAt,
            clientId: 'tab_ext',
            deviceId: 'dev_b',
            clientMutationId: 'mut_ext_offline',
            record: { ...d1.record, expectedUpdatedAt: t1, omsetAkhir: 55000 },
          },
        ],
      }),
    });
    assert.equal(syncExtConflict.status, 200);
    const extData = await syncExtConflict.json();
    assert.equal(extData.skippedConflict, 1);
    assert.equal(store.records.find((r) => r.branch === 'Sompok' && r.date === '2026-12-19')?.omsetAkhir, 375000);

    // 7. Suyudono follows the exact same multi-tab & external-device rules
    const sy1 = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${suyudonoToken}`,
        'X-Client-Id': 'sy_tab_1',
        'X-Device-Id': 'dev_sy_1',
      },
      body: JSON.stringify({
        branch: 'Suyudono',
        date: '2026-12-19',
        status: 'draft',
        isAutosave: true,
        clientMutationId: 'sy_mut_1',
        stocks: baseStocks,
        omsetAkhir: 120000,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(sy1.status, 200);
    const syD1 = await sy1.json();

    const syTab2 = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${suyudonoToken}`,
        'X-Client-Id': 'sy_tab_2',
        'X-Device-Id': 'dev_sy_1',
      },
      body: JSON.stringify({
        branch: 'Suyudono',
        date: '2026-12-19',
        status: 'draft',
        isAutosave: false,
        expectedUpdatedAt: syD1.record.updatedAt,
        clientMutationId: 'sy_mut_2',
        stocks: baseStocks,
        omsetAkhir: 220000,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(syTab2.status, 200);

    const syExt = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${suyudonoToken}`,
        'X-Client-Id': 'sy_tab_other',
        'X-Device-Id': 'dev_sy_2',
      },
      body: JSON.stringify({
        branch: 'Suyudono',
        date: '2026-12-19',
        status: 'draft',
        isAutosave: false,
        expectedUpdatedAt: syD1.record.updatedAt,
        clientMutationId: 'sy_mut_ext',
        stocks: baseStocks,
        omsetAkhir: 90000,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(syExt.status, 409);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Cloudflare Workers mode runs cascadeSubsequentRecords, recalculateBranchChainAfterDelete, and getClosingStatusSummary sequentially', async (t) => {
  const prevWorkersFlag = process.env.CLOUDFLARE_WORKERS;
  process.env.CLOUDFLARE_WORKERS = '1';

  const recPrev = makeRecord({
    id: 'rek_sompok_20261210',
    branch: 'Sompok',
    date: '2026-12-10',
    status: 'saved',
  });
  const recCurr = makeRecord({
    id: 'rek_sompok_20261211',
    branch: 'Sompok',
    date: '2026-12-11',
    status: 'saved',
  });
  const recNext = makeRecord({
    id: 'rek_sompok_20261212',
    branch: 'Sompok',
    date: '2026-12-12',
    status: 'draft',
  });

  const store: MemoryStore = {
    records: [recPrev, recCurr, recNext],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };

  let active = 0;
  let maxActive = 0;
  const track = async <T>(fn: () => Promise<T>): Promise<T> => {
    active += 1;
    if (active > maxActive) maxActive = active;
    await new Promise((resolve) => setTimeout(resolve, 15));
    try {
      return await fn();
    } finally {
      active -= 1;
    }
  };

  t.mock.method(db, 'getRecords', async (filter?: { branch?: string; date?: string; beforeDate?: string; afterDate?: string; status?: string }) =>
    track(async () => {
      let list = store.records.map((r) => structuredClone(r));
      if (filter?.branch && filter.branch !== 'All') list = list.filter((r) => r.branch === filter.branch);
      if (filter?.date) list = list.filter((r) => r.date === filter.date);
      if (filter?.beforeDate) list = list.filter((r) => r.date < filter.beforeDate!);
      if (filter?.afterDate) list = list.filter((r) => r.date > filter.afterDate!);
      if (filter?.status === 'final') list = list.filter((r) => r.status !== 'draft');
      if (filter?.status === 'draft') list = list.filter((r) => r.status === 'draft');
      return list;
    })
  );
  t.mock.method(db, 'getRecordByBranchDate', async (branch: Branch, date: string) =>
    track(async () => {
      const found = store.records.find((r) => r.branch === branch && r.date === date);
      return found ? structuredClone(found) : undefined;
    })
  );
  t.mock.method(db, 'getClosingLogs', async () => track(async () => []));
  t.mock.method(db, 'getMeta', async () => track(async () => null));
  t.mock.method(db, 'upsertRecord', async (record: RekapRecord) =>
    track(async () => {
      const idx = store.records.findIndex((r) => r.id === record.id);
      if (idx >= 0) store.records[idx] = structuredClone(record);
      else store.records.push(structuredClone(record));
    })
  );

  try {
    await cascadeSubsequentRecords('Sompok', '2026-12-11', recCurr.stocks);
    await recalculateBranchChainAfterDelete('Sompok', '2026-12-11');
    await getClosingStatusSummary('Sompok');
    assert.equal(maxActive, 1, `Expected sequential DB access in Workers mode, got maxActive=${maxActive}`);
  } finally {
    if (prevWorkersFlag === undefined) delete process.env.CLOUDFLARE_WORKERS;
    else process.env.CLOUDFLARE_WORKERS = prevWorkersFlag;
  }
});

test('POST /api/records: handles proxy host/port CORS safely, commits record before audit log, and clarifies anchored gulaKemarin 400 error', async (t) => {
  clearAuthUserCache();
  clearRateLimits();

  const sompokUser = {
    id: 'usr_sompok_save_audit',
    username: 'kasir.sompok',
    passwordHash: 'x',
    name: 'Kasir Sompok',
    email: 'sompok@tehkota.com',
    role: 'kasir' as const,
    branch: 'Sompok' as const,
    active: true,
  };

  const priorFinal = makeRecord({
    id: 'rek_sompok_20261220',
    branch: 'Sompok',
    date: '2026-12-20',
    status: 'saved',
    gulaDetail: { gulaAmbil: 5, gulaKemarin: 2, sisaGula: 1, gulaCair: 0, habisGula: 6 },
  });

  const store: MemoryStore = {
    records: [priorFinal],
    auditLogs: [],
    closingLogs: [],
    meta: {},
    locks: new Map(),
  };

  attachInMemoryDbMock(t, store);
  t.mock.method(db, 'init', async () => {});
  t.mock.method(db, 'getUserById', async (id: string) => (id === sompokUser.id ? sompokUser : undefined));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const token = signSessionToken(sompokUser);
  const baseStocks = createInitialStockRows({ CUP: 100 });
  const gulaOk = { gulaAmbil: 5, gulaKemarin: 1, sisaGula: 2, gulaCair: 0, habisGula: 4 };

  try {
    // 1. Same-origin POST behind reverse proxy where X-Forwarded-Host differs from direct Host -> 200
    const proxyOk = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Origin: `http://127.0.0.1:${addr.port}`,
        'X-Forwarded-Host': 'proxy.internal:80',
      },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-21',
        status: 'draft',
        clientMutationId: 'save_audit_cors_ok',
        stocks: baseStocks,
        omsetAkhir: 150000,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(proxyOk.status, 200);

    // 2. Truly cross-origin POST -> still rejected with 403
    const crossOriginDenied = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-21',
        status: 'draft',
        clientMutationId: 'save_audit_cors_bad',
        stocks: baseStocks,
        omsetAkhir: 150000,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(crossOriginDenied.status, 403);

    // 3. Anchored gulaKemarin mismatch causing negative habisGula on FINAL save -> clear 400 hint
    const gulaMismatch = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-21',
        status: 'saved',
        clientMutationId: 'save_audit_gula_hint',
        stocks: baseStocks,
        omsetAkhir: 150000,
        gulaDetail: { gulaAmbil: 1, gulaKemarin: 5, sisaGula: 4, gulaCair: 0, habisGula: 2 },
      }),
    });
    assert.equal(gulaMismatch.status, 400);
    const gulaErr = await gulaMismatch.json();
    assert.match(String(gulaErr.error || ''), /dikunci otomatis ke 1 KG/i);

    // 4. Post-commit audit log failure must NOT report a failed save
    const origAppendAudit = db.appendAuditLog.bind(db);
    const failAuditMock = t.mock.method(db, 'appendAuditLog', async () => {
      throw new Error('simulated audit write failure');
    });
    const savedDespiteAudit = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-22',
        status: 'draft',
        clientMutationId: 'save_audit_post_commit',
        stocks: baseStocks,
        omsetAkhir: 200000,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(savedDespiteAudit.status, 200);
    const savedData = await savedDespiteAudit.json();
    assert.equal(savedData.success, true);
    assert.ok(store.records.some((r) => r.branch === 'Sompok' && r.date === '2026-12-22'));
    failAuditMock.mock.restore();
    t.mock.method(db, 'appendAuditLog', origAppendAudit);

    // 5. Failed upsertRecord must return 500 and NOT leave a phantom audit log
    const auditCountBefore = store.auditLogs.length;
    const failUpsertMock = t.mock.method(db, 'upsertRecord', async () => {
      throw new Error('simulated upsert failure');
    });
    const failedUpsert = await fetch(`${baseUrl}/api/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        branch: 'Sompok',
        date: '2026-12-23',
        status: 'draft',
        clientMutationId: 'save_audit_fail_upsert',
        stocks: baseStocks,
        omsetAkhir: 250000,
        gulaDetail: gulaOk,
      }),
    });
    assert.equal(failedUpsert.status, 500);
    assert.equal(store.auditLogs.length, auditCountBefore, 'Expected no phantom audit log when upsertRecord fails');
    failUpsertMock.mock.restore();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});





