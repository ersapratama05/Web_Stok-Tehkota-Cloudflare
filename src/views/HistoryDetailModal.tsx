import React, { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { RekapRecord } from '../types';
import { apiFetch } from '../utils/api';
import { calculateOmsetKotor, formatDateIndo, formatRupiah, getJakartaTimeStr } from '../utils/calculations';
import {
  removeFromSyncQueue,
  removeLocalDraft,
  removeRecordFromLocalCache,
} from '../utils/storage';
import {
  exportRecordToCsv,
  exportRecordToImage,
  exportRecordToPdf,
} from '../utils/exportUtils';
import {
  X,
  FileText,
  Image as ImageIcon,
  FileSpreadsheet,
  Edit3,
  Trash2,
  Coffee,
  Receipt,
  AlertTriangle,
  Scale,
  History,
  ShieldAlert,
  Bot,
} from 'lucide-react';

interface HistoryDetailModalProps {
  record: RekapRecord;
  onClose: () => void;
  onEdit: (record: RekapRecord) => void;
  onDeleteSuccess: (deletedRecord: RekapRecord) => void;
}

export const HistoryDetailModal: React.FC<HistoryDetailModalProps> = ({
  record,
  onClose,
  onEdit,
  onDeleteSuccess,
}) => {
  const { user, refreshCentralData, setSyncStatus, setLastSavedTime, setSyncNotice } = useAuth();
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [showAuditLogs, setShowAuditLogs] = useState(false);

  // Permission check: Owner can edit/delete any record; Kasir can only edit/delete DRAFT of their own branch
  const isFinalLockedForKasir = user?.role !== 'admin' && record.status !== 'draft';
  const canEdit = user?.role === 'admin' || (user?.branch === record.branch && !isFinalLockedForKasir);

  const handleDelete = async () => {
    setIsDeleting(true);
    setDeleteError(null);
    setSyncStatus('saving');
    try {
      const res = await apiFetch(`/api/records/${record.id}`, { method: 'DELETE' });
      const resJson = await res.json().catch(() => null);
      if (!res.ok || !resJson?.success) {
        throw new Error(resJson?.error || 'Gagal menghapus rekapan dari database server');
      }

      // Only clear caches, drafts, and offline queue after database confirms permanent deletion
      removeRecordFromLocalCache(record.id, record.branch, record.date);
      removeLocalDraft(record.branch, record.date);
      removeFromSyncQueue(record.id, record.branch, record.date);

      setSyncStatus('saved');
      setLastSavedTime(`${getJakartaTimeStr()} WIB`);
      setSyncNotice(`Rekapan Cabang ${record.branch} (${record.date}) dihapus permanen dari database.`);
      setTimeout(() => setSyncNotice(null), 5000);

      await refreshCentralData();
      onDeleteSuccess(record);
      onClose();
    } catch (err: any) {
      setSyncStatus('error');
      setDeleteError(err.message || 'Gagal menghapus rekapan dari server');
      setIsDeleting(false);
    }
  };

  const handleExport = async (fn: () => Promise<void> | void) => {
    setIsExporting(true);
    try {
      await fn();
    } finally {
      setIsExporting(false);
    }
  };

  const cup = record.stocks.find((s) => s.name === 'CUP');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-3 sm:p-4 overflow-y-auto animate-in fade-in duration-150">
      <div className="w-full max-w-4xl bg-white rounded-2xl shadow-2xl overflow-hidden border border-slate-200 my-auto max-h-[92vh] flex flex-col">
        {/* Header Strip */}
        <div className="bg-[#064e3b] text-white p-4 sm:p-5 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-800 flex items-center justify-center text-amber-400 font-bold border border-emerald-700">
              <Receipt className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base sm:text-lg font-bold text-white">
                  Detail Rekapan Cabang {record.branch}
                </h3>
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                    record.status === 'draft'
                      ? 'bg-amber-400 text-emerald-950'
                      : 'bg-emerald-400 text-emerald-950'
                  }`}
                >
                  {record.status === 'draft' ? 'DRAF (Sementara)' : 'Final'}
                </span>
                {record.closedBySystem && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-200 text-indigo-950 inline-flex items-center gap-1">
                    <Bot className="w-3 h-3" />
                    Auto-Close Sistem
                  </span>
                )}
                {record.revisionCount !== undefined && record.revisionCount > 0 && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-300 text-blue-950 border border-blue-400">
                    Revisi #{record.revisionCount}
                  </span>
                )}
              </div>
              <p className="text-xs text-emerald-200 mt-0.5">
                {formatDateIndo(record.date)} • Diinput: {record.createdBy} {record.timeStr ? `(${record.timeStr})` : ''}
                {record.lastEditedBy && (
                  <span className="text-amber-300 font-medium ml-1">
                    • Diedit: {record.lastEditedBy}
                  </span>
                )}
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            aria-label="Tutup"
            className="p-1.5 rounded-lg text-emerald-200 hover:text-white hover:bg-emerald-800 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Action Toolbar: Edit, Delete, Exports */}
        <div className="bg-slate-50 px-4 sm:px-5 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2">
            {canEdit ? (
              <button
                onClick={() => {
                  onClose();
                  onEdit(record);
                }}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-800 hover:bg-emerald-700 text-white text-xs font-bold transition shadow-sm"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>Edit Rekapan</span>
              </button>
            ) : (
              <span className="text-xs text-slate-600 bg-slate-200/80 px-2.5 py-1.5 rounded-lg font-semibold flex items-center gap-1">
                <ShieldAlert className="w-3.5 h-3.5 text-amber-700" />
                <span>
                  {isFinalLockedForKasir
                    ? 'Data FINAL terkunci • Hanya Owner yang dapat merevisi atau menghapus'
                    : `Hanya Kasir ${record.branch} & Owner yang dapat mengedit`}
                </span>
              </span>
            )}
            {canEdit && (
              <button
                onClick={() => setShowDeleteConfirm(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-bold border border-rose-200 transition"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Hapus</span>
              </button>
            )}
          </div>

          {/* Download buttons: PDF, JPG, PNG, CSV */}
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-bold text-slate-600 mr-1 hidden sm:inline">
              Unduh:
            </span>
            <button
              disabled={isExporting}
              onClick={() => handleExport(() => exportRecordToPdf(record))}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-slate-800 text-xs font-semibold shadow-xs disabled:opacity-50"
              title="Unduh format PDF A4"
            >
              <FileText className="w-3.5 h-3.5 text-rose-600" />
              <span>PDF</span>
            </button>
            <button
              disabled={isExporting}
              onClick={() => handleExport(() => exportRecordToImage(record, 'jpeg'))}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-slate-800 text-xs font-semibold shadow-xs disabled:opacity-50"
              title="Unduh format JPG"
            >
              <ImageIcon className="w-3.5 h-3.5 text-blue-600" />
              <span>JPG</span>
            </button>
            <button
              disabled={isExporting}
              onClick={() => handleExport(() => exportRecordToImage(record, 'png'))}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-slate-800 text-xs font-semibold shadow-xs disabled:opacity-50"
              title="Unduh format PNG"
            >
              <ImageIcon className="w-3.5 h-3.5 text-emerald-600" />
              <span>PNG</span>
            </button>
            <button
              disabled={isExporting}
              onClick={() => handleExport(() => exportRecordToCsv(record))}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-slate-800 text-xs font-semibold shadow-xs disabled:opacity-50"
              title="Unduh format CSV (Excel)"
            >
              <FileSpreadsheet className="w-3.5 h-3.5 text-teal-600" />
              <span>CSV</span>
            </button>
          </div>
        </div>

        {/* Scrollable Body Content */}
        <div className="p-4 sm:p-6 overflow-y-auto space-y-5">
          {record.status === 'draft' && (
            <div className="bg-amber-50 border border-amber-300 rounded-xl p-3 text-xs text-amber-950 flex items-center gap-2 font-semibold">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>
                Rekapan ini masih berstatus <strong>DRAF (Sementara)</strong> dan belum dihitung ke total Omzet Final bulanan sampai difinalisasi atau ditutup otomatis pukul 22.00 WIB.
              </span>
            </div>
          )}
          {record.closedBySystem && (
            <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-3 text-xs text-indigo-950 flex items-center gap-2 font-semibold">
              <Bot className="w-4 h-4 text-indigo-700 shrink-0" />
              <span>
                {record.closingNote || 'Rekapan ini ditutup otomatis oleh sistem pada pukul 22.00 WIB.'}
              </span>
            </div>
          )}
          {/* Financial Summary 4 Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="bg-slate-50 p-3 rounded-xl border border-slate-200">
              <span className="text-[10px] font-bold text-slate-600 uppercase block">
                Total Omset (Kotor)
              </span>
              <span className="text-base font-bold text-slate-900 font-mono tabular-nums">
                {formatRupiah(calculateOmsetKotor(record.totalPengeluaran || 0, record.qris || 0, record.omsetAkhir || 0))}
              </span>
            </div>
            <div className="bg-rose-50/50 p-3 rounded-xl border border-rose-200">
              <span className="text-[10px] font-bold text-rose-800 uppercase block">
                Total Pengeluaran
              </span>
              <span className="text-base font-bold text-rose-700 font-mono tabular-nums">
                {formatRupiah(record.totalPengeluaran)}
              </span>
            </div>
            <div className="bg-blue-50/50 p-3 rounded-xl border border-blue-200">
              <span className="text-[10px] font-bold text-blue-800 uppercase block">
                QRIS (Non-Tunai)
              </span>
              <span className="text-base font-bold text-blue-700 font-mono tabular-nums">
                {formatRupiah(record.qris)}
              </span>
            </div>
            <div className="bg-emerald-50 p-3 rounded-xl border-2 border-emerald-600">
              <span className="text-[10px] font-bold text-emerald-900 uppercase block">
                Omset Akhir (Bersih)
              </span>
              <span className="text-base font-extrabold text-emerald-800 font-mono tabular-nums">
                {formatRupiah(record.omsetAkhir)}
              </span>
            </div>
          </div>

          {/* CUP Special Detail if available */}
          {cup && cup.cupDetail && (
            <div className="bg-emerald-50/70 border border-emerald-200 rounded-xl p-3 flex items-center justify-between text-xs text-emerald-950">
              <div className="flex items-center gap-2">
                <Coffee className="w-4 h-4 text-emerald-700" />
                <span>
                  <strong>Stok Opname CUP:</strong> {cup.cupDetail.slop} Slop ({cup.cupDetail.slop * 50} pcs) + {cup.cupDetail.pcs} Pcs = <strong>SO {cup.cupDetail.calculatedSo} Pcs</strong>
                </span>
              </div>
              <span className="text-rose-700 font-bold bg-white px-2 py-0.5 rounded border border-rose-200">
                CUP Rusak: {cup.cupDetail.rusakPcs} pcs
              </span>
            </div>
          )}

          {/* Tabel Stok */}
          <div>
            <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wider mb-2">
              Rincian Stok Barang (SA, IN, OUT, ST, SO)
            </h4>
            <div className="overflow-x-auto rounded-xl border border-slate-200 custom-scrollbar">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
                    <th className="py-2 px-3">Nama Barang</th>
                    <th className="py-2 px-2 text-center">Sat</th>
                    <th className="py-2 px-2 text-right">SA</th>
                    <th className="py-2 px-2 text-right">IN</th>
                    <th className="py-2 px-2 text-right">OUT</th>
                    <th className="py-2 px-2 text-right text-emerald-800 bg-emerald-50/50">ST</th>
                    <th className="py-2 px-2 text-right bg-emerald-50/70">SO</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {record.stocks.map((item, idx) => {
                    return (
                      <tr key={item.name} className={idx % 2 === 0 ? 'bg-white' : 'bg-slate-50/40'}>
                        <td className="py-1.5 px-3 font-semibold text-slate-800">{item.name}</td>
                        <td className="py-1.5 px-2 text-center text-slate-600">{item.unit}</td>
                        <td className="py-1.5 px-2 text-right font-mono tabular-nums">{item.sa}</td>
                        <td className="py-1.5 px-2 text-right font-mono tabular-nums text-emerald-700">
                          {item.inQty > 0 ? `+${item.inQty}` : '0'}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono tabular-nums text-rose-700">
                          {item.outQty > 0 ? `-${item.outQty}` : '0'}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono font-bold text-emerald-800 bg-emerald-50/30 tabular-nums">
                          {item.st}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono font-bold text-slate-900 bg-emerald-50/50 tabular-nums">
                          {item.so !== null && item.so !== undefined ? item.so : '-'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Rekap Kebutuhan Gula if available */}
          {record.gulaDetail && (
            <div className="bg-emerald-50/60 border border-emerald-200 rounded-xl p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Scale className="w-4 h-4 text-emerald-800" />
                  <h4 className="text-xs font-bold text-emerald-950 uppercase tracking-wider">
                    Rekap Kebutuhan & Perhitungan Gula Pasir (KG)
                  </h4>
                </div>
                <span className="text-xs font-bold text-emerald-900 bg-white px-2.5 py-1 rounded-lg border border-emerald-200">
                  Habis Gula: <strong className="font-mono text-emerald-800">{record.gulaDetail.habisGula} KG</strong>
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                <div className="bg-white p-2.5 rounded-lg border border-emerald-100">
                  <span className="text-[10px] text-slate-500 uppercase block">Gula Ambil</span>
                  <span className="font-mono font-bold text-slate-800">{record.gulaDetail.gulaAmbil} KG</span>
                </div>
                <div className="bg-white p-2.5 rounded-lg border border-emerald-100">
                  <span className="text-[10px] text-slate-500 uppercase block">Gula Kemarin</span>
                  <span className="font-mono font-bold text-slate-800">{record.gulaDetail.gulaKemarin} KG</span>
                </div>
                <div className="bg-white p-2.5 rounded-lg border border-emerald-100">
                  <span className="text-[10px] text-slate-500 uppercase block">Sisa Gula</span>
                  <span className="font-mono font-bold text-slate-800">{record.gulaDetail.sisaGula} KG</span>
                </div>
                <div className="bg-white p-2.5 rounded-lg border border-emerald-100">
                  <span className="text-[10px] text-slate-500 uppercase block">Gula Cair</span>
                  <span className="font-mono font-bold text-slate-800">{record.gulaDetail.gulaCair} KG</span>
                </div>
              </div>

              <p className="text-[11px] text-emerald-900 font-mono">
                Rumus: ({record.gulaDetail.gulaAmbil} + {record.gulaDetail.gulaKemarin}) - {record.gulaDetail.sisaGula} - {record.gulaDetail.gulaCair} = <strong>{record.gulaDetail.habisGula} KG</strong>
              </p>
            </div>
          )}

          {/* Tabel Pengeluaran */}
          <div>
            <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wider mb-2">
              Daftar Pengeluaran Operasional
            </h4>
            {record.expenses && record.expenses.length > 0 ? (
              <div className="rounded-xl border border-slate-200 overflow-hidden divide-y divide-slate-100 text-xs">
                {record.expenses.map((exp, idx) => (
                  <div key={exp.id || idx} className="p-2.5 px-3.5 flex items-center justify-between bg-white">
                    <span className="font-semibold text-slate-800">
                      #{idx + 1} {exp.name}
                    </span>
                    <span className="font-mono font-bold text-rose-700 tabular-nums">
                      {formatRupiah(exp.amount)}
                    </span>
                  </div>
                ))}
                <div className="p-2.5 px-3.5 flex items-center justify-between bg-rose-50/60 font-bold text-rose-900">
                  <span>TOTAL PENGELUARAN:</span>
                  <span className="font-mono tabular-nums">{formatRupiah(record.totalPengeluaran)}</span>
                </div>
              </div>
            ) : (
              <div className="p-3 text-center text-xs text-slate-600 bg-slate-50 rounded-xl">
                Tidak ada pengeluaran operasional.
              </div>
            )}
          </div>

          {/* Notes */}
          <div className="space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 text-xs text-slate-700">
                <strong className="block text-slate-900 mb-1">CATATAN GO FOOD:</strong>
                <p className="whitespace-pre-wrap break-words">
                  {(record.catatanGrab || '').trim() || '-'}
                </p>
              </div>
              <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 text-xs text-slate-700">
                <strong className="block text-slate-900 mb-1">CATATAN BARANG:</strong>
                <p className="whitespace-pre-wrap break-words">
                  {(record.catatanBarang || '').trim() || '-'}
                </p>
              </div>
            </div>
            {(record.notes || '').trim() !== '' && (
              <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 text-xs text-slate-700">
                <strong className="block text-slate-900 mb-1">Catatan Tambahan Kasir / Outlet:</strong>
                <p className="whitespace-pre-wrap break-words">
                  {record.notes!.trim()}
                </p>
              </div>
            )}
          </div>

          {/* SECTION: RIWAYAT PERUBAHAN (LOG EDIT MULTI-PERANGKAT) */}
          {record.auditLogs && record.auditLogs.length > 0 && (
            <div className="bg-blue-50/60 rounded-xl border border-blue-200 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-xs font-bold text-blue-900">
                  <History className="w-4 h-4 text-blue-700" />
                  <span>Riwayat Perubahan Data (Log Edit Multi-Perangkat)</span>
                  <span className="bg-blue-200 text-blue-900 px-1.5 py-0.2 rounded-full text-[10px]">
                    {record.auditLogs.length} revisi
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAuditLogs(!showAuditLogs)}
                  className="text-[11px] font-bold text-blue-700 hover:text-blue-900 hover:underline"
                >
                  {showAuditLogs ? 'Sembunyikan' : 'Lihat Detail'}
                </button>
              </div>

              {showAuditLogs && (
                <div className="space-y-2 pt-1 border-t border-blue-200/80">
                  {record.auditLogs.map((log) => (
                    <div key={log.id} className="bg-white p-2.5 rounded-lg border border-blue-100 text-[11px] space-y-1">
                      <div className="flex items-center justify-between font-semibold text-slate-800">
                        <span className="text-blue-900 font-bold">{log.editedBy}</span>
                        <span className="text-slate-500 font-mono">
                          {new Date(log.timestamp).toLocaleString('id-ID', {
                            dateStyle: 'short',
                            timeStyle: 'medium',
                          })}
                        </span>
                      </div>
                      {log.changes && log.changes.length > 0 && (
                        <ul className="list-disc list-inside text-slate-600 pl-1 space-y-0.5">
                          {log.changes.map((c, i) => (
                            <li key={i}>
                              <span className="font-medium text-slate-800">{c.label}:</span>{' '}
                              <span className="text-rose-600 line-through mr-1">{String(c.before)}</span>
                              <span>➔</span>
                              <span className="text-emerald-700 font-bold ml-1">{String(c.after)}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="bg-slate-50 border-t border-slate-200 p-3 sm:px-5 flex items-center justify-between shrink-0">
          <div className="text-xs text-slate-500 font-medium">
            Omset Bersih: <span className="font-bold font-mono text-emerald-800">{formatRupiah(record.omsetAkhir)}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-white rounded-xl text-xs font-bold transition shadow-xs"
          >
            Tutup
          </button>
        </div>
      </div>

      {/* Delete Confirmation Modal */}
      {showDeleteConfirm && (
        <div className="fixed inset-0 z-60 flex items-center justify-center bg-black/70 p-4 animate-in fade-in">
          <div className="w-full max-w-sm bg-white rounded-2xl p-5 shadow-2xl text-center space-y-3">
            <div className="w-12 h-12 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <h3 className="text-base font-bold text-slate-900">Hapus Rekapan Ini?</h3>
            <p className="text-xs text-slate-600">
              Rekapan Cabang {record.branch} tanggal {record.date} akan dihapus secara permanen dari database. Tindakan ini tidak dapat dibatalkan.
            </p>
            {deleteError && (
              <div className="text-xs text-rose-600 bg-rose-50 p-2 rounded-lg">
                {deleteError}
              </div>
            )}
            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowDeleteConfirm(false)}
                disabled={isDeleting}
                className="flex-1 py-2 text-xs font-semibold rounded-xl border border-slate-300 text-slate-700 hover:bg-slate-50"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={handleDelete}
                disabled={isDeleting}
                className="flex-1 py-2 text-xs font-bold rounded-xl bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50"
              >
                {isDeleting ? 'Menghapus...' : 'Ya, Hapus'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
