import React from 'react';
import { useAppUpdate } from '../context/AppUpdateContext';
import { useAuth } from '../context/AuthContext';
import { AlertTriangle, RefreshCw, Sparkles, X } from 'lucide-react';

interface UpdateAvailableBannerProps {
  suppress?: boolean;
}

export const UpdateAvailableBanner: React.FC<UpdateAvailableBannerProps> = ({ suppress = false }) => {
  const {
    currentVersion,
    latestVersion,
    isPromptVisible,
    isApplyingUpdate,
    updateError,
    pendingStatus,
    applyUpdate,
    dismissUpdate,
  } = useAppUpdate();
  const { triggerSync } = useAuth();

  if (suppress || !isPromptVisible) {
    return null;
  }

  const handleUpdateClick = async (forcePending = false) => {
    await applyUpdate({
      confirmWithPending: forcePending,
      onSyncBeforeUpdate: triggerSync,
    });
  };

  return (
    <div
      role="dialog"
      aria-live="polite"
      aria-label="Pembaruan Aplikasi Teh Kota Tersedia"
      className="fixed bottom-20 md:bottom-5 right-3 left-3 sm:left-auto sm:right-5 sm:w-[410px] z-50 bg-white rounded-2xl border border-emerald-200 shadow-2xl p-4 sm:p-5 text-slate-900 animate-in slide-in-from-bottom-4 duration-200"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-emerald-900 text-amber-300 flex items-center justify-center shrink-0">
            <Sparkles className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-slate-900 leading-snug">
              Pembaruan Aplikasi Teh Kota Tersedia
            </h3>
            <p className="text-xs text-slate-600 mt-1 tabular-nums">
              Versi saat ini <strong className="font-mono text-slate-800">v{currentVersion}</strong>
              <span className="mx-1.5" aria-hidden="true">·</span>
              Versi terbaru <strong className="font-mono text-emerald-700">v{latestVersion}</strong>
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={dismissUpdate}
          disabled={isApplyingUpdate}
          aria-label="Tutup pemberitahuan pembaruan"
          className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition disabled:opacity-40"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <p className="text-xs text-slate-600 mt-3 leading-relaxed">
        Pembaruan tidak menghapus sesi login, draf lokal, maupun data rekapan cabang Anda.
      </p>

      {pendingStatus?.hasAnyPending && (
        <div className="mt-3 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-1.5">
          <div className="flex items-center gap-1.5 font-bold">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>Ada data yang belum tersimpan penuh ke server</span>
          </div>
          <p className="text-[11px] leading-relaxed text-amber-800">
            {pendingStatus.hasPendingSync
              ? `${pendingStatus.pendingSyncCount} data dalam antrean sinkronisasi offline.`
              : 'Terdapat draf rekapan lokal yang belum disimpan final.'}{' '}
            Anda disarankan menyimpan/menyinkronkan dulu, atau pilih Lanjut Perbarui (draf lokal tetap aman).
          </p>
        </div>
      )}

      {updateError && (
        <div className="mt-3 p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-[11px] font-medium text-rose-800">
          {updateError}
        </div>
      )}

      <div className="mt-4 flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
        {pendingStatus?.hasAnyPending ? (
          <button
            type="button"
            disabled={isApplyingUpdate}
            onClick={() => handleUpdateClick(true)}
            className="flex-1 min-h-[42px] px-4 py-2 rounded-xl bg-[#064e3b] hover:bg-[#047857] text-white font-bold text-xs flex items-center justify-center gap-2 transition whitespace-nowrap disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isApplyingUpdate ? 'animate-spin' : ''}`} />
            <span>{isApplyingUpdate ? 'Menyiapkan...' : 'LANJUT PERBARUI SEKARANG'}</span>
          </button>
        ) : (
          <button
            type="button"
            disabled={isApplyingUpdate}
            onClick={() => handleUpdateClick(false)}
            className="flex-1 min-h-[42px] px-4 py-2 rounded-xl bg-[#064e3b] hover:bg-[#047857] text-white font-bold text-xs flex items-center justify-center gap-2 transition whitespace-nowrap disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isApplyingUpdate ? 'animate-spin' : ''}`} />
            <span>{isApplyingUpdate ? 'Memperbarui...' : 'PERBARUI SEKARANG'}</span>
          </button>
        )}
        <button
          type="button"
          disabled={isApplyingUpdate}
          onClick={dismissUpdate}
          className="min-h-[42px] px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs transition whitespace-nowrap disabled:opacity-50 cursor-pointer"
        >
          NANTI SAJA
        </button>
      </div>
    </div>
  );
};
