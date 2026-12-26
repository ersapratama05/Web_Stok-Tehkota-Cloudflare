import { Branch, ExpenseItem, StockItemRow } from '../types';
import {
  formatDateIndo,
  getTodayDateStr,
  validateGulaDetail,
  validateGulaForDraft,
} from './calculations';

export function isValidDateStr(dateStr: string | null | undefined): boolean {
  if (!dateStr || typeof dateStr !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const check = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return (
    check.getUTCFullYear() === y &&
    check.getUTCMonth() === m - 1 &&
    check.getUTCDate() === d
  );
}

/**
 * Parse angka desimal ramah keyboard Indonesia (mendukung koma maupun titik, mis. "2,5" -> 2.5)
 */
export function parseDecimalInput(raw: string | number | null | undefined): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.max(0, Math.round(raw * 100) / 100) : 0;
  }
  if (!raw || typeof raw !== 'string') return 0;
  const normalized = raw.trim().replace(/\s+/g, '').replace(',', '.');
  if (normalized === '' || normalized === '.') return 0;
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.round(parsed * 100) / 100);
}

/**
 * Sanitasi array pengeluaran untuk backend maupun pengecekan UI
 */
export function inspectExpenses(expenses: ExpenseItem[] | undefined | null): {
  validRows: ExpenseItem[];
  emptyRows: ExpenseItem[];
  missingNameRows: ExpenseItem[];
  zeroAmountRows: ExpenseItem[];
  sanitizedForSave: ExpenseItem[];
} {
  const list = Array.isArray(expenses) ? expenses : [];
  const validRows: ExpenseItem[] = [];
  const emptyRows: ExpenseItem[] = [];
  const missingNameRows: ExpenseItem[] = [];
  const zeroAmountRows: ExpenseItem[] = [];
  const sanitizedForSave: ExpenseItem[] = [];

  list.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const name = typeof item.name === 'string' ? item.name.trim() : String(item.name ?? '').trim();
    const rawAmt = Number(item.amount);
    const amount = Number.isFinite(rawAmt) ? Math.max(0, Math.round(rawAmt)) : 0;
    const id = item.id ? String(item.id) : `exp_${Date.now()}_${idx}`;
    const cleaned: ExpenseItem = { id, name, amount };

    if (!name && amount === 0) {
      emptyRows.push(cleaned);
    } else if (!name && amount > 0) {
      missingNameRows.push(cleaned);
      sanitizedForSave.push(cleaned);
    } else if (name && amount === 0) {
      zeroAmountRows.push(cleaned);
      sanitizedForSave.push(cleaned);
    } else {
      validRows.push(cleaned);
      sanitizedForSave.push(cleaned);
    }
  });

  return {
    validRows,
    emptyRows,
    missingNameRows,
    zeroAmountRows,
    sanitizedForSave,
  };
}

export interface RekapanChecklistInput {
  branch: Branch;
  date: string;
  todayStr?: string;
  hasServerRecord: boolean;
  isFinalUpdate: boolean;
  isOnline: boolean;
  loadError?: string | null;
  stocks: StockItemRow[];
  expenses: ExpenseItem[];
  totalOmset: number;
  totalPengeluaran: number;
  qris: number;
  omsetAkhir: number;
  gulaAmbil: number;
  gulaKemarin: number;
  sisaGula: number;
  gulaCair: number;
  habisGula: number;
  hasPreviousGula: boolean;
  previousGulaIncomplete: boolean;
  previousGulaDate?: string;
}

export interface RekapanChecklistResult {
  blockers: string[];
  warnings: string[];
  targetSection?: 'stok' | 'pengeluaran' | 'gula' | 'keuangan';
  negativeStockCount: number;
  missingSoCount: number;
  filledSoCount: number;
  expenseIssuesCount: number;
  emptyExpenseCount: number;
  summary: {
    branch: Branch;
    date: string;
    dateLabel: string;
    isToday: boolean;
    isFinalUpdate: boolean;
    totalOmset: number;
    totalPengeluaran: number;
    qris: number;
    omsetAkhir: number;
    habisGula: number;
    filledSoCount: number;
    totalStockCount: number;
    validExpenseCount: number;
  };
}

