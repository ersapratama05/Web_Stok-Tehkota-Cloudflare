import fs from 'fs';
import path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Client, Pool, PoolClient } from 'pg';
import {
  AuditChangeDetail,
  AuditLogEntry,
  BackupSnapshotMeta,
  Branch,
  BranchTransfer,
  ClosingLogEntry,
  RekapRecord,
  StockItemRow,
  TransferItem,
  UserRole,
} from '../src/types';
import { createInitialStockRows } from '../src/utils/itemsList';
import {
  calculateOmsetAkhir,
  calculateStokAkhir,
  calculateTotalPengeluaran,
  convertTransferQtyToStockQty,
  formatDateJakarta,
  getJakartaTimeStr,
  getTodayDateStr,
} from '../src/utils/calculations';
export { formatDateJakarta };
import { hashPassword, isSupportedPasswordHash } from './security';

export interface DbUser {
  id: string;
  username: string;
  passwordHash: string;
  name: string;
  email: string;
  role: UserRole;
  branch: Branch | 'All';
  active?: boolean;
  updatedAt?: string;
}

export interface StoredBackup {
  id: string;
  createdAt: string;
  createdBy: string;
  note: string;
  recordsCount: number;
  transfersCount: number;
  usersCount: number;
  snapshot: {
    users: DbUser[];
    records: RekapRecord[];
    transfers: BranchTransfer[];
    auditLogs: AuditLogEntry[];
  };
}

export interface DatabaseSchema {
  initialized?: boolean;
  lastMutationAt?: string;
  users: DbUser[];
  records: RekapRecord[];
  transfers: BranchTransfer[];
  auditLogs: AuditLogEntry[];
  backups: StoredBackup[];
  closingLogs?: ClosingLogEntry[];
  meta?: Record<string, { value: string; updatedAt: string }>;
}

const isVercel = Boolean(process.env.VERCEL);
const localDataDir = path.resolve(process.cwd(), 'data');
const localDbPath = path.resolve(localDataDir, 'tehkota_db.json');
const tmpDataDir = path.resolve('/tmp', 'tehkota_data');
const tmpDbPath = path.resolve(tmpDataDir, 'tehkota_db.json');

export class DatabaseUnavailableError extends Error {
  statusCode = 503;
  constructor(
    message = 'Koneksi basis data PostgreSQL/Supabase tidak dapat diakses saat ini. Permintaan ditolak secara aman untuk mencegah inkonsistensi data.'
  ) {
    super(message);
    this.name = 'DatabaseUnavailableError';
  }
}

export function isProductionLike(): boolean {
  return (
    process.env.NODE_ENV === 'production' ||
    Boolean(process.env.VERCEL) ||
    Boolean(process.env.CLOUDFLARE_WORKERS) ||
    Boolean(process.env.CF_PAGES) ||
    Boolean(process.env.HYPERDRIVE_URL) ||
    Boolean(process.env.PREVENT_DB_FALLBACK)
  );
}

export function shouldSkipSchemaBootstrap(): boolean {
  return (
    process.env.SKIP_DB_BOOTSTRAP === '1' ||
    process.env.SKIP_DB_INIT === '1' ||
    Boolean(process.env.CLOUDFLARE_WORKERS) ||
    Boolean(process.env.CF_PAGES) ||
    Boolean(process.env.HYPERDRIVE_URL)
  );
}

export interface DbExecutionContext {
  client: Client | PoolClient;
  isScoped: boolean;
}

export const dbRequestStorage = new AsyncLocalStorage<DbExecutionContext>();

export async function withDatabaseClient<T>(
  client: Client | PoolClient,
  action: () => Promise<T>
): Promise<T> {
  return dbRequestStorage.run({ client, isScoped: true }, action);
}

export async function runInRequestScope<T>(
  connectionStringOrOptions: string | { connectionString: string; ssl?: any },
  action: () => Promise<T>
): Promise<T> {
  const options =
    typeof connectionStringOrOptions === 'string'
      ? { connectionString: connectionStringOrOptions }
      : connectionStringOrOptions;
  const isLocalOrHyperdrive =
    options.connectionString.includes('localhost') ||
    options.connectionString.includes('127.0.0.1') ||
    options.connectionString.includes('.hyperdrive.local') ||
    options.connectionString.includes('sslmode=disable');
  const clientConfig: {
    connectionString: string;
    ssl?: any;
    connectionTimeoutMillis: number;
    query_timeout: number;
  } = {
    connectionString: options.connectionString,
    connectionTimeoutMillis: 5000,
    query_timeout: 8500,
  };
  if (options.ssl !== undefined) {
    clientConfig.ssl = options.ssl;
  } else {
    clientConfig.ssl = isLocalOrHyperdrive ? false : { rejectUnauthorized: false };
  }
  const client = new Client(clientConfig);
  await client.connect();
  try {
    return await dbRequestStorage.run({ client, isScoped: true }, action);
  } finally {
    await client.end().catch(() => null);
  }
}

function getDatabaseUrl(): string | undefined {
  return (
    process.env.HYPERDRIVE_URL ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.POSTGRES_PRISMA_URL ||
    process.env.POSTGRES_URL_NON_POOLING ||
    process.env.SUPABASE_DB_URL ||
    process.env.NEON_DATABASE_URL ||
    undefined
  );
}

async function createDefaultUsers(): Promise<DbUser[]> {
  const ownerUsername = process.env.OWNER_USERNAME || 'Tehkota321';
  const ownerPassword = process.env.OWNER_PASSWORD || 'Tehkota321';
  const sompokPassword = process.env.KASIR_SOMPOK_PASSWORD || 'sompok123';
  const suyudonoPassword = process.env.KASIR_SUYUDONO_PASSWORD || 'suyudono123';

  const [sompokHash, suyudonoHash, ownerHash] = await Promise.all([
    hashPassword(sompokPassword),
    hashPassword(suyudonoPassword),
    hashPassword(ownerPassword),
  ]);

  const now = new Date().toISOString();
  return [
    {
      id: 'usr_sompok',
      username: 'kasir.sompok',
      passwordHash: sompokHash,
      name: 'Kasir Sompok',
      email: 'kasir.sompok@tehkota.com',
      role: 'kasir',
      branch: 'Sompok',
      active: true,
      updatedAt: now,
    },
    {
      id: 'usr_suyudono',
      username: 'kasir.suyudono',
      passwordHash: suyudonoHash,
      name: 'Kasir Suyudono',
      email: 'kasir.suyudono@tehkota.com',
      role: 'kasir',
      branch: 'Suyudono',
      active: true,
      updatedAt: now,
    },
    {
      id: 'usr_owner',
      username: ownerUsername,
      passwordHash: ownerHash,
      name: 'Owner Teh Kota',
      email: 'owner@tehkota.com',
      role: 'admin',
      branch: 'All',
      active: true,
      updatedAt: now,
    },
  ];
}

function createSeedDay(
  id: string,
  branch: Branch,
  date: string,
  cupSold: number,
  omsetGross: number,
  qrisGross: number,
  expensesList: Array<{ name: string; amount: number }>,
  prevDayStocks?: any[]
): RekapRecord {
  const prevMap: Record<string, number> = {};
  if (prevDayStocks) {
    for (const item of prevDayStocks) {
      prevMap[item.name] = item.st;
    }
  }

  const stocks = createInitialStockRows(prevDayStocks ? prevMap : undefined);

  for (const row of stocks) {
    if (row.name === 'CUP') {
      if (row.sa < 500) row.inQty = 1000;
      row.outQty = cupSold;
      row.st = calculateStokAkhir(row.sa, row.inQty, row.outQty);
      row.so = row.st;
      const slops = Math.floor(Math.max(0, row.so) / 50);
      const rem = Math.max(0, row.so) % 50;
      row.cupDetail = {
        slop: slops,
        pcs: rem,
        rusakPcs: 1,
        calculatedSo: row.so,
      };
    } else if (row.category === 'Tea Series') {
      if (row.sa < 10) row.inQty = 25;
      const out = Math.min(row.sa + row.inQty, Math.floor(cupSold * 0.08) + 2);
      row.outQty = out;
      row.st = calculateStokAkhir(row.sa, row.inQty, row.outQty);
      row.so = row.st;
    } else if (row.category === 'Perlengkapan / Bahan Pokok') {
      if (row.sa < 5) row.inQty = 10;
      const out = row.name.includes('PLASTIK') ? Math.min(row.sa + row.inQty, 2) : 1;
      row.outQty = out;
      row.st = calculateStokAkhir(row.sa, row.inQty, row.outQty);
      row.so = row.st;
    } else {
      const out = 2;
      row.outQty = out;
      row.st = calculateStokAkhir(row.sa, row.inQty, row.outQty);
      row.so = row.st;
    }
  }

  const expenses = expensesList.map((e, i) => ({
    id: `exp_seed_${i + 1}`,
    name: e.name,
    amount: e.amount,
  }));

  const totalPengeluaran = calculateTotalPengeluaran(expenses);
  const omsetAkhir = calculateOmsetAkhir(omsetGross, totalPengeluaran, qrisGross);

  return {
    id,
    branch,
    date,
    timeStr: '21:30:00',
    createdAt: `${date}T14:30:00.000Z`,
    updatedAt: `${date}T14:30:00.000Z`,
    createdBy: `Kasir ${branch}`,
    status: 'saved',
    stocks,
    expenses,
    totalOmset: omsetGross,
    totalPengeluaran,
    qris: qrisGross,
    omsetAkhir,
    gulaDetail: {
      gulaAmbil: 10,
      gulaKemarin: 3,
      sisaGula: 3,
      gulaCair: 1,
      habisGula: 9,
    },
    notes: `Rekapan operasional harian Cabang ${branch} berjalan lancar.`,
  };
}

function generateDefaultRecords(): RekapRecord[] {
  const sompok1 = createSeedDay(
    'rek_sompok_20261101',
    'Sompok',
    '2026-11-01',
    185,
    1480000,
    520000,
    [
      { name: 'Es Batu Kristal (3 sak)', amount: 45000 },
      { name: 'Air Galon isi ulang', amount: 8000 },
    ]
  );

  const sompok2 = createSeedDay(
    'rek_sompok_20261102',
    'Sompok',
    '2026-11-02',
    210,
    1680000,
    640000,
    [
      { name: 'Es Batu Kristal (4 sak)', amount: 60000 },
      { name: 'Kresek Sampah Jumbo', amount: 18000 },
    ],
    sompok1.stocks
  );

  const sompok3 = createSeedDay(
    'rek_sompok_20261103',
    'Sompok',
    '2026-11-03',
    240,
    1920000,
    780000,
    [
      { name: 'Es Batu Kristal (3 sak)', amount: 45000 },
      { name: 'Sabun cuci & spons', amount: 15000 },
    ],
    sompok2.stocks
  );

  const suyudono1 = createSeedDay(
    'rek_suyudono_20261101',
    'Suyudono',
    '2026-11-01',
    170,
    1360000,
    490000,
    [
      { name: 'Es Batu Kristal (3 sak)', amount: 45000 },
      { name: 'Air Galon isi ulang', amount: 8000 },
    ]
  );

  const suyudono2 = createSeedDay(
    'rek_suyudono_20261102',
    'Suyudono',
    '2026-11-02',
    230,
    1840000,
    720000,
    [
      { name: 'Es Batu Kristal (4 sak)', amount: 60000 },
      { name: 'Sedotan tambahan', amount: 20000 },
    ],
    suyudono1.stocks
  );

  const suyudono3 = createSeedDay(
    'rek_suyudono_20261103',
    'Suyudono',
    '2026-11-03',
    205,
    1640000,
    610000,
    [
      { name: 'Es Batu Kristal (3 sak)', amount: 45000 },
      { name: 'Plastik Sampah Besar', amount: 15000 },
    ],
    suyudono2.stocks
  );

  return [sompok1, sompok2, sompok3, suyudono1, suyudono2, suyudono3];
}

