export type Branch = 'Sompok' | 'Suyudono';

export type UserRole = 'kasir' | 'admin';

export interface User {
  id: string;
  username: string;
  name: string;
  email: string;
  role: UserRole;
  branch: Branch | 'All';
  active?: boolean;
  updatedAt?: string;
}

export type ItemCategory =
  | 'Perlengkapan / Bahan Pokok'
  | 'Yoghurt Series'
  | 'Choco Series' // Legacy category kept for historical records
  | 'Tea Series'
  | 'Coffee Series';

export interface CupDetail {
  slop: number;
  pcs: number;
  rusakPcs: number;
  calculatedSo: number; // (slop * 50) + pcs
}

export interface ProductSoDetail {
  eceran: number;
  pcs: number;
  calculatedSo: number; // eceran + pcs
}

export interface GulaDetail {
  gulaAmbil: number;   // Gula ambil baru hari ini (KG)
  gulaKemarin: number; // Sisa gula dari hari kemarin pada cabang yang sama (KG)
  sisaGula: number;    // Sisa gula fisik belum cair (KG)
  gulaCair: number;    // Gula cair (KG)
  habisGula: number;   // Rumus: (ambil + gulaKemarin) - sisaGula - gulaCair
}

export interface StockItemRow {
  name: string;
  category: ItemCategory;
  unit: string;
  sa: number; // Stok Awal (from previous day ST)
  inQty: number; // Barang Masuk (IN)
  outQty: number; // Barang Keluar (OUT)
  st: number; // Stok Akhir: SA + IN - OUT
  so: number | null; // Stok Opname fisik aktual (null jika belum diisi)
  notes?: string;
  cupDetail?: CupDetail; // only for CUP item
  soDetail?: ProductSoDetail; // rincian eceran + pcs untuk LEMON, LECI, PASSION, MELON, APEL, MANGGA, GRAPE
}

export interface ExpenseItem {
  id: string;
  name: string;
  amount: number;
}

export interface AuditChangeDetail {
  field: string;
  label: string;
  before: any;
  after: any;
}

export interface AuditLogEntry {
  id: string;
  recordId: string;
  entityType?: 'rekap' | 'transfer' | 'user' | 'backup';
  branch: Branch | 'All';
  date: string;
  editedBy: string;
  timestamp: string;
  note?: string;
  changes: AuditChangeDetail[];
}

export type RekapStatus = 'draft' | 'saved' | 'final';

export interface RekapRecord {
  id: string;
  branch: Branch;
  date: string; // YYYY-MM-DD (Asia/Jakarta)
  timeStr?: string; // HH:mm:ss WIB
  createdAt: string;
  updatedAt: string;
  createdBy: string; // user id or name
  lastEditedBy?: string; // User who last modified the record
  lastEditedAt?: string; // Timestamp of last modification
  lastEditedByUserId?: string; // Authenticated user ID of last editor
  lastClientId?: string; // Tab/instance ID of last mutation
  lastDeviceId?: string; // Persistent browser/device ID of last mutation
  lastMutationId?: string; // Idempotency key for last mutation
  revisionCount?: number; // Number of revisions/edits
  status: RekapStatus;
  closedBySystem?: boolean;
  closedBy?: string;
  autoClosedAt?: string;
  closingNote?: string;
  stocks: StockItemRow[];
  expenses: ExpenseItem[];
  totalOmset: number; // Omset Kotor
  totalPengeluaran: number; // Auto sum of expenses
  qris: number; // Non-tunai
  omsetAkhir: number; // Omset Bersih = totalOmset - totalPengeluaran - qris
  gulaDetail?: GulaDetail; // Rekap kebutuhan gula & perhitungan otomatis
  catatanGrab?: string; // Catatan GrabFood, ShopeeFood, atau pesanan online lainnya
  catatanBarang?: string; // Catatan informasi barang, kebutuhan outlet, dll
  notes?: string; // Catatan tambahan umum / riwayat catatan lama
  auditLogs?: AuditLogEntry[]; // History of changes made from any device
}

export type ClosingLogStatus = 'success' | 'failed' | 'pending_review' | 'skipped_empty';

export interface ClosingLogEntry {
  id: string;
  branch: Branch;
  date: string;
  status: ClosingLogStatus;
  triggerSource: 'cron' | 'catchup' | 'manual' | 'server_timer';
  reason: string;
  attemptCount: number;
  lastAttemptAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  recordId?: string;
}

