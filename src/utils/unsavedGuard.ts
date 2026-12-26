export interface ActiveUnsavedGuard {
  id: string;
  isDirty: () => boolean;
  isSaving: () => boolean;
  canSaveDraft: () => boolean;
  recordLabel: () => string;
  saveDraftAndAllow: () => Promise<boolean>;
  discardChanges: () => void;
}

export interface UnsavedPromptRequest {
  actionLabel: string;
  recordLabel: string;
  canSaveDraft: boolean;
  isSaving: boolean;
  onSaveAndProceed: () => Promise<void>;
  onDiscardAndProceed: () => void;
  onCancel: () => void;
}

type PromptListener = (request: UnsavedPromptRequest | null) => void;

let activeGuard: ActiveUnsavedGuard | null = null;
const listeners = new Set<PromptListener>();

export function registerUnsavedGuard(guard: ActiveUnsavedGuard): () => void {
  activeGuard = guard;
  return () => {
    if (activeGuard?.id === guard.id) {
      activeGuard = null;
    }
  };
}

export function subscribeUnsavedPrompt(listener: PromptListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notifyPrompt(request: UnsavedPromptRequest | null): void {
  listeners.forEach((listener) => listener(request));
}

export function hasUnsavedChanges(): boolean {
  if (!activeGuard) return false;
  return activeGuard.isDirty() || activeGuard.isSaving();
}

/**
 * Jalankan aksi navigasi/perpindahan dengan perlindungan perubahan belum tersimpan.
 * Jika form bersih, callback `proceed` langsung dieksekusi tanpa popup.
 */
export function requestProtectedAction(actionLabel: string, proceed: () => void): void {
  const guard = activeGuard;
  if (!guard || (!guard.isDirty() && !guard.isSaving())) {
    proceed();
    return;
  }

  const promptReq: UnsavedPromptRequest = {
    actionLabel,
    recordLabel: guard.recordLabel(),
    canSaveDraft: guard.canSaveDraft(),
    isSaving: guard.isSaving(),
    onSaveAndProceed: async () => {
      const ok = await guard.saveDraftAndAllow();
      if (ok) {
        notifyPrompt(null);
        proceed();
      } else {
        notifyPrompt(null);
      }
    },
    onDiscardAndProceed: () => {
      guard.discardChanges();
      notifyPrompt(null);
      proceed();
    },
    onCancel: () => {
      notifyPrompt(null);
    },
  };

  notifyPrompt(promptReq);
}