async function loadMergedFileDatabase(): Promise<DatabaseSchema> {
  let localParsed: Partial<DatabaseSchema> | null = null;
  let tmpParsed: Partial<DatabaseSchema> | null = null;

  if (fs.existsSync(localDbPath)) {
    try {
      localParsed = JSON.parse(fs.readFileSync(localDbPath, 'utf-8'));
    } catch {}
  }

  if (fs.existsSync(tmpDbPath)) {
    try {
      tmpParsed = JSON.parse(fs.readFileSync(tmpDbPath, 'utf-8'));
    } catch {}
  }

  // Determine whether database already existed (even if all operational records were deleted -> [])
  const localExists = localParsed !== null;
  const tmpExists = tmpParsed !== null;
  const tmpMutationTs = new Date(tmpParsed?.lastMutationAt || 0).getTime();
  const localMutationTs = new Date(localParsed?.lastMutationAt || 0).getTime();

  const mergedRecordsMap = new Map<string, RekapRecord>();

  if (!localExists && !tmpExists) {
    // Brand-new installation with no DB files anywhere -> seed initial sample data once
    for (const r of generateDefaultRecords()) {
      mergedRecordsMap.set(`${r.branch}_${r.date}`, r);
    }
  } else if (tmpExists && tmpParsed?.initialized && tmpMutationTs >= localMutationTs) {
    // tmp holds newer authoritative mutations (including intentional deletions -> must NOT merge old deleted rows back from localParsed)
    for (const r of tmpParsed.records || []) {
      mergedRecordsMap.set(`${r.branch}_${r.date}`, r);
    }
  } else {
    // Load authoritative local file (respecting empty array [] when initialized or auditLogs exist)
    const hasSeedFlag =
      localParsed?.initialized === true ||
      (localParsed?.auditLogs && localParsed.auditLogs.length > 0) ||
      (localParsed?.backups && localParsed.backups.length > 0);
    if (!hasSeedFlag && (!localParsed?.records || localParsed.records.length === 0) && (!tmpParsed?.records || tmpParsed.records.length === 0)) {
      for (const r of generateDefaultRecords()) {
        mergedRecordsMap.set(`${r.branch}_${r.date}`, r);
      }
    } else {
      for (const r of localParsed?.records || []) {
        mergedRecordsMap.set(`${r.branch}_${r.date}`, r);
      }
      if (tmpParsed && Array.isArray(tmpParsed.records)) {
        for (const r of tmpParsed.records) {
          const key = `${r.branch}_${r.date}`;
          const existing = mergedRecordsMap.get(key);
          if (
            !existing ||
            new Date(r.updatedAt || r.createdAt || 0).getTime() >=
              new Date(existing.updatedAt || existing.createdAt || 0).getTime()
          ) {
            mergedRecordsMap.set(key, r);
          }
        }
      }
    }
  }

  // Merge users and ensure passwords are hashed (PBKDF2 or legacy scrypt)
  const userMap = new Map<string, DbUser>();
  for (const u of await createDefaultUsers()) {
    userMap.set(u.id, u);
  }
  const sourceUsers = [...(localParsed?.users || []), ...(tmpParsed?.users || [])];
  for (const su of sourceUsers) {
    if (!su || !su.id) continue;
    const migratedHash = isSupportedPasswordHash(su.passwordHash)
      ? su.passwordHash
      : await hashPassword(su.passwordHash || 'tehkota123');
    userMap.set(su.id, {
      ...su,
      passwordHash: migratedHash,
      active: su.active !== false,
    });
  }

  // Re-apply explicit env var Owner override if set
  if (process.env.OWNER_USERNAME || process.env.OWNER_PASSWORD) {
    const owner = userMap.get('usr_owner');
    if (owner) {
      if (process.env.OWNER_USERNAME) owner.username = process.env.OWNER_USERNAME;
      if (process.env.OWNER_PASSWORD) owner.passwordHash = await hashPassword(process.env.OWNER_PASSWORD);
    }
  }

  // Merge transfers
  const transferMap = new Map<string, BranchTransfer>();
  for (const t of [...(localParsed?.transfers || []), ...(tmpParsed?.transfers || [])]) {
    if (!t || !t.id) continue;
    const prev = transferMap.get(t.id);
    if (
      !prev ||
      new Date(t.updatedAt || t.createdAt || 0).getTime() >=
        new Date(prev.updatedAt || prev.createdAt || 0).getTime()
    ) {
      transferMap.set(t.id, t);
    }
  }

  // Merge auditLogs
  const auditMap = new Map<string, AuditLogEntry>();
  for (const log of [...(localParsed?.auditLogs || []), ...(tmpParsed?.auditLogs || [])]) {
    if (log && log.id && !auditMap.has(log.id)) {
      auditMap.set(log.id, log);
    }
  }

  const finalRecords = Array.from(mergedRecordsMap.values()).sort((a, b) =>
    b.date.localeCompare(a.date)
  );
  const finalTransfers = Array.from(transferMap.values()).sort((a, b) =>
    (b.createdAt || b.date).localeCompare(a.createdAt || a.date)
  );
  const finalAudits = Array.from(auditMap.values()).sort((a, b) =>
    b.timestamp.localeCompare(a.timestamp)
  );
  const finalBackups = [...(localParsed?.backups || tmpParsed?.backups || [])];

  const closingMap = new Map<string, ClosingLogEntry>();
  for (const cl of [...(localParsed?.closingLogs || []), ...(tmpParsed?.closingLogs || [])]) {
    if (!cl || !cl.branch || !cl.date) continue;
    const key = `${cl.branch}_${cl.date}`;
    const prev = closingMap.get(key);
    if (!prev || new Date(cl.lastAttemptAt || 0).getTime() >= new Date(prev.lastAttemptAt || 0).getTime()) {
      closingMap.set(key, cl);
    }
  }
  const finalClosingLogs = Array.from(closingMap.values()).sort((a, b) =>
    b.date.localeCompare(a.date)
  );
  const finalMeta = {
    ...(localParsed?.meta || {}),
    ...(tmpParsed?.meta || {}),
  };

  return {
    initialized: true,
    lastMutationAt:
      tmpParsed?.lastMutationAt ||
      localParsed?.lastMutationAt ||
      new Date().toISOString(),
    users: Array.from(userMap.values()),
    records: finalRecords,
    transfers: finalTransfers,
    auditLogs: finalAudits,
    backups: finalBackups,
    closingLogs: finalClosingLogs,
    meta: finalMeta,
  };
}

function saveFileDatabase(schema: DatabaseSchema) {
  schema.initialized = true;
  schema.lastMutationAt = new Date().toISOString();
  const jsonStr = JSON.stringify(schema, null, 2);
  try {
    if (!fs.existsSync(localDataDir)) fs.mkdirSync(localDataDir, { recursive: true });
    fs.writeFileSync(localDbPath, jsonStr, 'utf-8');
  } catch {
    // Vercel serverless filesystem is read-only outside /tmp
  }
  try {
    if (!fs.existsSync(tmpDataDir)) fs.mkdirSync(tmpDataDir, { recursive: true });
    fs.writeFileSync(tmpDbPath, jsonStr, 'utf-8');
  } catch {}
}

export function applyStockMutationToRecord(
  record: RekapRecord,
  params: {
    items: TransferItem[];
    direction: 'in' | 'out';
    useActualQty: boolean;
    reverse?: boolean;
    operatorName: string;
    transferNumber: string;
  }
): { record: RekapRecord; auditEntry: AuditLogEntry } {
  const { items, direction, useActualQty, reverse = false, operatorName, transferNumber } = params;
  const now = new Date().toISOString();
  const sign = reverse ? -1 : 1;
  const changes: AuditChangeDetail[] = [];
  const customNotes: string[] = [];

  for (const tItem of items) {
    const rawQty = useActualQty ? Number(tItem.actualQty ?? tItem.sentQty) : Number(tItem.sentQty);
    const stockDelta = convertTransferQtyToStockQty(tItem.itemName, rawQty, tItem.unit);
    if (stockDelta <= 0) continue;

    const targetRow = record.stocks.find(
      (s) => s.name.trim().toLowerCase() === tItem.itemName.trim().toLowerCase()
    );

    if (targetRow) {
      const oldIn = targetRow.inQty;
      const oldOut = targetRow.outQty;
      const oldSt = targetRow.st;

      if (direction === 'out') {
        targetRow.outQty = Math.max(0, Math.round((targetRow.outQty + sign * stockDelta) * 100) / 100);
      } else {
        targetRow.inQty = Math.max(0, Math.round((targetRow.inQty + sign * stockDelta) * 100) / 100);
      }
      targetRow.st = calculateStokAkhir(targetRow.sa, targetRow.inQty, targetRow.outQty);

      changes.push({
        field: `stock_${targetRow.name}`,
        label: `Stok ${targetRow.name} (${transferNumber})`,
        before: `IN:${oldIn} OUT:${oldOut} ST:${oldSt}`,
        after: `IN:${targetRow.inQty} OUT:${targetRow.outQty} ST:${targetRow.st}`,
      });
    } else {
      customNotes.push(
        `[${transferNumber}] ${reverse ? 'Pembatalan ' : ''}${direction === 'out' ? 'Keluar ke cabang lain' : 'Masuk dari cabang lain'}: ${tItem.itemName} ${rawQty} ${tItem.unit}`
      );
    }
  }

  if (customNotes.length > 0) {
    record.notes = [record.notes, ...customNotes].filter(Boolean).join('\n');
  }

  const auditEntry: AuditLogEntry = {
    id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    recordId: record.id,
    entityType: 'transfer',
    branch: record.branch,
    date: record.date,
    editedBy: operatorName,
    timestamp: now,
    note: `${reverse ? 'Pembatalan' : direction === 'out' ? 'Pengiriman Keluar' : 'Penerimaan Masuk'} ${transferNumber}`,
    changes,
  };

  record.updatedAt = now;
  record.lastEditedBy = operatorName;
  record.lastEditedAt = now;
  record.revisionCount = (record.revisionCount || 0) + 1;
  record.auditLogs = [auditEntry, ...(record.auditLogs || [])].slice(0, 50);

  return { record, auditEntry };
}

async function getOrCreateRecordForBranchDate(
  branch: Branch,
  date: string,
  operatorName: string,
  getCarryover?: (branch: Branch, date: string) => Promise<any>,
  existingRecord?: RekapRecord
): Promise<RekapRecord> {
  if (existingRecord) {
    return existingRecord;
  }
  const now = new Date().toISOString();
  let freshStocks: StockItemRow[] = [];
  let gulaKemarin = 0;
  let hasPrevGula = false;

  if (getCarryover) {
    try {
      const carryover = await getCarryover(branch, date);
      freshStocks = createInitialStockRows(carryover?.stocks);
      gulaKemarin = carryover?.gulaKemarin || 0;
      hasPrevGula = Boolean(carryover?.hasPreviousGula);
    } catch {
      freshStocks = createInitialStockRows();
    }
  } else {
    freshStocks = createInitialStockRows();
  }

  return {
    id: `rek_${branch.toLowerCase()}_${date.replace(/-/g, '')}`,
    branch,
    date,
    timeStr: getJakartaTimeStr(),
    createdAt: now,
    updatedAt: now,
    createdBy: operatorName,
    status: 'draft',
    stocks: freshStocks,
    expenses: [],
    totalOmset: 0,
    totalPengeluaran: 0,
    qris: 0,
    omsetAkhir: 0,
    gulaDetail: hasPrevGula
      ? {
          gulaAmbil: 0,
          gulaKemarin,
          sisaGula: gulaKemarin,
          gulaCair: 0,
          habisGula: 0,
        }
      : undefined,
    catatanGrab: '',
    catatanBarang: '',
    notes: '',
    revisionCount: 0,
    auditLogs: [],
  };
}

class UnifiedDatabase {
  private pool: Pool | null = null;
  private fileDb: DatabaseSchema | null = null;
  private initPromise: Promise<void> | null = null;
  private mode: 'postgresql' | 'file' = 'file';
  private initError: string | null = null;
  private nextPostgresRetryAt = 0;
  private workerSchemaVerified = false;
  private workerBootstrapDone = false;

  resetWorkerBootstrapState(): void {
    this.workerSchemaVerified = false;
    this.workerBootstrapDone = false;
  }

  getActiveClient(): (Client | PoolClient) | null {
    const store = dbRequestStorage.getStore();
    return store?.client || null;
  }

  isPostgresActive(): boolean {
    return Boolean(this.getActiveClient() || (this.pool && this.mode === 'postgresql'));
  }

  async query<R = any>(text: string, params?: any[]): Promise<{ rows: R[]; rowCount: number | null }> {
    const active = this.getActiveClient();
    if (active) {
      const res = await active.query(text, params);
      return { rows: res.rows, rowCount: res.rowCount ?? null };
    }
    if (this.pool && this.mode === 'postgresql') {
      const res = await this.pool.query(text, params);
      return { rows: res.rows, rowCount: res.rowCount ?? null };
    }
    throw new DatabaseUnavailableError('Koneksi basis data PostgreSQL tidak tersedia.');
  }

  async acquireClient(): Promise<{ client: Client | PoolClient; release: () => void }> {
    const active = this.getActiveClient();
    if (active) {
      return { client: active, release: () => {} };
    }
    if (this.pool && this.mode === 'postgresql') {
      const poolClient = await this.pool.connect();
      return { client: poolClient, release: () => poolClient.release() };
    }
    throw new DatabaseUnavailableError('Koneksi basis data PostgreSQL tidak tersedia.');
  }

  async init(): Promise<void> {
    const activeClient = this.getActiveClient();
    if (activeClient) {
      this.mode = 'postgresql';
      await this.ensureWorkerPostgresReady(activeClient);
      return;
    }
    if (
      this.mode === 'file' &&
      getDatabaseUrl() &&
      this.nextPostgresRetryAt > 0 &&
      Date.now() >= this.nextPostgresRetryAt
    ) {
      this.initPromise = null;
    }
    if (!this.initPromise) {
      this.initPromise = this._initialize();
    }
    return this.initPromise;
  }

  private async ensureWorkerPostgresReady(client: Client | PoolClient): Promise<void> {
    if (this.workerBootstrapDone) {
      return;
    }
    const isWorkersScope = Boolean(
      process.env.CLOUDFLARE_WORKERS || process.env.CF_PAGES || process.env.HYPERDRIVE_URL
    );
    if (!isWorkersScope) {
      return;
    }
    if (process.env.SKIP_DB_BOOTSTRAP === '1' || process.env.SKIP_DB_INIT === '1') {
      return;
    }

    if (!this.workerSchemaVerified) {
      await this.ensurePostgresSchema(client, { tablesOnly: true });
      this.workerSchemaVerified = true;
    }

    await this.ensureDefaultUsersIfEmpty(client, true);
    this.workerBootstrapDone = true;
  }