export interface PendingDraftAlert {
  id: string;
  branch: Branch;
  date: string;
  updatedAt: string;
  createdBy: string;
  reason: string;
  closingStatus: 'failed' | 'pending_closing' | 'pending_review';
  omsetKotor: number;
  omsetBersih: number;
}

export interface ClosingStatusResponse {
  serverWibTime: string;
  todayWib: string;
  hourWib: number;
  lastAutoClosingRunAt?: string | null;
  lastAutoClosingTrigger?: string | null;
  pendingDrafts: PendingDraftAlert[];
  recentLogs: ClosingLogEntry[];
}

export type TransferStatus = 'Menunggu Diterima' | 'Diterima' | 'Ada Selisih' | 'Dibatalkan';

export interface TransferItem {
  id: string;
  itemName: string;
  isCustom?: boolean;
  unit: string;
  sentQty: number;
  actualQty?: number;
  discrepancy?: number; // actualQty - sentQty
  note?: string;
}

export interface BranchTransfer {
  id: string;
  transferNumber: string; // e.g., KRM-261114-001
  date: string; // YYYY-MM-DD (Asia/Jakarta)
  senderBranch: Branch;
  receiverBranch: Branch;
  items: TransferItem[];
  notes?: string;
  senderName: string;
  receiverName?: string;
  status: TransferStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  confirmedBy?: string;
  confirmedAt?: string;
  confirmationNote?: string;
  cancelledBy?: string;
  cancelledAt?: string;
  cancelReason?: string;
  stockAppliedToSender: boolean;
  stockAppliedToReceiver: boolean;
  auditLogs?: AuditLogEntry[];
}

export interface DashboardStats {
  branch: Branch | 'All';
  monthStr: string; // YYYY-MM
  totalOmsetKotor: number; // Final only
  totalOmsetBersih: number; // Final only
  totalPengeluaran: number; // Final only
  totalQris: number; // Final only
  rekapCount: number; // Final only
  draftOmsetKotor?: number; // Draf sementara (terpisah dari final)
  draftOmsetBersih?: number;
  draftPengeluaran?: number;
  draftQris?: number;
  draftCount?: number;
  recentRekapan: RekapRecord[];
}

export interface BranchRangeMetrics {
  branch: Branch;
  rekapCount: number; // Final only
  omsetKotor: number; // Final only
  pengeluaran: number; // Final only
  qris: number; // Final only
  omsetBersih: number; // Final only
  totalGulaHabis: number; // Final only
  totalCupTerjual: number; // Final only
  totalInQty: number;
  totalOutQty: number;
  draftCount?: number;
  draftOmsetKotor?: number;
  draftOmsetBersih?: number;
  lowStockItems: Array<{ name: string; st: number; unit: string }>;
}

export interface OwnerSummaryData {
  period: string;
  startDate: string;
  endDate: string;
  sompok: BranchRangeMetrics;
  suyudono: BranchRangeMetrics;
  combined: {
    omsetKotor: number;
    pengeluaran: number;
    qris: number;
    omsetBersih: number;
    totalGulaHabis: number;
    totalCupTerjual: number;
    rekapCount: number;
    draftCount?: number;
    draftOmsetKotor?: number;
    draftOmsetBersih?: number;
  };
  pendingTransfers: BranchTransfer[];
  recentTransfers: BranchTransfer[];
  recentAuditLogs: AuditLogEntry[];
}

export interface MonthlyReportData {
  branch: Branch | 'All';
  month: string; // YYYY-MM
  totalOmsetKotor: number; // Final only
  totalOmsetBersih: number; // Final only
  totalPengeluaran: number; // Final only
  totalQris: number; // Final only
  totalGulaHabis?: number; // Final only
  daysCount: number; // Final count
  draftTotals?: {
    count: number;
    totalOmsetKotor: number;
    totalOmsetBersih: number;
    totalPengeluaran: number;
    totalQris: number;
    totalGulaHabis: number;
  };
  dailyData: {
    date: string;
    dayName: string;
    omsetKotor: number;
    pengeluaran: number;
    qris: number;
    omsetBersih: number;
    habisGula?: number;
    gulaAmbil?: number;
    sisaGula?: number;
    gulaCair?: number;
    hasRekap: boolean;
    hasDraft?: boolean;
    hasFinal?: boolean;
    rekapId?: string;
    branch?: Branch;
    status?: 'draft' | 'saved' | 'final';
    closedBySystem?: boolean;
  }[];
}

export interface BackupSnapshotMeta {
  id: string;
  createdAt: string;
  createdBy: string;
  note: string;
  recordsCount: number;
  transfersCount: number;
  usersCount: number;
}