export function buildRekapanSaveChecklist(input: RekapanChecklistInput): RekapanChecklistResult {
  const todayStr = input.todayStr || getTodayDateStr();
  const isDateValid = isValidDateStr(input.date);
  const isToday = isDateValid && input.date === todayStr;

  const blockers: string[] = [];
  const warnings: string[] = [];
  let targetSection: RekapanChecklistResult['targetSection'];

  if (input.loadError) {
    blockers.push(
      'Data server gagal dimuat sebelumnya. Tekan "Coba Muat Ulang" terlebih dahulu agar data lama tidak tertimpa.'
    );
  }

  if (!isDateValid) {
    blockers.push('Tanggal rekapan tidak valid atau masih kosong. Pilih tanggal terlebih dahulu.');
  }

  const gulaCheck = validateGulaDetail({
    gulaAmbil: input.gulaAmbil,
    gulaKemarin: input.gulaKemarin,
    sisaGula: input.sisaGula,
    gulaCair: input.gulaCair,
    habisGula: input.habisGula,
  });
  if (!gulaCheck.valid) {
    blockers.push(gulaCheck.error || 'Angka perhitungan gula tidak valid.');
    if (!targetSection) targetSection = 'gula';
  }

  const draftGulaCheck = validateGulaForDraft({
    gulaAmbil: input.gulaAmbil,
    gulaKemarin: input.gulaKemarin,
    sisaGula: input.sisaGula,
    gulaCair: input.gulaCair,
    habisGula: input.habisGula,
  });

  const stocks = Array.isArray(input.stocks) ? input.stocks : [];
  const negativeStocks = stocks.filter((s) => Number(s.st) < 0);
  const missingSoItems = stocks.filter((s) => s.so === null || s.so === undefined);
  const filledSoCount = stocks.length - missingSoItems.length;

  const expenseInfo = inspectExpenses(input.expenses);
  const expenseIssuesCount =
    expenseInfo.emptyRows.length +
    expenseInfo.missingNameRows.length +
    expenseInfo.zeroAmountRows.length;

  if (!isToday && isDateValid) {
    warnings.push(
      `Tanggal rekapan adalah ${formatDateIndo(input.date)}, bukan hari ini (${formatDateIndo(todayStr)}). Pastikan tanggal sudah benar.`
    );
  }

  if (!input.isOnline) {
    warnings.push(
      'Perangkat sedang OFFLINE. Rekapan hanya masuk antrean sementara di HP/browser dan belum tersimpan di server pusat.'
    );
  }

  if (input.totalOmset <= 0 && input.omsetAkhir <= 0 && input.qris <= 0) {
    warnings.push('Omset Kotor, QRIS, dan Omset Bersih masih Rp 0.');
  }

  if (negativeStocks.length > 0) {
    const sample = negativeStocks
      .slice(0, 3)
      .map((s) => `${s.name} (${s.st})`)
      .join(', ');
    const more = negativeStocks.length > 3 ? ` dan ${negativeStocks.length - 3} barang lain` : '';
    warnings.push(`Ada ${negativeStocks.length} barang dengan ST negatif: ${sample}${more}.`);
  }

  if (missingSoItems.length > 0) {
    warnings.push(
      `${missingSoItems.length} dari ${stocks.length} barang belum diisi stok fisik (SO).`
    );
  }

  if (expenseInfo.missingNameRows.length > 0) {
    warnings.push(
      `Ada ${expenseInfo.missingNameRows.length} baris pengeluaran yang nominalnya terisi tapi namanya masih kosong.`
    );
  }

  if (expenseInfo.zeroAmountRows.length > 0) {
    warnings.push(
      `Ada ${expenseInfo.zeroAmountRows.length} baris pengeluaran yang namanya terisi tapi nominalnya masih Rp 0.`
    );
  }

  if (expenseInfo.emptyRows.length > 0) {
    warnings.push(
      `${expenseInfo.emptyRows.length} baris pengeluaran benar-benar kosong akan dibersihkan otomatis saat menyimpan.`
    );
  }

  if (gulaCheck.valid && gulaCheck.warning) {
    warnings.push(gulaCheck.warning);
  } else if (draftGulaCheck.valid && draftGulaCheck.warning && gulaCheck.valid) {
    warnings.push(draftGulaCheck.warning);
  }

  if (
    input.habisGula === 0 &&
    input.gulaAmbil === 0 &&
    input.sisaGula === 0 &&
    input.gulaCair === 0 &&
    input.totalOmset > 0
  ) {
    warnings.push('Data gula masih 0 KG semua padahal terdapat transaksi omset.');
  }

  if (input.previousGulaIncomplete && input.gulaKemarin === 0 && !input.hasPreviousGula) {
    warnings.push(
      `Gula Kemarin otomatis belum tersedia (${input.previousGulaDate || 'hari sebelumnya'} belum lengkap). Pastikan angka Gula Kemarin sudah sesuai.`
    );
  }

  return {
    blockers,
    warnings,
    targetSection,
    negativeStockCount: negativeStocks.length,
    missingSoCount: missingSoItems.length,
    filledSoCount,
    expenseIssuesCount,
    emptyExpenseCount: expenseInfo.emptyRows.length,
    summary: {
      branch: input.branch,
      date: input.date,
      dateLabel: isDateValid ? formatDateIndo(input.date) : input.date || '-',
      isToday,
      isFinalUpdate: input.isFinalUpdate,
      totalOmset: input.totalOmset,
      totalPengeluaran: input.totalPengeluaran,
      qris: input.qris,
      omsetAkhir: input.omsetAkhir,
      habisGula: input.habisGula,
      filledSoCount,
      totalStockCount: stocks.length,
      validExpenseCount: expenseInfo.validRows.length,
    },
  };
}
