import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRekapanSaveChecklist,
  inspectExpenses,
  isValidDateStr,
  parseDecimalInput,
} from './rekapValidation';
import { createInitialStockRows } from './itemsList';

test('isValidDateStr validates strict real YYYY-MM-DD dates', () => {
  assert.equal(isValidDateStr('2026-12-25'), true);
  assert.equal(isValidDateStr('2024-02-29'), true);
  assert.equal(isValidDateStr(''), false);
  assert.equal(isValidDateStr('2026-02-30'), false);
  assert.equal(isValidDateStr('25-12-2026'), false);
  assert.equal(isValidDateStr('2026-13-01'), false);
  assert.equal(isValidDateStr(null), false);
});

test('parseDecimalInput supports Indonesian comma and dot decimals cleanly', () => {
  assert.equal(parseDecimalInput('2,5'), 2.5);
  assert.equal(parseDecimalInput('2.75'), 2.75);
  assert.equal(parseDecimalInput(' 10,25 '), 10.25);
  assert.equal(parseDecimalInput(''), 0);
  assert.equal(parseDecimalInput('.'), 0);
  assert.equal(parseDecimalInput('-3,5'), 0);
  assert.equal(parseDecimalInput('abc'), 0);
  assert.equal(parseDecimalInput(4.333), 4.33);
});

test('inspectExpenses separates empty, missing-name, zero-amount, and valid rows without dropping valid data', () => {
  const result = inspectExpenses([
    { id: '1', name: '  Es Batu Kristal  ', amount: 25000 },
    { id: '2', name: '   ', amount: 0 },
    { id: '3', name: '', amount: 15000 },
    { id: '4', name: 'Air Galon', amount: 0 },
    { id: '5', name: 'Kresek', amount: -5000 },
  ]);

  assert.equal(result.validRows.length, 1);
  assert.equal(result.validRows[0].name, 'Es Batu Kristal');
  assert.equal(result.emptyRows.length, 1);
  assert.equal(result.missingNameRows.length, 1);
  assert.equal(result.zeroAmountRows.length, 2);
  // Empty row is dropped from sanitizedForSave, incomplete rows remain visible so nothing vanishes silently
  assert.equal(result.sanitizedForSave.length, 4);
  assert.equal(result.sanitizedForSave[3].amount, 0);
});

test('buildRekapanSaveChecklist flags blockers on loadError, invalid date, and negative habis gula', () => {
  const stocks = createInitialStockRows();
  const res = buildRekapanSaveChecklist({
    branch: 'Sompok',
    date: '',
    todayStr: '2026-12-25',
    hasServerRecord: false,
    isFinalUpdate: false,
    isOnline: true,
    loadError: 'HTTP 500',
    stocks,
    expenses: [],
    totalOmset: 0,
    totalPengeluaran: 0,
    qris: 0,
    omsetAkhir: 0,
    gulaAmbil: 1,
    gulaKemarin: 0,
    sisaGula: 5,
    gulaCair: 0,
    habisGula: -4,
    hasPreviousGula: false,
    previousGulaIncomplete: true,
    previousGulaDate: '2026-12-24',
  });

  assert.equal(res.blockers.length, 3);
  assert.equal(res.targetSection, 'gula');
});

test('buildRekapanSaveChecklist warns on non-today date, offline mode, negative ST, missing SO, and incomplete expenses', () => {
  const stocks = createInitialStockRows().map((s, idx) =>
    idx === 0 ? { ...s, st: -2, so: 5 } : s
  );
  const res = buildRekapanSaveChecklist({
    branch: 'Suyudono',
    date: '2026-12-24',
    todayStr: '2026-12-25',
    hasServerRecord: true,
    isFinalUpdate: true,
    isOnline: false,
    loadError: null,
    stocks,
    expenses: [
      { id: 'a', name: '', amount: 0 },
      { id: 'b', name: '', amount: 10000 },
      { id: 'c', name: 'Galon', amount: 0 },
    ],
    totalOmset: 0,
    totalPengeluaran: 10000,
    qris: 0,
    omsetAkhir: 0,
    gulaAmbil: 0,
    gulaKemarin: 0,
    sisaGula: 0,
    gulaCair: 0,
    habisGula: 0,
    hasPreviousGula: false,
    previousGulaIncomplete: true,
    previousGulaDate: '2026-12-23',
  });

  assert.equal(res.blockers.length, 0);
  assert.equal(res.summary.isToday, false);
  assert.equal(res.negativeStockCount, 1);
  assert.equal(res.emptyExpenseCount, 1);
  assert.equal(res.expenseIssuesCount, 3);
  assert.ok(res.warnings.some((w) => w.includes('bukan hari ini')));
  assert.ok(res.warnings.some((w) => w.includes('OFFLINE')));
  assert.ok(res.warnings.some((w) => w.includes('ST negatif')));
  assert.ok(res.warnings.some((w) => w.includes('namanya masih kosong')));
  assert.ok(res.warnings.some((w) => w.includes('nominalnya masih Rp 0')));
  assert.ok(res.warnings.some((w) => w.includes('dibersihkan otomatis')));
});