  private async _initialize(): Promise<void> {
    const dbUrl = getDatabaseUrl();
    this.initError = null;

    if (dbUrl) {
      try {
        const isLocalhost = dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1');
        this.pool = new Pool({
          connectionString: dbUrl,
          ssl: isLocalhost ? false : { rejectUnauthorized: false },
          max: isVercel ? 3 : 10,
          idleTimeoutMillis: isVercel ? 10000 : 30000,
          connectionTimeoutMillis: isVercel ? 5000 : 12000,
          query_timeout: 8500,
        });

        if (!shouldSkipSchemaBootstrap()) {
          await this.ensurePostgresSchema(this.pool);
          await this.migrateFileToPostgresIfEmpty();
        } else {
          // Verify connectivity with 1 fast query on cold start
          await this.pool.query('SELECT 1');
          // On Workers/Hyperdrive URL mode without explicit opt-out, ensure required tables & base accounts exist (no dummy records!)
          if (process.env.SKIP_DB_BOOTSTRAP !== '1' && process.env.SKIP_DB_INIT !== '1') {
            await this.ensurePostgresSchema(this.pool, { tablesOnly: true });
            await this.ensureDefaultUsersIfEmpty(this.pool, false);
          }
        }
        this.mode = 'postgresql';
        this.nextPostgresRetryAt = 0;
        return;
      } catch (err: any) {
        this.initError = err?.message || 'Koneksi PostgreSQL gagal';
        if (this.pool) {
          await this.pool.end().catch(() => null);
        }
        this.pool = null;
        this.nextPostgresRetryAt = Date.now() + 10000;

        if (isProductionLike()) {
          throw new DatabaseUnavailableError(
            `Koneksi basis data PostgreSQL gagal (${err?.message || 'Server database tidak merespons'}). Permintaan ditolak secara aman untuk mencegah inkonsistensi data.`
          );
        }
        console.error('[Teh Kota DB] PostgreSQL connection failed, falling back to JSON store in dev mode:', err);
      }
    } else if (isProductionLike()) {
      throw new DatabaseUnavailableError(
        'Konfigurasi database (DATABASE_URL / Hyperdrive) belum diatur pada lingkungan server.'
      );
    }

    this.fileDb = await loadMergedFileDatabase();
    saveFileDatabase(this.fileDb);
    this.mode = 'file';
  }

  private async ensureDefaultUsersIfEmpty(
    executor: Client | PoolClient | Pool,
    isDedicatedClient: boolean
  ): Promise<void> {
    // Fast read-only check: avoid opening transactions or hashing passwords when accounts already exist
    const userExistsRes = await executor.query('SELECT 1 FROM tk_users LIMIT 1');
    if ((userExistsRes.rowCount || 0) > 0) {
      return;
    }

    const client: Client | PoolClient = isDedicatedClient
      ? (executor as Client | PoolClient)
      : await (executor as Pool).connect();
    const shouldRelease = !isDedicatedClient;

    try {
      await client.query('BEGIN');
      // Best-effort transaction-scoped advisory lock to serialize concurrent cold-start requests across isolates
      try {
        await client.query('SAVEPOINT sp_tk_user_seed_lock');
        await client.query('SELECT pg_advisory_xact_lock(928374651)');
        await client.query('RELEASE SAVEPOINT sp_tk_user_seed_lock');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT sp_tk_user_seed_lock').catch(() => {});
      }

      const recheck = await client.query('SELECT 1 FROM tk_users LIMIT 1');
      if ((recheck.rowCount || 0) === 0) {
        const defaultUsers = await createDefaultUsers();
        for (const u of defaultUsers) {
          await client.query(
            `INSERT INTO tk_users (id, username, password_hash, name, email, role, branch, active, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT DO NOTHING`,
            [
              u.id,
              u.username,
              u.passwordHash,
              u.name,
              u.email,
              u.role,
              u.branch,
              u.active !== false,
              u.updatedAt || new Date().toISOString(),
            ]
          );
        }
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      if (shouldRelease) {
        (client as PoolClient).release();
      }
    }
  }

  private async ensurePostgresSchema(
    executor?: Client | PoolClient | Pool,
    options?: { tablesOnly?: boolean }
  ): Promise<void> {
    const target = executor || this.pool;
    if (!target) return;
    const tablesOnly = Boolean(options?.tablesOnly);

    // Fast read-only catalog check avoids taking DDL ShareUpdateExclusiveLock on every cold start
    try {
      const checkSql = tablesOnly
        ? `SELECT to_regclass('public.tk_users') IS NOT NULL AS u,
                  to_regclass('public.tk_records') IS NOT NULL AS r,
                  to_regclass('public.tk_transfers') IS NOT NULL AS t,
                  to_regclass('public.tk_audit_logs') IS NOT NULL AS a,
                  to_regclass('public.tk_backups') IS NOT NULL AS b,
                  to_regclass('public.tk_app_meta') IS NOT NULL AS m,
                  to_regclass('public.tk_closing_logs') IS NOT NULL AS c`
        : `SELECT to_regclass('public.tk_users') IS NOT NULL AS u,
                  to_regclass('public.tk_records') IS NOT NULL AS r,
                  to_regclass('public.tk_transfers') IS NOT NULL AS t,
                  to_regclass('public.tk_audit_logs') IS NOT NULL AS a,
                  to_regclass('public.tk_backups') IS NOT NULL AS b,
                  to_regclass('public.tk_app_meta') IS NOT NULL AS m,
                  to_regclass('public.tk_closing_logs') IS NOT NULL AS c,
                  to_regclass('public.idx_tk_records_updated_at') IS NOT NULL AS iru,
                  to_regclass('public.idx_tk_records_date') IS NOT NULL AS ird,
                  to_regclass('public.idx_tk_records_draft_branch_date') IS NOT NULL AS irdbd,
                  to_regclass('public.idx_tk_records_status_expr') IS NOT NULL AS irse,
                  to_regclass('public.idx_tk_transfers_updated_at') IS NOT NULL AS itu,
                  to_regclass('public.idx_tk_transfers_sender_date') IS NOT NULL AS itsd,
                  to_regclass('public.idx_tk_transfers_receiver_date') IS NOT NULL AS itrd,
                  to_regclass('public.idx_tk_audit_record_ts') IS NOT NULL AS iar,
                  to_regclass('public.idx_tk_audit_branch_ts') IS NOT NULL AS iab`;
      const check = await target.query(checkSql);
      const row = check.rows[0];
      const tablesPresent = Boolean(
        row?.u && row?.r && row?.t && row?.a && row?.b && row?.m && row?.c
      );
      if (tablesOnly && tablesPresent) {
        return;
      }
      if (
        !tablesOnly &&
        tablesPresent &&
        row?.iru &&
        row?.ird &&
        row?.irdbd &&
        row?.irse &&
        row?.itu &&
        row?.itsd &&
        row?.itrd &&
        row?.iar &&
        row?.iab
      ) {
        return;
      }
    } catch {
      // Proceed to idempotent CREATE IF NOT EXISTS fallback if catalog check is unsupported
    }

    await target.query(`
      CREATE TABLE IF NOT EXISTS tk_users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL,
        branch TEXT NOT NULL,
        active BOOLEAN NOT NULL DEFAULT true,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tk_records (
        id TEXT PRIMARY KEY,
        branch TEXT NOT NULL,
        date TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data JSONB NOT NULL,
        UNIQUE (branch, date)
      );

      CREATE INDEX IF NOT EXISTS idx_tk_records_branch_date ON tk_records (branch, date DESC);
      CREATE INDEX IF NOT EXISTS idx_tk_records_branch_updated_at ON tk_records (branch, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tk_records_updated_at ON tk_records (updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tk_records_date ON tk_records (date DESC);
      CREATE INDEX IF NOT EXISTS idx_tk_records_draft_branch_date ON tk_records (branch, date DESC) WHERE (data->>'status') = 'draft';
      CREATE INDEX IF NOT EXISTS idx_tk_records_status_expr ON tk_records ((COALESCE(data->>'status', 'saved')), branch, date DESC);

      CREATE TABLE IF NOT EXISTS tk_transfers (
        id TEXT PRIMARY KEY,
        transfer_number TEXT UNIQUE NOT NULL,
        date TEXT NOT NULL,
        sender_branch TEXT NOT NULL,
        receiver_branch TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data JSONB NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tk_transfers_status_date ON tk_transfers (status, date DESC);
      CREATE INDEX IF NOT EXISTS idx_tk_transfers_updated_at ON tk_transfers (updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tk_transfers_sender_date ON tk_transfers (sender_branch, date DESC);
      CREATE INDEX IF NOT EXISTS idx_tk_transfers_sender_updated_at ON tk_transfers (sender_branch, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tk_transfers_receiver_date ON tk_transfers (receiver_branch, date DESC);
      CREATE INDEX IF NOT EXISTS idx_tk_transfers_receiver_updated_at ON tk_transfers (receiver_branch, updated_at DESC);

      CREATE TABLE IF NOT EXISTS tk_audit_logs (
        id TEXT PRIMARY KEY,
        record_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        data JSONB NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tk_audit_ts ON tk_audit_logs (timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_tk_audit_record_ts ON tk_audit_logs (record_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_tk_audit_branch_ts ON tk_audit_logs (branch, timestamp DESC);

      CREATE TABLE IF NOT EXISTS tk_backups (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        note TEXT NOT NULL,
        records_count INTEGER NOT NULL,
        transfers_count INTEGER NOT NULL,
        users_count INTEGER NOT NULL,
        snapshot JSONB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tk_app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tk_closing_logs (
        id TEXT PRIMARY KEY,
        branch TEXT NOT NULL,
        date TEXT NOT NULL,
        status TEXT NOT NULL,
        trigger_source TEXT NOT NULL,
        reason TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 1,
        last_attempt_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by TEXT,
        data JSONB NOT NULL,
        UNIQUE (branch, date)
      );

      CREATE INDEX IF NOT EXISTS idx_tk_closing_logs_date ON tk_closing_logs (date DESC);
    `);
  }

  private async migrateFileToPostgresIfEmpty(): Promise<void> {
    if (!this.pool) return;

    // Fast path: 2 lightweight single-row queries before touching filesystem or COUNT(*) scans
    const [userExistsRes, metaRes] = await Promise.all([
      this.pool.query('SELECT 1 FROM tk_users LIMIT 1'),
      this.pool.query(`SELECT value FROM tk_app_meta WHERE key = 'initial_seed_completed' LIMIT 1`),
    ]);

    const hasUsers = (userExistsRes.rowCount || 0) > 0;
    const isSeedCompleted = metaRes.rows[0]?.value === 'true';
    if (hasUsers && isSeedCompleted) {
      return;
    }

    const seed = await loadMergedFileDatabase();

    // 1. Always preserve/ensure base accounts exist ONLY if tk_users has 0 rows
    if (!hasUsers) {
      for (const u of seed.users) {
        await this.pool.query(
          `INSERT INTO tk_users (id, username, password_hash, name, email, role, branch, active, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
          [
            u.id,
            u.username,
            u.passwordHash,
            u.name,
            u.email,
            u.role,
            u.branch,
            u.active !== false,
            u.updatedAt || new Date().toISOString(),
          ]
        );
      }
    }

    // 2. Check one-time seed marker so intentionally deleted records are NEVER resurrected!
    if (isSeedCompleted) {
      return;
    }

    // Check whether this PostgreSQL DB already had any operational activity before v1.4.0 upgrade
    const [recRes, trRes, audRes, bakRes] = await Promise.all([
      this.pool.query('SELECT 1 FROM tk_records LIMIT 1'),
      this.pool.query('SELECT 1 FROM tk_transfers LIMIT 1'),
      this.pool.query('SELECT 1 FROM tk_audit_logs LIMIT 1'),
      this.pool.query('SELECT 1 FROM tk_backups LIMIT 1'),
    ]);
    const hasAnyPriorData =
      (recRes.rowCount || 0) > 0 ||
      (trRes.rowCount || 0) > 0 ||
      (audRes.rowCount || 0) > 0 ||
      (bakRes.rowCount || 0) > 0;

    const now = new Date().toISOString();
    if (hasAnyPriorData) {
      await this.pool.query(
        `INSERT INTO tk_app_meta (key, value, updated_at) VALUES ('initial_seed_completed', 'true', $1)
         ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = EXCLUDED.updated_at`,
        [now]
      );
      return;
    }

    // Truly brand-new empty database -> seed once inside a transaction
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const r of seed.records) {
        await client.query(
          `INSERT INTO tk_records (id, branch, date, updated_at, data)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (branch, date) DO NOTHING`,
          [r.id, r.branch, r.date, r.updatedAt || r.createdAt || now, JSON.stringify(r)]
        );
      }
      for (const t of seed.transfers) {
        await client.query(
          `INSERT INTO tk_transfers (id, transfer_number, date, sender_branch, receiver_branch, status, updated_at, data)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`,
          [
            t.id,
            t.transferNumber,
            t.date,
            t.senderBranch,
            t.receiverBranch,
            t.status,
            t.updatedAt || t.createdAt,
            JSON.stringify(t),
          ]
        );
      }
      for (const a of seed.auditLogs) {
        await client.query(
          `INSERT INTO tk_audit_logs (id, record_id, branch, timestamp, data)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
          [a.id, a.recordId, a.branch, a.timestamp, JSON.stringify(a)]
        );
      }
      await client.query(
        `INSERT INTO tk_app_meta (key, value, updated_at) VALUES ('initial_seed_completed', 'true', $1)
         ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = EXCLUDED.updated_at`,
        [now]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  getStorageInfo() {
    const activeClient = this.getActiveClient();
    const hasDatabaseUrl = Boolean(getDatabaseUrl() || activeClient);
    const persistentCloud = this.mode === 'postgresql' && Boolean(this.pool || activeClient);
    return {
      mode: this.mode,
      isVercel,
      hasDatabaseUrl,
      persistentCloud,
      ephemeralWarning: isVercel && !persistentCloud,
      initError: this.initError,
    };
  }

  async getHealthCounts(): Promise<{ recordsCount: number; transfersCount: number; usersCount: number }> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query(
        `SELECT
          (SELECT COUNT(*)::int FROM tk_records) AS records_count,
          (SELECT COUNT(*)::int FROM tk_transfers) AS transfers_count,
          (SELECT COUNT(*)::int FROM tk_users) AS users_count`
      );
      const row = res.rows[0];
      return {
        recordsCount: Number(row?.records_count) || 0,
        transfersCount: Number(row?.transfers_count) || 0,
        usersCount: Number(row?.users_count) || 0,
      };
    }
    return {
      recordsCount: this.fileDb!.records.length,
      transfersCount: this.fileDb!.transfers.length,
      usersCount: this.fileDb!.users.length,
    };
  }

  async getSyncWatermark(filter?: {
    branch?: string;
    transferBranch?: string;
    auditBranch?: string;
  }): Promise<{ maxRecordAt: string | null; maxTransferAt: string | null; maxAuditAt: string | null }> {
    await this.init();
    const recordBranch = filter?.branch && filter.branch !== 'All' ? filter.branch : null;
    const transferBranch =
      filter?.transferBranch && filter.transferBranch !== 'All' ? filter.transferBranch : null;
    const auditBranch = filter?.auditBranch && filter.auditBranch !== 'All' ? filter.auditBranch : null;

    if (this.isPostgresActive()) {
      const res = await this.query(
        `SELECT
          (SELECT MAX(updated_at) FROM tk_records WHERE ($1::text IS NULL OR branch = $1)) AS max_record_at,
          (SELECT MAX(updated_at) FROM tk_transfers WHERE ($2::text IS NULL OR sender_branch = $2 OR receiver_branch = $2)) AS max_transfer_at,
          (SELECT MAX(timestamp) FROM tk_audit_logs WHERE ($3::text IS NULL OR branch = $3 OR branch = 'All')) AS max_audit_at`,
        [recordBranch, transferBranch, auditBranch]
      );
      const row = res.rows[0];
      return {
        maxRecordAt: row?.max_record_at ?? null,
        maxTransferAt: row?.max_transfer_at ?? null,
        maxAuditAt: row?.max_audit_at ?? null,
      };
    }

    const pickMaxIso = (values: Array<string | undefined>): string | null => {
      let best: string | null = null;
      let bestMs = -Infinity;
      for (const v of values) {
        if (!v) continue;
        const ms = new Date(v).getTime();
        if (!Number.isNaN(ms) && ms > bestMs) {
          bestMs = ms;
          best = v;
        }
      }
      return best;
    };

    const records = recordBranch
      ? this.fileDb!.records.filter((r) => r.branch === recordBranch)
      : this.fileDb!.records;
    const transfers = transferBranch
      ? this.fileDb!.transfers.filter(
          (t) => t.senderBranch === transferBranch || t.receiverBranch === transferBranch
        )
      : this.fileDb!.transfers;
    const audits = auditBranch
      ? this.fileDb!.auditLogs.filter((l) => l.branch === auditBranch || l.branch === 'All')
      : this.fileDb!.auditLogs;

    return {
      maxRecordAt: pickMaxIso(records.map((r) => r.updatedAt || r.createdAt)),
      maxTransferAt: pickMaxIso(transfers.map((t) => t.updatedAt || t.createdAt)),
      maxAuditAt: pickMaxIso(audits.map((a) => a.timestamp)),
    };
  }

  // ---- USERS ----
  async getUsers(): Promise<DbUser[]> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query('SELECT * FROM tk_users ORDER BY role ASC, username ASC');
      return res.rows.map((row) => ({
        id: row.id,
        username: row.username,
        passwordHash: row.password_hash,
        name: row.name,
        email: row.email,
        role: row.role,
        branch: row.branch,
        active: row.active,
        updatedAt: row.updated_at,
      }));
    }
    return this.fileDb!.users;
  }

