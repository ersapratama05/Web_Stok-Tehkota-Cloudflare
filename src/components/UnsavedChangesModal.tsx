import React, { useEffect, useState } from 'react';
import { AlertTriangle, Save } from 'lucide-react';
import { subscribeUnsavedPrompt, UnsavedPromptRequest } from '../utils/unsavedGuard';

export const UnsavedChangesModal: React.FC = () => {
  const [request, setRequest] = useState<UnsavedPromptRequest | null>(null);
  const [isFlushing, setIsFlushing] = useState(false);

  useEffect(() => {
    return subscribeUnsavedPrompt((next) => {
      setIsFlushing(false);
      setRequest(next);
    });
  }, []);

  if (!request) return null;

  const handleSaveAndProceed = async () => {
    if (isFlushing) return;
    setIsFlushing(true);
    try {
      await request.onSaveAndProceed();
    } finally {
      setIsFlushing(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
      <div className="w-full max-w-sm bg-white rounded-2xl p-5 shadow-2xl border border-amber-200 space-y-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-full bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              {request.isSaving
                ? 'Penyimpanan Sedang Berlangsung'
                : 'Ada Perubahan Belum Tersimpan'}
            </h3>
            <p className="text-xs text-slate-600 mt-1 leading-relaxed">
              {request.isSaving ? (
                <>
                  Proses simpan untuk <strong>{request.recordLabel}</strong> masih berjalan. Tunggu sebentar sebelum <strong>{request.actionLabel}</strong>.
                </>
              ) : (
                <>
                  Isian <strong>{request.recordLabel}</strong> belum tersimpan. Apa yang ingin Anda lakukan sebelum <strong>{request.actionLabel}</strong>?
                </>
              )}
            </p>
          </div>
        </div>

        <div className="space-y-2">
          {request.canSaveDraft && !request.isSaving && (
            <button
              type="button"
              disabled={isFlushing}
              onClick={handleSaveAndProceed}
              className="w-full flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl bg-[#064e3b] hover:bg-[#047857] text-white text-xs font-bold transition disabled:opacity-50"
            >
              <Save className="w-4 h-4" />
              <span>{isFlushing ? 'Menyimpan Draf...' : 'Simpan Draf & Lanjut'}</span>
            </button>
          )}
          <button
            type="button"
            disabled={isFlushing}
            onClick={request.onCancel}
            className="w-full py-2.5 px-3 rounded-xl border border-emerald-700 bg-emerald-50 hover:bg-emerald-100 text-emerald-900 text-xs font-bold transition disabled:opacity-50"
          >
            Tetap di Halaman Ini
          </button>
          <button
            type="button"
            disabled={isFlushing || request.isSaving}
            onClick={request.onDiscardAndProceed}
            className="w-full py-2 px-3 rounded-xl text-rose-700 hover:bg-rose-50 text-xs font-semibold transition disabled:opacity-40"
          >
            Buang Perubahan &amp; Lanjut
          </button>
        </div>
      </div>
    </div>
  );
};