  async getUserByUsername(username: string): Promise<DbUser | undefined> {
    await this.init();
    const target = username.trim().toLowerCase();
    if (this.isPostgresActive()) {
      const res = await this.query(
        'SELECT * FROM tk_users WHERE LOWER(username) = $1 LIMIT 1',
        [target]
      );
      const row = res.rows[0];
      if (!row) return undefined;
      return {
        id: row.id,
        username: row.username,
        passwordHash: row.password_hash,
        name: row.name,
        email: row.email,
        role: row.role,
        branch: row.branch,
        active: row.active,
        updatedAt: row.updated_at,
      };
    }
    return this.fileDb!.users.find((u) => u.username.toLowerCase() === target);
  }

  async getUserById(id: string): Promise<DbUser | undefined> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query('SELECT * FROM tk_users WHERE id = $1 LIMIT 1', [id]);
      const row = res.rows[0];
      if (!row) return undefined;
      return {
        id: row.id,
        username: row.username,
        passwordHash: row.password_hash,
        name: row.name,
        email: row.email,
        role: row.role,
        branch: row.branch,
        active: row.active,
        updatedAt: row.updated_at,
      };
    }
    return this.fileDb!.users.find((u) => u.id === id);
  }

  async getUserByIdWithRevocation(id: string): Promise<{ user: DbUser; revokedBeforeMs: number } | null> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query(
        `SELECT u.id, u.username, u.password_hash, u.name, u.email, u.role, u.branch, u.active, u.updated_at, m.value AS revoked_raw
         FROM tk_users u
         LEFT JOIN tk_app_meta m ON m.key = 'token_revoked_before_ms:' || u.id
         WHERE u.id = $1 LIMIT 1`,
        [id]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        user: {
          id: row.id,
          username: row.username,
          passwordHash: row.password_hash,
          name: row.name,
          email: row.email,
          role: row.role,
          branch: row.branch,
          active: row.active,
          updatedAt: row.updated_at,
        },
        revokedBeforeMs: row.revoked_raw ? Number(row.revoked_raw) || 0 : 0,
      };
    }
    const user = await this.getUserById(id);
    if (!user) return null;
    const revokedRaw = typeof this.getMeta === 'function' ? await this.getMeta(`token_revoked_before_ms:${id}`).catch(() => null) : null;
    return { user, revokedBeforeMs: revokedRaw ? Number(revokedRaw) || 0 : 0 };
  }

  async getUserByUsernameWithRevocation(username: string): Promise<{ user: DbUser; revokedBeforeMs: number } | null> {
    await this.init();
    const target = username.trim().toLowerCase();
    if (this.isPostgresActive()) {
      const res = await this.query(
        `SELECT u.id, u.username, u.password_hash, u.name, u.email, u.role, u.branch, u.active, u.updated_at, m.value AS revoked_raw
         FROM tk_users u
         LEFT JOIN tk_app_meta m ON m.key = 'token_revoked_before_ms:' || u.id
         WHERE LOWER(u.username) = $1 LIMIT 1`,
        [target]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        user: {
          id: row.id,
          username: row.username,
          passwordHash: row.password_hash,
          name: row.name,
          email: row.email,
          role: row.role,
          branch: row.branch,
          active: row.active,
          updatedAt: row.updated_at,
        },
        revokedBeforeMs: row.revoked_raw ? Number(row.revoked_raw) || 0 : 0,
      };
    }
    const user = await this.getUserByUsername(username);
    if (!user) return null;
    const revokedRaw = typeof this.getMeta === 'function' ? await this.getMeta(`token_revoked_before_ms:${user.id}`).catch(() => null) : null;
    return { user, revokedBeforeMs: revokedRaw ? Number(revokedRaw) || 0 : 0 };
  }

  async getActiveKasirByBranchWithRevocation(branch: Branch): Promise<{ user: DbUser; revokedBeforeMs: number } | null> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query(
        `SELECT u.id, u.username, u.password_hash, u.name, u.email, u.role, u.branch, u.active, u.updated_at, m.value AS revoked_raw
         FROM tk_users u
         LEFT JOIN tk_app_meta m ON m.key = 'token_revoked_before_ms:' || u.id
         WHERE u.branch = $1 AND u.role = 'kasir' AND u.active = true
         LIMIT 1`,
        [branch]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        user: {
          id: row.id,
          username: row.username,
          passwordHash: row.password_hash,
          name: row.name,
          email: row.email,
          role: row.role,
          branch: row.branch,
          active: row.active,
          updatedAt: row.updated_at,
        },
        revokedBeforeMs: row.revoked_raw ? Number(row.revoked_raw) || 0 : 0,
      };
    }
    const users = await this.getUsers();
    const user = users.find((u) => u.branch === branch && u.role === 'kasir' && u.active !== false);
    if (!user) return null;
    const revokedRaw = typeof this.getMeta === 'function' ? await this.getMeta(`token_revoked_before_ms:${user.id}`).catch(() => null) : null;
    return { user, revokedBeforeMs: revokedRaw ? Number(revokedRaw) || 0 : 0 };
  }

  async upsertUser(user: DbUser): Promise<DbUser> {
    await this.init();
    const updatedUser: DbUser = {
      ...user,
      active: user.active !== false,
      updatedAt: new Date().toISOString(),
    };
    if (this.isPostgresActive()) {
      await this.query(
        `INSERT INTO tk_users (id, username, password_hash, name, email, role, branch, active, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO UPDATE SET
           username = EXCLUDED.username,
           password_hash = EXCLUDED.password_hash,
           name = EXCLUDED.name,
           email = EXCLUDED.email,
           role = EXCLUDED.role,
           branch = EXCLUDED.branch,
           active = EXCLUDED.active,
           updated_at = EXCLUDED.updated_at`,
        [
          updatedUser.id,
          updatedUser.username,
          updatedUser.passwordHash,
          updatedUser.name,
          updatedUser.email,
          updatedUser.role,
          updatedUser.branch,
          updatedUser.active,
          updatedUser.updatedAt,
        ]
      );
      return updatedUser;
    }

    const idx = this.fileDb!.users.findIndex((u) => u.id === updatedUser.id);
    if (idx >= 0) this.fileDb!.users[idx] = updatedUser;
    else this.fileDb!.users.push(updatedUser);
    saveFileDatabase(this.fileDb!);
    return updatedUser;
  }

  // ---- RECORDS ----
  async getRecords(filter?: {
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
  }): Promise<RekapRecord[]> {
    await this.init();
    const trimmedSearch = filter?.search ? filter.search.trim() : '';
    let list: RekapRecord[] = [];
    if (this.isPostgresActive()) {
      const clauses: string[] = [];
      const params: any[] = [];
      if (filter?.branch && filter.branch !== 'All') {
        params.push(filter.branch);
        clauses.push(`branch = $${params.length}`);
      }
      if (filter?.date) {
        params.push(filter.date);
        clauses.push(`date = $${params.length}`);
      } else if (filter?.month) {
        params.push(`${filter.month}%`);
        clauses.push(`date LIKE $${params.length}`);
      }
      if (filter?.startDate) {
        params.push(filter.startDate);
        clauses.push(`date >= $${params.length}`);
      }
      if (filter?.endDate) {
        params.push(filter.endDate);
        clauses.push(`date <= $${params.length}`);
      }
      if (filter?.beforeDate) {
        params.push(filter.beforeDate);
        clauses.push(`date < $${params.length}`);
      }
      if (filter?.afterDate) {
        params.push(filter.afterDate);
        clauses.push(`date > $${params.length}`);
      }
      if (filter?.status === 'draft') {
        clauses.push(`(data->>'status') = 'draft'`);
      } else if (filter?.status === 'final') {
        clauses.push(`COALESCE(data->>'status', 'saved') != 'draft'`);
      }
      if (filter?.since) {
        params.push(filter.since);
        clauses.push(`updated_at > $${params.length}`);
      }
      if (trimmedSearch) {
        const escaped = trimmedSearch.replace(/[\\%_]/g, '\\$&');
        params.push(`%${escaped}%`);
        const p = `$${params.length}`;
        clauses.push(
          `(date ILIKE ${p} ESCAPE '\\' OR branch ILIKE ${p} ESCAPE '\\' OR COALESCE(data->>'createdBy', '') ILIKE ${p} ESCAPE '\\' OR COALESCE(data->>'lastEditedBy', '') ILIKE ${p} ESCAPE '\\' OR COALESCE(data->>'notes', '') ILIKE ${p} ESCAPE '\\' OR COALESCE(data->>'catatanGrab', '') ILIKE ${p} ESCAPE '\\' OR COALESCE(data->>'catatanBarang', '') ILIKE ${p} ESCAPE '\\')`
        );
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      let limitSql = '';
      if (filter?.limit && filter.limit > 0) {
        params.push(Math.min(500, Math.floor(filter.limit)));
        limitSql = ` LIMIT $${params.length}`;
      }
      const res = await this.query(
        `SELECT data FROM tk_records ${where} ORDER BY date DESC${limitSql}`,
        params
      );
      list = res.rows.map((r) => r.data as RekapRecord);
    } else {
      list = [...this.fileDb!.records];
      if (filter?.branch && filter.branch !== 'All') {
        list = list.filter((r) => r.branch === filter.branch);
      }
      if (filter?.date) {
        list = list.filter((r) => r.date === filter.date);
      } else if (filter?.month) {
        list = list.filter((r) => r.date.startsWith(filter.month!));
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
        const sinceMs = new Date(filter.since).getTime();
        if (!Number.isNaN(sinceMs)) {
          list = list.filter((r) => new Date(r.updatedAt || r.createdAt || 0).getTime() > sinceMs);
        }
      }
      if (trimmedSearch) {
        const q = trimmedSearch.toLowerCase();
        list = list.filter(
          (r) =>
            r.date.includes(q) ||
            r.branch.toLowerCase().includes(q) ||
            (r.createdBy && r.createdBy.toLowerCase().includes(q)) ||
            (r.lastEditedBy && r.lastEditedBy.toLowerCase().includes(q)) ||
            (r.notes && r.notes.toLowerCase().includes(q)) ||
            (r.catatanGrab && r.catatanGrab.toLowerCase().includes(q)) ||
            (r.catatanBarang && r.catatanBarang.toLowerCase().includes(q))
        );
      }
      list.sort((a, b) => b.date.localeCompare(a.date));
      if (filter?.limit && filter.limit > 0) {
        list = list.slice(0, filter.limit);
      }
    }
    return list;
  }

  async getRecordById(id: string): Promise<RekapRecord | undefined> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query('SELECT data FROM tk_records WHERE id = $1 LIMIT 1', [id]);
      return res.rows[0]?.data as RekapRecord | undefined;
    }
    return this.fileDb!.records.find((r) => r.id === id);
  }

  async getRecordByBranchDate(branch: Branch, date: string): Promise<RekapRecord | undefined> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query(
        'SELECT data FROM tk_records WHERE branch = $1 AND date = $2 LIMIT 1',
        [branch, date]
      );
      return res.rows[0]?.data as RekapRecord | undefined;
    }
    return this.fileDb!.records.find((r) => r.branch === branch && r.date === date);
  }

  async upsertRecord(record: RekapRecord): Promise<RekapRecord> {
    await this.init();
    if (this.isPostgresActive()) {
      await this.query(
        `INSERT INTO tk_records (id, branch, date, updated_at, data)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (branch, date) DO UPDATE SET
           id = EXCLUDED.id,
           updated_at = EXCLUDED.updated_at,
           data = EXCLUDED.data`,
        [
          record.id,
          record.branch,
          record.date,
          record.updatedAt || new Date().toISOString(),
          JSON.stringify(record),
        ]
      );
      return record;
    }

    const idx = this.fileDb!.records.findIndex(
      (r) => r.id === record.id || (r.branch === record.branch && r.date === record.date)
    );
    if (idx >= 0) this.fileDb!.records[idx] = record;
    else this.fileDb!.records.push(record);
    this.fileDb!.records.sort((a, b) => b.date.localeCompare(a.date));
    saveFileDatabase(this.fileDb!);
    return record;
  }

  async getRecordsByBranchDates(items: Array<{ branch: Branch; date: string }>): Promise<RekapRecord[]> {
    await this.init();
    if (!items || items.length === 0) return [];

    if (this.isPostgresActive()) {
      const branches = items.map((i) => i.branch);
      const dates = items.map((i) => i.date);
      const res = await this.query(
        `SELECT data FROM tk_records
         WHERE (branch, date) IN (
           SELECT * FROM unnest($1::text[], $2::text[])
         )`,
        [branches, dates]
      );
      return res.rows.map((r) => r.data as RekapRecord);
    }

    const pairSet = new Set(items.map((i) => `${i.branch}:::${i.date}`));
    return this.fileDb!.records.filter((r) => pairSet.has(`${r.branch}:::${r.date}`));
  }

  async upsertRecordsBatch(records: RekapRecord[]): Promise<RekapRecord[]> {
    await this.init();
    if (!records || records.length === 0) return [];

    if (this.isPostgresActive()) {
      const { client, release } = await this.acquireClient();
      try {
        await client.query('BEGIN');
        for (let i = 0; i < records.length; i += 100) {
          const chunk = records.slice(i, i + 100);
          await client.query(
            `INSERT INTO tk_records (id, branch, date, updated_at, data)
             SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::jsonb[])
             ON CONFLICT (branch, date) DO UPDATE SET
               id = EXCLUDED.id,
               updated_at = EXCLUDED.updated_at,
               data = EXCLUDED.data`,
            [
              chunk.map((r) => r.id),
              chunk.map((r) => r.branch),
              chunk.map((r) => r.date),
              chunk.map((r) => r.updatedAt || new Date().toISOString()),
              chunk.map((r) => JSON.stringify(r)),
            ]
          );
        }
        await client.query('COMMIT');
        return records;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        release();
      }
    }

    for (const record of records) {
      const idx = this.fileDb!.records.findIndex(
        (r) => r.id === record.id || (r.branch === record.branch && r.date === record.date)
      );
      if (idx >= 0) this.fileDb!.records[idx] = record;
      else this.fileDb!.records.push(record);
    }
    this.fileDb!.records.sort((a, b) => b.date.localeCompare(a.date));
    saveFileDatabase(this.fileDb!);
    return records;
  }

  async deleteRecord(id: string): Promise<RekapRecord | null> {
    await this.init();
    if (this.isPostgresActive()) {
      const { client, release } = await this.acquireClient();
      try {
        await client.query('BEGIN');
        const res = await client.query('DELETE FROM tk_records WHERE id = $1 RETURNING data', [id]);
        await client.query(
          `INSERT INTO tk_app_meta (key, value, updated_at) VALUES ('initial_seed_completed', 'true', $1)
           ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = EXCLUDED.updated_at`,
          [new Date().toISOString()]
        );
        await client.query('COMMIT');
        return (res.rows[0]?.data as RekapRecord) || null;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        release();
      }
    }
    const idx = this.fileDb!.records.findIndex((r) => r.id === id);
    if (idx === -1) return null;
    const [deleted] = this.fileDb!.records.splice(idx, 1);
    saveFileDatabase(this.fileDb!);
    return deleted;
  }

  async deleteRecordWithAudit(
    id: string,
    auditFactory: (deleted: RekapRecord) => AuditLogEntry
  ): Promise<{ deleted: RekapRecord; auditEntry: AuditLogEntry; remainingCount: number } | null> {
    await this.init();
    if (this.isPostgresActive()) {
      const { client, release } = await this.acquireClient();
      try {
        await client.query('BEGIN');
        const res = await client.query('DELETE FROM tk_records WHERE id = $1 RETURNING data', [id]);
        const deleted = (res.rows[0]?.data as RekapRecord) || null;
        if (!deleted) {
          await client.query('ROLLBACK');
          return null;
        }
        const auditEntry = auditFactory(deleted);
        await client.query(
          `INSERT INTO tk_audit_logs (id, record_id, branch, timestamp, data)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
          [auditEntry.id, auditEntry.recordId, auditEntry.branch, auditEntry.timestamp, JSON.stringify(auditEntry)]
        );
        await client.query(
          `INSERT INTO tk_app_meta (key, value, updated_at) VALUES ('initial_seed_completed', 'true', $1)
           ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = EXCLUDED.updated_at`,
          [new Date().toISOString()]
        );
        const rem = await client.query('SELECT COUNT(*)::int AS cnt FROM tk_records');
        await client.query('COMMIT');
        return {
          deleted,
          auditEntry,
          remainingCount: rem.rows[0]?.cnt || 0,
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        release();
      }
    }

    const idx = this.fileDb!.records.findIndex((r) => r.id === id);
    if (idx === -1) return null;
    const [deleted] = this.fileDb!.records.splice(idx, 1);
    const auditEntry = auditFactory(deleted);
    this.fileDb!.auditLogs.unshift(auditEntry);
    if (this.fileDb!.auditLogs.length > 500) {
      this.fileDb!.auditLogs = this.fileDb!.auditLogs.slice(0, 500);
    }
    saveFileDatabase(this.fileDb!);
    return {
      deleted,
      auditEntry,
      remainingCount: this.fileDb!.records.length,
    };
  }

  async resetBranchRecords(
    branch?: string,
    options?: { includeTransfers?: boolean; auditEntry?: AuditLogEntry }
  ): Promise<{ deletedCount: number; deletedTransfers: number; remainingCount: number }> {
    await this.init();
    const includeTransfers = Boolean(options?.includeTransfers);

    if (this.isPostgresActive()) {
      const { client, release } = await this.acquireClient();
      try {
        await client.query('BEGIN');
        let deletedCount = 0;
        let deletedTransfers = 0;

        if (branch && branch !== 'All') {
          const res = await client.query('DELETE FROM tk_records WHERE branch = $1', [branch]);
          deletedCount = res.rowCount || 0;
          if (includeTransfers) {
            const trRes = await client.query(
              'DELETE FROM tk_transfers WHERE sender_branch = $1 OR receiver_branch = $1',
              [branch]
            );
            deletedTransfers = trRes.rowCount || 0;
          }
        } else {
          const res = await client.query('DELETE FROM tk_records');
          deletedCount = res.rowCount || 0;
          if (includeTransfers) {
            const trRes = await client.query('DELETE FROM tk_transfers');
            deletedTransfers = trRes.rowCount || 0;
          }
        }

        if (options?.auditEntry) {
          const a = options.auditEntry;
          await client.query(
            `INSERT INTO tk_audit_logs (id, record_id, branch, timestamp, data)
             VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
            [a.id, a.recordId, a.branch, a.timestamp, JSON.stringify(a)]
          );
        }

        await client.query(
          `INSERT INTO tk_app_meta (key, value, updated_at) VALUES ('initial_seed_completed', 'true', $1)
           ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = EXCLUDED.updated_at`,
          [new Date().toISOString()]
        );

        const rem = await client.query('SELECT COUNT(*)::int AS cnt FROM tk_records');
        await client.query('COMMIT');
        return {
          deletedCount,
          deletedTransfers,
          remainingCount: rem.rows[0]?.cnt || 0,
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        release();
      }
    }

    const initialCount = this.fileDb!.records.length;
    const initialTransfers = this.fileDb!.transfers.length;
    if (branch && branch !== 'All') {
      this.fileDb!.records = this.fileDb!.records.filter((r) => r.branch !== branch);
      if (includeTransfers) {
        this.fileDb!.transfers = this.fileDb!.transfers.filter(
          (t) => t.senderBranch !== branch && t.receiverBranch !== branch
        );
      }
    } else {
      this.fileDb!.records = [];
      if (includeTransfers) {
        this.fileDb!.transfers = [];
      }
    }

    if (options?.auditEntry) {
      this.fileDb!.auditLogs.unshift(options.auditEntry);
      if (this.fileDb!.auditLogs.length > 500) {
        this.fileDb!.auditLogs = this.fileDb!.auditLogs.slice(0, 500);
      }
    }

    saveFileDatabase(this.fileDb!);
    return {
      deletedCount: initialCount - this.fileDb!.records.length,
      deletedTransfers: initialTransfers - this.fileDb!.transfers.length,
      remainingCount: this.fileDb!.records.length,
    };
  }

  // ---- TRANSFERS ----
  async countTransfersByDate(date: string): Promise<number> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query('SELECT COUNT(*)::int AS cnt FROM tk_transfers WHERE date = $1', [date]);
      return Number(res.rows[0]?.cnt) || 0;
    }
    return this.fileDb!.transfers.filter((t) => t.date === date).length;
  }

  async getTransfers(filter?: {
    branch?: string;
    status?: string;
    date?: string;
    startDate?: string;
    endDate?: string;
    since?: string;
    search?: string;
    limit?: number;
  }): Promise<BranchTransfer[]> {
    await this.init();
    const trimmedSearch = filter?.search ? filter.search.trim() : '';
    if (this.isPostgresActive()) {
      const clauses: string[] = [];
      const params: any[] = [];
      if (filter?.branch && filter.branch !== 'All') {
        params.push(filter.branch);
        clauses.push(`(sender_branch = $${params.length} OR receiver_branch = $${params.length})`);
      }
      if (filter?.status && filter.status !== 'All') {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter?.date) {
        params.push(filter.date);
        clauses.push(`date = $${params.length}`);
      }
      if (filter?.startDate) {
        params.push(filter.startDate);
        clauses.push(`date >= $${params.length}`);
      }
      if (filter?.endDate) {
        params.push(filter.endDate);
        clauses.push(`date <= $${params.length}`);
      }
      if (filter?.since) {
        params.push(filter.since);
        clauses.push(`updated_at > $${params.length}`);
      }
      if (trimmedSearch) {
        const escaped = trimmedSearch.replace(/[\\%_]/g, '\\$&');
        params.push(`%${escaped}%`);
        const p = `$${params.length}`;
        clauses.push(
          `(transfer_number ILIKE ${p} ESCAPE '\\' OR date ILIKE ${p} ESCAPE '\\' OR COALESCE(data->>'senderName', '') ILIKE ${p} ESCAPE '\\' OR COALESCE(data->>'receiverName', '') ILIKE ${p} ESCAPE '\\' OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(data->'items', '[]'::jsonb)) AS item WHERE COALESCE(item->>'itemName', '') ILIKE ${p} ESCAPE '\\'))`
        );
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      let limitSql = '';
      if (filter?.limit && filter.limit > 0) {
        params.push(Math.min(500, Math.floor(filter.limit)));
        limitSql = ` LIMIT $${params.length}`;
      }
      const res = await this.query(
        `SELECT data FROM tk_transfers ${where} ORDER BY updated_at DESC${limitSql}`,
        params
      );
      return res.rows.map((r) => r.data as BranchTransfer);
    }
    let list = [...this.fileDb!.transfers].sort((a, b) =>
      (b.createdAt || b.date).localeCompare(a.createdAt || a.date)
    );
    if (filter?.branch && filter.branch !== 'All') {
      list = list.filter((t) => t.senderBranch === filter.branch || t.receiverBranch === filter.branch);
    }
    if (filter?.status && filter.status !== 'All') {
      list = list.filter((t) => t.status === filter.status);
    }
    if (filter?.date) {
      list = list.filter((t) => t.date === filter.date);
    }
    if (filter?.startDate) {
      list = list.filter((t) => t.date >= filter.startDate!);
    }
    if (filter?.endDate) {
      list = list.filter((t) => t.date <= filter.endDate!);
    }
    if (filter?.since) {
      const sinceMs = new Date(filter.since).getTime();
      if (!Number.isNaN(sinceMs)) {
        list = list.filter((t) => new Date(t.updatedAt || t.createdAt || 0).getTime() > sinceMs);
      }
    }
    if (trimmedSearch) {
      const q = trimmedSearch.toLowerCase();
      list = list.filter(
        (t) =>
          t.transferNumber.toLowerCase().includes(q) ||
          t.date.includes(q) ||
          t.senderName.toLowerCase().includes(q) ||
          (t.receiverName && t.receiverName.toLowerCase().includes(q)) ||
          t.items.some((i) => i.itemName.toLowerCase().includes(q))
      );
    }
    if (filter?.limit && filter.limit > 0) {
      list = list.slice(0, filter.limit);
    }
    return list;
  }

  async getTransferById(id: string): Promise<BranchTransfer | undefined> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query('SELECT data FROM tk_transfers WHERE id = $1 LIMIT 1', [id]);
      return res.rows[0]?.data as BranchTransfer | undefined;
    }
    return this.fileDb!.transfers.find((t) => t.id === id);
  }

  async upsertTransfer(transfer: BranchTransfer): Promise<BranchTransfer> {
    await this.init();
    if (this.isPostgresActive()) {
      await this.query(
        `INSERT INTO tk_transfers (id, transfer_number, date, sender_branch, receiver_branch, status, updated_at, data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at,
           data = EXCLUDED.data`,
        [
          transfer.id,
          transfer.transferNumber,
          transfer.date,
          transfer.senderBranch,
          transfer.receiverBranch,
          transfer.status,
          transfer.updatedAt,
          JSON.stringify(transfer),
        ]
      );
      return transfer;
    }

    const idx = this.fileDb!.transfers.findIndex((t) => t.id === transfer.id);
    if (idx >= 0) this.fileDb!.transfers[idx] = transfer;
    else this.fileDb!.transfers.unshift(transfer);
    saveFileDatabase(this.fileDb!);
    return transfer;
  }

  async executeTransferCreateAtomic(params: {
    transfer: BranchTransfer;
    cleanItems: TransferItem[];
    operatorName: string;
    getCarryover?: (branch: Branch, date: string) => Promise<any>;
  }): Promise<{ transfer: BranchTransfer; senderRecord: RekapRecord; isDuplicate?: boolean }> {
    await this.init();
    const { transfer, cleanItems, operatorName, getCarryover } = params;

    if (this.isPostgresActive()) {
      const { client, release } = await this.acquireClient();
      try {
        await client.query('BEGIN');

        // Idempotency check 1: Check by transfer ID
        const existingTrRes = await client.query('SELECT data FROM tk_transfers WHERE id = $1 FOR UPDATE', [transfer.id]);
        if (existingTrRes.rows.length > 0) {
          const existingTr = existingTrRes.rows[0].data as BranchTransfer;
          const recRes = await client.query('SELECT data FROM tk_records WHERE branch = $1 AND date = $2', [transfer.senderBranch, transfer.date]);
          await client.query('COMMIT');
          return { transfer: existingTr, senderRecord: recRes.rows[0]?.data, isDuplicate: true };
        }

        // Idempotency check 2: Prevent duplicate creation if identical pending transfer created in last 15s
        const recentSameTrRes = await client.query(
          `SELECT data FROM tk_transfers
           WHERE sender_branch = $1 AND receiver_branch = $2 AND date = $3 AND status = 'Menunggu Diterima'
             AND updated_at >= $4
           LIMIT 1`,
          [transfer.senderBranch, transfer.receiverBranch, transfer.date, new Date(Date.now() - 15_000).toISOString()]
        );
        if (recentSameTrRes.rows.length > 0) {
          const candidate = recentSameTrRes.rows[0].data as BranchTransfer;
          const sameItems =
            candidate.items.length === cleanItems.length &&
            candidate.items.every(
              (ci, idx) => ci.itemName === cleanItems[idx]?.itemName && ci.sentQty === cleanItems[idx]?.sentQty
            );
          if (sameItems) {
            const recRes = await client.query('SELECT data FROM tk_records WHERE branch = $1 AND date = $2', [transfer.senderBranch, transfer.date]);
            await client.query('COMMIT');
            return { transfer: candidate, senderRecord: recRes.rows[0]?.data, isDuplicate: true };
          }
        }

        // Load & lock sender record
        const recRes = await client.query('SELECT data FROM tk_records WHERE branch = $1 AND date = $2 FOR UPDATE', [transfer.senderBranch, transfer.date]);
        const existingRecord = recRes.rows[0]?.data as RekapRecord | undefined;
        const senderRecord = await getOrCreateRecordForBranchDate(transfer.senderBranch, transfer.date, operatorName, getCarryover, existingRecord);

        const { record: updatedRecord, auditEntry } = applyStockMutationToRecord(senderRecord, {
          items: cleanItems,
          direction: 'out',
          useActualQty: false,
          operatorName,
          transferNumber: transfer.transferNumber,
        });

        // 1. Upsert sender record
        await client.query(
          `INSERT INTO tk_records (id, branch, date, updated_at, data)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (branch, date) DO UPDATE SET updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
          [updatedRecord.id, updatedRecord.branch, updatedRecord.date, updatedRecord.updatedAt, JSON.stringify(updatedRecord)]
        );

        // 2. Append audit log
        await client.query(
          `INSERT INTO tk_audit_logs (id, record_id, branch, timestamp, data)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
          [auditEntry.id, auditEntry.recordId, auditEntry.branch, auditEntry.timestamp, JSON.stringify(auditEntry)]
        );

        // 3. Insert transfer
        await client.query(
          `INSERT INTO tk_transfers (id, transfer_number, date, sender_branch, receiver_branch, status, updated_at, data)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
          [
            transfer.id,
            transfer.transferNumber,
            transfer.date,
            transfer.senderBranch,
            transfer.receiverBranch,
            transfer.status,
            transfer.updatedAt,
            JSON.stringify(transfer),
          ]
        );

        await client.query('COMMIT');
        return { transfer, senderRecord: updatedRecord, isDuplicate: false };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        release();
      }
    }

    // In-memory / fileDb atomic handling
    const backupSnapshot = {
      records: structuredClone(this.fileDb!.records),
      transfers: structuredClone(this.fileDb!.transfers),
      auditLogs: structuredClone(this.fileDb!.auditLogs),
    };
    try {
      const existingTr = this.fileDb!.transfers.find((t) => t.id === transfer.id);
      if (existingTr) {
        const senderRec = this.fileDb!.records.find((r) => r.branch === transfer.senderBranch && r.date === transfer.date);
        return { transfer: existingTr, senderRecord: senderRec!, isDuplicate: true };
      }

      const recentSameTr = this.fileDb!.transfers.find(
        (t) =>
          t.senderBranch === transfer.senderBranch &&
          t.receiverBranch === transfer.receiverBranch &&
          t.date === transfer.date &&
          t.status === 'Menunggu Diterima' &&
          new Date(t.updatedAt || t.createdAt).getTime() >= Date.now() - 15_000 &&
          t.items.length === cleanItems.length &&
          t.items.every(
            (ci, idx) => ci.itemName === cleanItems[idx]?.itemName && ci.sentQty === cleanItems[idx]?.sentQty
          )
      );
      if (recentSameTr) {
        const senderRec = this.fileDb!.records.find((r) => r.branch === transfer.senderBranch && r.date === transfer.date);
        return { transfer: recentSameTr, senderRecord: senderRec!, isDuplicate: true };
      }

      const existingRecord = this.fileDb!.records.find((r) => r.branch === transfer.senderBranch && r.date === transfer.date);
      const senderRecord = await getOrCreateRecordForBranchDate(transfer.senderBranch, transfer.date, operatorName, getCarryover, existingRecord);

      const { record: updatedRecord, auditEntry } = applyStockMutationToRecord(senderRecord, {
        items: cleanItems,
        direction: 'out',
        useActualQty: false,
        operatorName,
        transferNumber: transfer.transferNumber,
      });

      const rIdx = this.fileDb!.records.findIndex(
        (r) => r.id === updatedRecord.id || (r.branch === updatedRecord.branch && r.date === updatedRecord.date)
      );
      if (rIdx >= 0) this.fileDb!.records[rIdx] = updatedRecord;
      else this.fileDb!.records.push(updatedRecord);

      this.fileDb!.auditLogs.unshift(auditEntry);
      if (this.fileDb!.auditLogs.length > 500) this.fileDb!.auditLogs = this.fileDb!.auditLogs.slice(0, 500);

      this.fileDb!.transfers.unshift(transfer);
      saveFileDatabase(this.fileDb!);
      return { transfer, senderRecord: updatedRecord, isDuplicate: false };
    } catch (err) {
      this.fileDb!.records = backupSnapshot.records;
      this.fileDb!.transfers = backupSnapshot.transfers;
      this.fileDb!.auditLogs = backupSnapshot.auditLogs;
      throw err;
    }
  }

  async executeTransferConfirmAtomic(params: {
    transferId: string;
    receiverName: string;
    confirmedBy: string;
    confirmationNote?: string;
    submittedItems?: any[];
    getCarryover?: (branch: Branch, date: string) => Promise<any>;
  }): Promise<{ transfer: BranchTransfer; receiverRecord: RekapRecord; isAlreadyConfirmed?: boolean }> {
    await this.init();
    const { transferId, receiverName, confirmedBy, confirmationNote = '', submittedItems, getCarryover } = params;
    const now = new Date().toISOString();
    const confirmDate = getTodayDateStr();

    if (this.isPostgresActive()) {
      const { client, release } = await this.acquireClient();
      try {
        await client.query('BEGIN');
        const trRes = await client.query('SELECT data FROM tk_transfers WHERE id = $1 FOR UPDATE', [transferId]);
        if (trRes.rows.length === 0) {
          const err = new Error('Catatan pengiriman tidak ditemukan');
          (err as any).statusCode = 404;
          throw err;
        }
        const transfer = trRes.rows[0].data as BranchTransfer;
        if (transfer.status === 'Diterima' || transfer.status === 'Ada Selisih' || transfer.stockAppliedToReceiver) {
          const stockTargetDate = confirmDate >= transfer.date ? confirmDate : transfer.date;
          const recRes = await client.query('SELECT data FROM tk_records WHERE branch = $1 AND date = $2', [transfer.receiverBranch, stockTargetDate]);
          await client.query('COMMIT');
          return { transfer, receiverRecord: recRes.rows[0]?.data, isAlreadyConfirmed: true };
        }
        if (transfer.status !== 'Menunggu Diterima') {
          const err = new Error(`Pengiriman sudah diproses sebelumnya (Status: ${transfer.status}).`);
          (err as any).statusCode = 409;
          throw err;
        }

        let hasDiscrepancy = false;
        const confirmedItems: TransferItem[] = transfer.items.map((orig) => {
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
        const recRes = await client.query('SELECT data FROM tk_records WHERE branch = $1 AND date = $2 FOR UPDATE', [transfer.receiverBranch, stockTargetDate]);
        const existingRecord = recRes.rows[0]?.data as RekapRecord | undefined;
        const receiverRecord = await getOrCreateRecordForBranchDate(transfer.receiverBranch, stockTargetDate, `${receiverName} (${confirmedBy})`, getCarryover, existingRecord);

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

        await client.query(
          `INSERT INTO tk_records (id, branch, date, updated_at, data)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (branch, date) DO UPDATE SET updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
          [updatedRecord.id, updatedRecord.branch, updatedRecord.date, updatedRecord.updatedAt, JSON.stringify(updatedRecord)]
        );
        await client.query(
          `INSERT INTO tk_audit_logs (id, record_id, branch, timestamp, data)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
          [recordAudit.id, recordAudit.recordId, recordAudit.branch, recordAudit.timestamp, JSON.stringify(recordAudit)]
        );
        await client.query(
          `INSERT INTO tk_audit_logs (id, record_id, branch, timestamp, data)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
          [confirmAudit.id, confirmAudit.recordId, confirmAudit.branch, confirmAudit.timestamp, JSON.stringify(confirmAudit)]
        );
        await client.query(
          `INSERT INTO tk_transfers (id, transfer_number, date, sender_branch, receiver_branch, status, updated_at, data)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
          [
            updatedTransfer.id,
            updatedTransfer.transferNumber,
            updatedTransfer.date,
            updatedTransfer.senderBranch,
            updatedTransfer.receiverBranch,
            updatedTransfer.status,
            updatedTransfer.updatedAt,
            JSON.stringify(updatedTransfer),
          ]
        );

        await client.query('COMMIT');
        return { transfer: updatedTransfer, receiverRecord: updatedRecord, isAlreadyConfirmed: false };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        release();
      }
    }

    // In-memory / fileDb atomic handling
    const backupSnapshot = {
      records: structuredClone(this.fileDb!.records),
      transfers: structuredClone(this.fileDb!.transfers),
      auditLogs: structuredClone(this.fileDb!.auditLogs),
    };
    try {
      const transfer = this.fileDb!.transfers.find((t) => t.id === transferId);
      if (!transfer) {
        const err = new Error('Catatan pengiriman tidak ditemukan');
        (err as any).statusCode = 404;
        throw err;
      }
      if (transfer.status === 'Diterima' || transfer.status === 'Ada Selisih' || transfer.stockAppliedToReceiver) {
        const stockTargetDate = confirmDate >= transfer.date ? confirmDate : transfer.date;
        const receiverRec = this.fileDb!.records.find((r) => r.branch === transfer.receiverBranch && r.date === stockTargetDate);
        return { transfer, receiverRecord: receiverRec!, isAlreadyConfirmed: true };
      }
      if (transfer.status !== 'Menunggu Diterima') {
        const err = new Error(`Pengiriman sudah diproses sebelumnya (Status: ${transfer.status}).`);
        (err as any).statusCode = 409;
        throw err;
      }

      let hasDiscrepancy = false;
      const confirmedItems: TransferItem[] = transfer.items.map((orig) => {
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
      const existingRecord = this.fileDb!.records.find((r) => r.branch === transfer.receiverBranch && r.date === stockTargetDate);
      const receiverRecord = await getOrCreateRecordForBranchDate(transfer.receiverBranch, stockTargetDate, `${receiverName} (${confirmedBy})`, getCarryover, existingRecord);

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

      const rIdx = this.fileDb!.records.findIndex(
        (r) => r.id === updatedRecord.id || (r.branch === updatedRecord.branch && r.date === updatedRecord.date)
      );
      if (rIdx >= 0) this.fileDb!.records[rIdx] = updatedRecord;
      else this.fileDb!.records.push(updatedRecord);

      this.fileDb!.auditLogs.unshift(recordAudit, confirmAudit);
      if (this.fileDb!.auditLogs.length > 500) this.fileDb!.auditLogs = this.fileDb!.auditLogs.slice(0, 500);

      const tIdx = this.fileDb!.transfers.findIndex((t) => t.id === updatedTransfer.id);
      if (tIdx >= 0) this.fileDb!.transfers[tIdx] = updatedTransfer;
      else this.fileDb!.transfers.unshift(updatedTransfer);

      saveFileDatabase(this.fileDb!);
      return { transfer: updatedTransfer, receiverRecord: updatedRecord, isAlreadyConfirmed: false };
    } catch (err) {
      this.fileDb!.records = backupSnapshot.records;
      this.fileDb!.transfers = backupSnapshot.transfers;
      this.fileDb!.auditLogs = backupSnapshot.auditLogs;
      throw err;
    }
  }

  async executeTransferCancelAtomic(params: {
    transferId: string;
    reason: string;
    cancelledBy: string;
    isAdmin: boolean;
    userBranch: string;
  }): Promise<{ transfer: BranchTransfer; senderRecord?: RekapRecord; receiverRecord?: RekapRecord; isAlreadyCancelled?: boolean }> {
    await this.init();
    const { transferId, reason, cancelledBy, isAdmin, userBranch } = params;
    const now = new Date().toISOString();

    if (this.isPostgresActive()) {
      const { client, release } = await this.acquireClient();
      try {
        await client.query('BEGIN');
        const trRes = await client.query('SELECT data FROM tk_transfers WHERE id = $1 FOR UPDATE', [transferId]);
        if (trRes.rows.length === 0) {
          const err = new Error('Catatan pengiriman tidak ditemukan');
          (err as any).statusCode = 404;
          throw err;
        }
        const transfer = trRes.rows[0].data as BranchTransfer;
        if (transfer.status === 'Dibatalkan') {
          await client.query('COMMIT');
          return { transfer, isAlreadyCancelled: true };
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

        let updatedSenderRecord: RekapRecord | undefined;
        let updatedReceiverRecord: RekapRecord | undefined;

        // 1. Reverse sender outgoing stock
        if (transfer.stockAppliedToSender) {
          const sRes = await client.query('SELECT data FROM tk_records WHERE branch = $1 AND date = $2 FOR UPDATE', [transfer.senderBranch, transfer.date]);
          if (sRes.rows.length > 0) {
            const senderRec = sRes.rows[0].data as RekapRecord;
            const { record, auditEntry } = applyStockMutationToRecord(senderRec, {
              items: transfer.items,
              direction: 'out',
              useActualQty: false,
              reverse: true,
              operatorName: cancelledBy,
              transferNumber: transfer.transferNumber,
            });
            updatedSenderRecord = record;
            await client.query(
              `INSERT INTO tk_records (id, branch, date, updated_at, data)
               VALUES ($1,$2,$3,$4,$5)
               ON CONFLICT (branch, date) DO UPDATE SET updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
              [record.id, record.branch, record.date, record.updatedAt, JSON.stringify(record)]
            );
            await client.query(
              `INSERT INTO tk_audit_logs (id, record_id, branch, timestamp, data)
               VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
              [auditEntry.id, auditEntry.recordId, auditEntry.branch, auditEntry.timestamp, JSON.stringify(auditEntry)]
            );
          }
        }

        // 2. Reverse receiver incoming stock
        if (transfer.stockAppliedToReceiver) {
          const confirmDate =
            transfer.confirmedAt && !Number.isNaN(new Date(transfer.confirmedAt).getTime())
              ? formatDateJakarta(new Date(transfer.confirmedAt))
              : transfer.date;
          const targetReceiverDate = confirmDate >= transfer.date ? confirmDate : transfer.date;
          const rRes = await client.query('SELECT data FROM tk_records WHERE branch = $1 AND date = $2 FOR UPDATE', [transfer.receiverBranch, targetReceiverDate]);
          if (rRes.rows.length > 0) {
            const receiverRec = rRes.rows[0].data as RekapRecord;
            const { record, auditEntry } = applyStockMutationToRecord(receiverRec, {
              items: transfer.items,
              direction: 'in',
              useActualQty: true,
              reverse: true,
              operatorName: cancelledBy,
              transferNumber: transfer.transferNumber,
            });
            updatedReceiverRecord = record;
            await client.query(
              `INSERT INTO tk_records (id, branch, date, updated_at, data)
               VALUES ($1,$2,$3,$4,$5)
               ON CONFLICT (branch, date) DO UPDATE SET updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
              [record.id, record.branch, record.date, record.updatedAt, JSON.stringify(record)]
            );
            await client.query(
              `INSERT INTO tk_audit_logs (id, record_id, branch, timestamp, data)
               VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
              [auditEntry.id, auditEntry.recordId, auditEntry.branch, auditEntry.timestamp, JSON.stringify(auditEntry)]
            );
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

        const updatedTransfer: BranchTransfer = {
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

        await client.query(
          `INSERT INTO tk_transfers (id, transfer_number, date, sender_branch, receiver_branch, status, updated_at, data)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
          [
            updatedTransfer.id,
            updatedTransfer.transferNumber,
            updatedTransfer.date,
            updatedTransfer.senderBranch,
            updatedTransfer.receiverBranch,
            updatedTransfer.status,
            updatedTransfer.updatedAt,
            JSON.stringify(updatedTransfer),
          ]
        );
        await client.query(
          `INSERT INTO tk_audit_logs (id, record_id, branch, timestamp, data)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
          [cancelAudit.id, cancelAudit.recordId, cancelAudit.branch, cancelAudit.timestamp, JSON.stringify(cancelAudit)]
        );

        await client.query('COMMIT');
        return { transfer: updatedTransfer, senderRecord: updatedSenderRecord, receiverRecord: updatedReceiverRecord, isAlreadyCancelled: false };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        release();
      }
    }

    // In-memory / fileDb atomic handling
    const backupSnapshot = {
      records: structuredClone(this.fileDb!.records),
      transfers: structuredClone(this.fileDb!.transfers),
      auditLogs: structuredClone(this.fileDb!.auditLogs),
    };
    try {
      const transfer = this.fileDb!.transfers.find((t) => t.id === transferId);
      if (!transfer) {
        const err = new Error('Catatan pengiriman tidak ditemukan');
        (err as any).statusCode = 404;
        throw err;
      }
      if (transfer.status === 'Dibatalkan') {
        return { transfer, isAlreadyCancelled: true };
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

      let updatedSenderRecord: RekapRecord | undefined;
      let updatedReceiverRecord: RekapRecord | undefined;

      if (transfer.stockAppliedToSender) {
        const senderRec = this.fileDb!.records.find((r) => r.branch === transfer.senderBranch && r.date === transfer.date);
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
          const sIdx = this.fileDb!.records.findIndex((r) => r.id === record.id);
          if (sIdx >= 0) this.fileDb!.records[sIdx] = record;
          this.fileDb!.auditLogs.unshift(auditEntry);
        }
      }

      if (transfer.stockAppliedToReceiver) {
        const confirmDate =
          transfer.confirmedAt && !Number.isNaN(new Date(transfer.confirmedAt).getTime())
            ? formatDateJakarta(new Date(transfer.confirmedAt))
            : transfer.date;
        const targetReceiverDate = confirmDate >= transfer.date ? confirmDate : transfer.date;
        const receiverRec = this.fileDb!.records.find((r) => r.branch === transfer.receiverBranch && r.date === targetReceiverDate);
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
          const rIdx = this.fileDb!.records.findIndex((r) => r.id === record.id);
          if (rIdx >= 0) this.fileDb!.records[rIdx] = record;
          this.fileDb!.auditLogs.unshift(auditEntry);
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

      const updatedTransfer: BranchTransfer = {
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

      const tIdx = this.fileDb!.transfers.findIndex((t) => t.id === updatedTransfer.id);
      if (tIdx >= 0) this.fileDb!.transfers[tIdx] = updatedTransfer;
      this.fileDb!.auditLogs.unshift(cancelAudit);
      if (this.fileDb!.auditLogs.length > 500) this.fileDb!.auditLogs = this.fileDb!.auditLogs.slice(0, 500);

      saveFileDatabase(this.fileDb!);
      return { transfer: updatedTransfer, senderRecord: updatedSenderRecord, receiverRecord: updatedReceiverRecord, isAlreadyCancelled: false };
    } catch (err) {
      this.fileDb!.records = backupSnapshot.records;
      this.fileDb!.transfers = backupSnapshot.transfers;
      this.fileDb!.auditLogs = backupSnapshot.auditLogs;
      throw err;
    }
  }

  // ---- AUDIT LOGS ----
  async getAuditLogs(filter?: {
    branch?: string;
    recordId?: string;
    since?: string;
    includeGlobal?: boolean;
    limit?: number;
  }): Promise<AuditLogEntry[]> {
    await this.init();
    const limit = Math.min(200, Math.max(1, filter?.limit || 200));
    if (this.isPostgresActive()) {
      const clauses: string[] = [];
      const params: any[] = [];
      if (filter?.branch && filter.branch !== 'All') {
        params.push(filter.branch);
        clauses.push(
          filter.includeGlobal
            ? `(branch = $${params.length} OR branch = 'All')`
            : `branch = $${params.length}`
        );
      }
      if (filter?.recordId) {
        params.push(filter.recordId);
        clauses.push(`record_id = $${params.length}`);
      }
      if (filter?.since) {
        params.push(filter.since);
        clauses.push(`timestamp > $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      params.push(limit);
      const res = await this.query(
        `SELECT data FROM tk_audit_logs ${where} ORDER BY timestamp DESC LIMIT $${params.length}`,
        params
      );
      return res.rows.map((r) => r.data as AuditLogEntry);
    }

    let logs = [...this.fileDb!.auditLogs];
    if (filter?.branch && filter.branch !== 'All') {
      logs = logs.filter((l) =>
        filter.includeGlobal ? l.branch === filter.branch || l.branch === 'All' : l.branch === filter.branch
      );
    }
    if (filter?.recordId) {
      logs = logs.filter((l) => l.recordId === filter.recordId);
    }
    if (filter?.since) {
      const sinceMs = new Date(filter.since).getTime();
      if (!Number.isNaN(sinceMs)) {
        logs = logs.filter((l) => new Date(l.timestamp || 0).getTime() > sinceMs);
      }
    }
    return logs.slice(0, limit);
  }

  async appendAuditLog(entry: AuditLogEntry): Promise<void> {
    await this.init();
    if (this.isPostgresActive()) {
      await this.query(
        `INSERT INTO tk_audit_logs (id, record_id, branch, timestamp, data)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
        [entry.id, entry.recordId, entry.branch, entry.timestamp, JSON.stringify(entry)]
      );
      return;
    }

    this.fileDb!.auditLogs.unshift(entry);
    if (this.fileDb!.auditLogs.length > 500) {
      this.fileDb!.auditLogs = this.fileDb!.auditLogs.slice(0, 500);
    }
    saveFileDatabase(this.fileDb!);
  }

  async appendAuditLogsBatch(entries: AuditLogEntry[]): Promise<void> {
    await this.init();
    if (!entries || entries.length === 0) return;

    if (this.isPostgresActive()) {
      const { client, release } = await this.acquireClient();
      try {
        await client.query('BEGIN');
        for (let i = 0; i < entries.length; i += 100) {
          const chunk = entries.slice(i, i + 100);
          await client.query(
            `INSERT INTO tk_audit_logs (id, record_id, branch, timestamp, data)
             SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::jsonb[])
             ON CONFLICT (id) DO NOTHING`,
            [
              chunk.map((e) => e.id),
              chunk.map((e) => e.recordId),
              chunk.map((e) => e.branch),
              chunk.map((e) => e.timestamp),
              chunk.map((e) => JSON.stringify(e)),
            ]
          );
        }
        await client.query('COMMIT');
        return;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        release();
      }
    }

    for (const entry of entries) {
      this.fileDb!.auditLogs.unshift(entry);
    }
    if (this.fileDb!.auditLogs.length > 500) {
      this.fileDb!.auditLogs = this.fileDb!.auditLogs.slice(0, 500);
    }
    saveFileDatabase(this.fileDb!);
  }

  // ---- BACKUP & RESTORE ----
  async exportSnapshot(): Promise<StoredBackup['snapshot']> {
    const [rawUsers, records, transfers, auditLogs] = await Promise.all([
      this.getUsers(),
      this.getRecords(),
      this.getTransfers(),
      this.getAuditLogs(),
    ]);
    const safeUsers = rawUsers.map((u) => {
      const { passwordHash, ...safe } = u as any;
      return safe as DbUser;
    });
    return { users: safeUsers, records, transfers, auditLogs };
  }

  async getBackupById(id: string): Promise<StoredBackup | undefined> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query(
        'SELECT id, created_at, created_by, note, records_count, transfers_count, users_count, snapshot FROM tk_backups WHERE id = $1 LIMIT 1',
        [id]
      );
      if (res.rows.length === 0) return undefined;
      const r = res.rows[0];
      return {
        id: r.id,
        createdAt: r.created_at,
        createdBy: r.created_by,
        note: r.note,
        recordsCount: r.records_count,
        transfersCount: r.transfers_count,
        usersCount: r.users_count,
        snapshot: r.snapshot,
      };
    }
    return (this.fileDb!.backups || []).find((b) => b.id === id);
  }

  async createBackup(createdBy: string, note: string): Promise<BackupSnapshotMeta> {
    await this.init();
    const snapshot = await this.exportSnapshot();
    const id = `bak_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const createdAt = new Date().toISOString();
    const backup: StoredBackup = {
      id,
      createdAt,
      createdBy,
      note,
      recordsCount: snapshot.records.length,
      transfersCount: snapshot.transfers.length,
      usersCount: snapshot.users.length,
      snapshot,
    };

    if (this.isPostgresActive()) {
      // 1. Insert new backup first
      await this.query(
        `INSERT INTO tk_backups (id, created_at, created_by, note, records_count, transfers_count, users_count, snapshot)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          backup.id,
          backup.createdAt,
          backup.createdBy,
          backup.note,
          backup.recordsCount,
          backup.transfersCount,
          backup.usersCount,
          JSON.stringify(backup.snapshot),
        ]
      );
      // 2. Prune old backups, preserving the 25 newest
      await this.query(
        `DELETE FROM tk_backups
         WHERE id NOT IN (
           SELECT id FROM tk_backups ORDER BY created_at DESC LIMIT 25
         )`
      );
    } else {
      this.fileDb!.backups.unshift(backup);
      if (this.fileDb!.backups.length > 25) {
        this.fileDb!.backups = this.fileDb!.backups.slice(0, 25);
      }
      saveFileDatabase(this.fileDb!);
    }

    return {
      id: backup.id,
      createdAt: backup.createdAt,
      createdBy: backup.createdBy,
      note: backup.note,
      recordsCount: backup.recordsCount,
      transfersCount: backup.transfersCount,
      usersCount: backup.usersCount,
    };
  }

  async listBackups(): Promise<BackupSnapshotMeta[]> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query(
        'SELECT id, created_at, created_by, note, records_count, transfers_count, users_count FROM tk_backups ORDER BY created_at DESC LIMIT 25'
      );
      return res.rows.map((r) => ({
        id: r.id,
        createdAt: r.created_at,
        createdBy: r.created_by,
        note: r.note,
        recordsCount: r.records_count,
        transfersCount: r.transfers_count,
        usersCount: r.users_count,
      }));
    }
    return (this.fileDb!.backups || []).map((b) => ({
      id: b.id,
      createdAt: b.createdAt,
      createdBy: b.createdBy,
      note: b.note,
      recordsCount: b.recordsCount,
      transfersCount: b.transfersCount,
      usersCount: b.usersCount,
    }));
  }

  async restoreBackup(
    id: string,
    restoredBy?: string,
    preloadedSnapshot?: StoredBackup['snapshot']
  ): Promise<{ restoredRecords: number; restoredTransfers: number } | null> {
    await this.init();
    let snap: StoredBackup['snapshot'] | null = null;
    const now = new Date().toISOString();
    const auditDate = getTodayDateStr();

    if (this.isPostgresActive()) {
      const res = await this.query('SELECT snapshot FROM tk_backups WHERE id = $1 LIMIT 1', [id]);
      snap = (res.rows[0]?.snapshot as StoredBackup['snapshot']) || preloadedSnapshot || null;
      if (!snap) return null;

      const records = snap.records || [];
      const transfers = snap.transfers || [];
      const { client, release } = await this.acquireClient();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM tk_records');
        for (let i = 0; i < records.length; i += 100) {
          const chunk = records.slice(i, i + 100);
          await client.query(
            `INSERT INTO tk_records (id, branch, date, updated_at, data)
             SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::jsonb[])
             ON CONFLICT (branch, date) DO UPDATE SET id = EXCLUDED.id, updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
            [
              chunk.map((r) => r.id),
              chunk.map((r) => r.branch),
              chunk.map((r) => r.date),
              chunk.map((r) => r.updatedAt || r.createdAt || now),
              chunk.map((r) => JSON.stringify(r)),
            ]
          );
        }

        await client.query('DELETE FROM tk_transfers');
        for (let i = 0; i < transfers.length; i += 100) {
          const chunk = transfers.slice(i, i + 100);
          await client.query(
            `INSERT INTO tk_transfers (id, transfer_number, date, sender_branch, receiver_branch, status, updated_at, data)
             SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::jsonb[])
             ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
            [
              chunk.map((t) => t.id),
              chunk.map((t) => t.transferNumber),
              chunk.map((t) => t.date),
              chunk.map((t) => t.senderBranch),
              chunk.map((t) => t.receiverBranch),
              chunk.map((t) => t.status),
              chunk.map((t) => t.updatedAt || t.createdAt || now),
              chunk.map((t) => JSON.stringify(t)),
            ]
          );
        }

        const restoreAudit: AuditLogEntry = {
          id: `audit_restore_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          recordId: id,
          entityType: 'backup',
          branch: 'All',
          date: auditDate,
          editedBy: restoredBy || 'Owner Teh Kota',
          timestamp: now,
          note: `Restore database dari snapshot ${id}`,
          changes: [
            {
              field: 'restore',
              label: 'Restore Database',
              before: 'Data sebelumnya',
              after: `${records.length} rekapan, ${transfers.length} pengiriman dipulihkan`,
            },
          ],
        };
        await client.query(
          `INSERT INTO tk_audit_logs (id, record_id, branch, timestamp, data)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
          [
            restoreAudit.id,
            restoreAudit.recordId,
            restoreAudit.branch,
            restoreAudit.timestamp,
            JSON.stringify(restoreAudit),
          ]
        );

        await client.query(
          `INSERT INTO tk_app_meta (key, value, updated_at) VALUES ('initial_seed_completed', 'true', $1)
           ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = EXCLUDED.updated_at`,
          [now]
        );

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        release();
      }

      return {
        restoredRecords: records.length,
        restoredTransfers: transfers.length,
      };
    }

    const found = (this.fileDb!.backups || []).find((b) => b.id === id);
    snap = found?.snapshot || preloadedSnapshot || null;
    if (!snap) return null;
    const backupSnapshot = {
      records: structuredClone(this.fileDb!.records),
      transfers: structuredClone(this.fileDb!.transfers),
      auditLogs: structuredClone(this.fileDb!.auditLogs),
    };
    try {
      this.fileDb!.records = JSON.parse(JSON.stringify(snap.records || []));
      this.fileDb!.transfers = JSON.parse(JSON.stringify(snap.transfers || []));
      const restoreAudit: AuditLogEntry = {
        id: `audit_restore_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        recordId: id,
        entityType: 'backup',
        branch: 'All',
        date: auditDate,
        editedBy: restoredBy || 'Owner Teh Kota',
        timestamp: now,
        note: `Restore database dari snapshot ${id}`,
        changes: [
          {
            field: 'restore',
            label: 'Restore Database',
            before: 'Data sebelumnya',
            after: `${this.fileDb!.records.length} rekapan, ${this.fileDb!.transfers.length} pengiriman dipulihkan`,
          },
        ],
      };
      this.fileDb!.auditLogs.unshift(restoreAudit);
      if (this.fileDb!.auditLogs.length > 500) {
        this.fileDb!.auditLogs = this.fileDb!.auditLogs.slice(0, 500);
      }
      saveFileDatabase(this.fileDb!);
      return {
        restoredRecords: this.fileDb!.records.length,
        restoredTransfers: this.fileDb!.transfers.length,
      };
    } catch (err) {
      this.fileDb!.records = backupSnapshot.records;
      this.fileDb!.transfers = backupSnapshot.transfers;
      this.fileDb!.auditLogs = backupSnapshot.auditLogs;
      throw err;
    }
  }

  // ---- APP META & DISTRIBUTED LOCK ----
  async getMeta(key: string): Promise<string | null> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query('SELECT value FROM tk_app_meta WHERE key = $1 LIMIT 1', [key]);
      return res.rows[0]?.value ?? null;
    }
    return this.fileDb!.meta?.[key]?.value ?? null;
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.init();
    const now = new Date().toISOString();
    if (this.isPostgresActive()) {
      await this.query(
        `INSERT INTO tk_app_meta (key, value, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [key, value, now]
      );
      return;
    }
    if (!this.fileDb!.meta) this.fileDb!.meta = {};
    this.fileDb!.meta[key] = { value, updatedAt: now };
    saveFileDatabase(this.fileDb!);
  }

  async acquireMetaLock(key: string, lockValue: string, ttlMs: number): Promise<boolean> {
    await this.init();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + Math.max(5000, ttlMs);
    const payload = JSON.stringify({ lockValue, expiresAtMs });

    if (this.isPostgresActive()) {
      const res = await this.query(
        `INSERT INTO tk_app_meta (key, value, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
           WHERE COALESCE((tk_app_meta.value::jsonb ->> 'expiresAtMs')::bigint, 0) < $4
              OR (tk_app_meta.value::jsonb ->> 'lockValue') = $5
         RETURNING key`,
        [key, payload, nowIso, nowMs, lockValue]
      );
      return (res.rowCount || 0) > 0;
    }

    if (!this.fileDb!.meta) this.fileDb!.meta = {};
    const existing = this.fileDb!.meta[key];
    if (existing) {
      try {
        const parsed = JSON.parse(existing.value);
        if (parsed.expiresAtMs >= nowMs && parsed.lockValue !== lockValue) {
          return false;
        }
      } catch {
        // overwrite corrupted lock value
      }
    }
    this.fileDb!.meta[key] = { value: payload, updatedAt: nowIso };
    saveFileDatabase(this.fileDb!);
    return true;
  }

  async releaseMetaLock(key: string, lockValue: string): Promise<void> {
    await this.init();
    if (this.isPostgresActive()) {
      await this.query(
        `DELETE FROM tk_app_meta
         WHERE key = $1 AND (value::jsonb ->> 'lockValue') = $2`,
        [key, lockValue]
      );
      return;
    }
    if (this.fileDb!.meta && this.fileDb!.meta[key]) {
      try {
        const parsed = JSON.parse(this.fileDb!.meta[key].value);
        if (parsed.lockValue === lockValue) {
          delete this.fileDb!.meta[key];
          saveFileDatabase(this.fileDb!);
        }
      } catch {
        delete this.fileDb!.meta[key];
        saveFileDatabase(this.fileDb!);
      }
    }
  }

  // ---- CLOSING LOGS ----
  async getClosingLogs(filter?: { branch?: string; limit?: number }): Promise<ClosingLogEntry[]> {
    await this.init();
    const limit = Math.min(200, Math.max(1, filter?.limit || 50));
    if (this.isPostgresActive()) {
      const clauses: string[] = [];
      const params: any[] = [];
      if (filter?.branch && filter.branch !== 'All') {
        params.push(filter.branch);
        clauses.push(`branch = $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      params.push(limit);
      const res = await this.query(
        `SELECT data FROM tk_closing_logs ${where} ORDER BY date DESC, last_attempt_at DESC LIMIT $${params.length}`,
        params
      );
      return res.rows.map((r) => r.data as ClosingLogEntry);
    }

    let list = [...(this.fileDb!.closingLogs || [])];
    if (filter?.branch && filter.branch !== 'All') {
      list = list.filter((l) => l.branch === filter.branch);
    }
    list.sort((a, b) => b.date.localeCompare(a.date) || b.lastAttemptAt.localeCompare(a.lastAttemptAt));
    return list.slice(0, limit);
  }

  async getClosingLogByBranchDate(branch: Branch, date: string): Promise<ClosingLogEntry | undefined> {
    await this.init();
    if (this.isPostgresActive()) {
      const res = await this.query(
        `SELECT data FROM tk_closing_logs WHERE branch = $1 AND date = $2 LIMIT 1`,
        [branch, date]
      );
      return res.rows[0]?.data as ClosingLogEntry | undefined;
    }
    return (this.fileDb!.closingLogs || []).find((l) => l.branch === branch && l.date === date);
  }

  async upsertClosingLog(entry: ClosingLogEntry): Promise<ClosingLogEntry> {
    await this.init();
    if (this.isPostgresActive()) {
      await this.query(
        `INSERT INTO tk_closing_logs
           (id, branch, date, status, trigger_source, reason, attempt_count, last_attempt_at, resolved_at, resolved_by, data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (branch, date) DO UPDATE SET
           status = EXCLUDED.status,
           trigger_source = EXCLUDED.trigger_source,
           reason = EXCLUDED.reason,
           attempt_count = EXCLUDED.attempt_count,
           last_attempt_at = EXCLUDED.last_attempt_at,
           resolved_at = EXCLUDED.resolved_at,
           resolved_by = EXCLUDED.resolved_by,
           data = EXCLUDED.data`,
        [
          entry.id,
          entry.branch,
          entry.date,
          entry.status,
          entry.triggerSource,
          entry.reason,
          entry.attemptCount,
          entry.lastAttemptAt,
          entry.resolvedAt || null,
          entry.resolvedBy || null,
          JSON.stringify(entry),
        ]
      );
      return entry;
    }

    if (!this.fileDb!.closingLogs) this.fileDb!.closingLogs = [];
    const idx = this.fileDb!.closingLogs.findIndex(
      (l) => l.branch === entry.branch && l.date === entry.date
    );
    if (idx >= 0) this.fileDb!.closingLogs[idx] = entry;
    else this.fileDb!.closingLogs.unshift(entry);
    if (this.fileDb!.closingLogs.length > 200) {
      this.fileDb!.closingLogs = this.fileDb!.closingLogs.slice(0, 200);
    }
    saveFileDatabase(this.fileDb!);
    return entry;
  }
}

export const db = new UnifiedDatabase();
