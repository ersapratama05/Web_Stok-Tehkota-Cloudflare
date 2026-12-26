import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { Branch, CupDetail, ExpenseItem, ProductSoDetail, RekapRecord, StockItemRow } from '../types';
import { apiFetch, getAuthHeaders } from '../utils/api';
import {
  calculateHabisGula,
  calculateOmsetAkhir,
  calculateOmsetKotor,
  calculateStokAkhir,
  calculateTotalPengeluaran,
  formatDateIndo,
  formatNumberId,
  formatRupiah,
  getJakartaTimeStr,
  getTodayDateStr,
  getYesterdayDateStr,
  hasMeaningfulDraftContent,
  isProductSoCalculatorItem,
  parseRupiahInput,
  reconcileStockRowsWithCarryover,
  resolvePreviousGulaCarryover,
  validateGulaDetail,
  validateGulaForDraft,
} from '../utils/calculations';
import { createInitialStockRows } from '../utils/itemsList';
import {
  addToSyncQueue,
  getLocalDraft,
  saveLocalDraft,
  removeLocalDraft,
  saveRecordToLocal,
  getCachedRecords,
  removeRecordFromLocalCache,
  removeFromSyncQueue,
  removeSyncQueueByMutationId,
  removeSyncQueueIfNotNewer,
  getSyncQueue,
} from '../utils/storage';
import {
  broadcastTabRecordUpdate,
  generateClientMutationId,
  getClientDeviceId,
  getClientTabId,
  getRecordKey,
  recordSaveCoordinator,
  subscribeTabRecordUpdates,
} from '../utils/saveCoordinator';
import { CupModal } from '../components/CupModal';
import { ProductSoModal } from '../components/ProductSoModal';
import { DecimalKgInput } from '../components/DecimalKgInput';
import {
  buildRekapanSaveChecklist,
  inspectExpenses,
  isValidDateStr,
} from '../utils/rekapValidation';
import { registerUnsavedGuard, requestProtectedAction } from '../utils/unsavedGuard';
import {
  Save,
  Calendar,
  Plus,
  Trash2,
  Search,
  CheckCircle2,
  AlertTriangle,
  RotateCcw,
  Coffee,
  Scale,
  RefreshCw,
  WifiOff,
  Bot,
} from 'lucide-react';

interface RekapanFormViewProps {
  initialDate?: string;
  initialRecordId?: string;
  onSavedSuccess?: () => void;
}

export const RekapanFormView: React.FC<RekapanFormViewProps> = ({
  initialDate,
  initialRecordId,
  onSavedSuccess,
}) => {
  const {
    user,
    activeBranch,
    setActiveBranch,
    isOnline,
    syncStatus,
    setSyncStatus,
    lastSavedTime,
    setLastSavedTime,
  } = useAuth();

  const [date, setDate] = useState<string>(initialDate || getTodayDateStr());
  const [stocks, setStocks] = useState<StockItemRow[]>(() => createInitialStockRows());
  const [expenses, setExpenses] = useState<ExpenseItem[]>([]);
  const [omsetAkhir, setOmsetAkhir] = useState<number>(0);
  const [qris, setQris] = useState<number>(0);
  const [catatanGrab, setCatatanGrab] = useState<string>('');
  const [catatanBarang, setCatatanBarang] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [recordId, setRecordId] = useState<string | null>(initialRecordId || null);
  const [recordStatus, setRecordStatus] = useState<'draft' | 'saved' | 'final'>('draft');

  // Gula Calculation State (Rumus: (Ambil + Gula Kemarin) - Sisa Gula - Gula Cair = Habis Gula)
  const [gulaAmbil, setGulaAmbil] = useState<number>(0);
  const [gulaKemarin, setGulaKemarin] = useState<number>(0);
  const [sisaGula, setSisaGula] = useState<number>(0);
  const [gulaCair, setGulaCair] = useState<number>(0);

  // UI helpers
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [activeCategory, setActiveCategory] = useState<string>('Semua');
  const [sectionFilter, setSectionFilter] = useState<'all' | 'stok' | 'pengeluaran' | 'gula' | 'keuangan'>('all');
  const [isCupModalOpen, setIsCupModalOpen] = useState<boolean>(false);
  const [activeSoModalProduct, setActiveSoModalProduct] = useState<string | null>(null);
  const [isLoadingRecord, setIsLoadingRecord] = useState<boolean>(false);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [saveMessage, setSaveMessage] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null);
  const [loadedUpdatedAt, setLoadedUpdatedAt] = useState<string | null>(null);
  const [hasServerRecord, setHasServerRecord] = useState<boolean>(false);
  const [hasPreviousGula, setHasPreviousGula] = useState<boolean>(false);
  const [previousGulaIncomplete, setPreviousGulaIncomplete] = useState<boolean>(false);
  const [previousGulaDate, setPreviousGulaDate] = useState<string | undefined>(undefined);
  const [previousFinalPending, setPreviousFinalPending] = useState<boolean>(false);
  const [pendingPreviousDate, setPendingPreviousDate] = useState<string | undefined>(undefined);
  const [autosaveState, setAutosaveState] = useState<'idle' | 'saving' | 'saved' | 'error' | 'offline'>('idle');
  const [autosaveTime, setAutosaveTime] = useState<string | null>(null);
  const [autosaveError, setAutosaveError] = useState<string | null>(null);
  const [closedBySystemInfo, setClosedBySystemInfo] = useState<{
    closedBySystem?: boolean;
    closingNote?: string;
    autoClosedAt?: string;
  } | null>(null);
  const [showResetConfirm, setShowResetConfirm] = useState<boolean>(false);
  const [showReviewModal, setShowReviewModal] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [floatingToast, setFloatingToast] = useState<{
    text: string;
    type: 'success' | 'error' | 'info';
  } | null>(null);
  const [conflictModal, setConflictModal] = useState<{
    conflictType: 'duplicate_date' | 'concurrent_edit';
    message: string;
    serverRecord: RekapRecord;
    pendingStatus: 'draft' | 'saved';
  } | null>(null);
  const [revisionInfo, setRevisionInfo] = useState<{
    revisionCount?: number;
    lastEditedBy?: string;
    lastEditedAt?: string;
    createdBy?: string;
  } | null>(null);

  // Autosave debounce timers & user-edit tracking refs
  const localAutosaveTimerRef = useRef<NodeJS.Timeout | null>(null);
  const autosaveTimerRef = useRef<NodeJS.Timeout | null>(null);
  const followupAutosaveTimerRef = useRef<NodeJS.Timeout | null>(null);
  const toastTimerRef = useRef<NodeJS.Timeout | null>(null);
  const isInitialLoadRef = useRef<boolean>(true);
  const hasUserEditedRef = useRef<boolean>(false);
  const editVersionRef = useRef<number>(0);
  const activeInFlightVersionRef = useRef<number>(0);
  const manualSaveInFlightRef = useRef<boolean>(false);
  const hasEditedGulaKemarinRef = useRef<boolean>(false);
  const latestStocksRef = useRef<StockItemRow[]>(stocks);
  const loadAbortRef = useRef<AbortController | null>(null);
  const activeKeyRef = useRef<string>(getRecordKey(activeBranch, date));
  const loadedUpdatedAtRef = useRef<string | null>(loadedUpdatedAt);
  const recordIdRef = useRef<string | null>(recordId);
  const recordStatusRef = useRef<'draft' | 'saved' | 'final'>(recordStatus);
  const hasServerRecordRef = useRef<boolean>(hasServerRecord);
  const isOnlineRef = useRef<boolean>(isOnline);
  const isLoadingRecordRef = useRef<boolean>(isLoadingRecord);
  const conflictModalRef = useRef(conflictModal);
  const loadErrorRef = useRef<string | null>(loadError);

  latestStocksRef.current = stocks;
  activeKeyRef.current = getRecordKey(activeBranch, date);
  loadedUpdatedAtRef.current = loadedUpdatedAt;
  recordIdRef.current = recordId;
  recordStatusRef.current = recordStatus;
  hasServerRecordRef.current = hasServerRecord;
  isOnlineRef.current = isOnline;
  isLoadingRecordRef.current = isLoadingRecord;
  conflictModalRef.current = conflictModal;
  loadErrorRef.current = loadError;

  const showSaveFeedback = useCallback(
    (msg: { text: string; type: 'success' | 'error' | 'info' }, showToast = true) => {
      setSaveMessage(msg);
      if (!showToast) return;
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
      setFloatingToast(msg);
      toastTimerRef.current = setTimeout(
        () => {
          setFloatingToast(null);
          toastTimerRef.current = null;
        },
        msg.type === 'error' ? 7500 : 4500
      );
    },
    []
  );

  const markUserEdited = useCallback(() => {
    hasUserEditedRef.current = true;
    editVersionRef.current += 1;
  }, []);

  // Calculations
  const totalPengeluaran = calculateTotalPengeluaran(expenses);
  const totalOmset = calculateOmsetKotor(totalPengeluaran, qris, omsetAkhir);
  const habisGula = calculateHabisGula(gulaAmbil, gulaKemarin, sisaGula, gulaCair);
  const gulaValidation = validateGulaDetail({
    gulaAmbil,
    gulaKemarin,
    sisaGula,
    gulaCair,
    habisGula,
  });
  const gulaDraftValidation = validateGulaForDraft({
    gulaAmbil,
    gulaKemarin,
    sisaGula,
    gulaCair,
    habisGula,
  });
  const saveChecklist = buildRekapanSaveChecklist({
    branch: activeBranch,
    date,
    hasServerRecord,
    isFinalUpdate: hasServerRecord && recordStatus !== 'draft',
    isOnline,
    loadError,
    stocks,
    expenses,
    totalOmset,
    totalPengeluaran,
    qris,
    omsetAkhir,
    gulaAmbil,
    gulaKemarin,
    sisaGula,
    gulaCair,
    habisGula,
    hasPreviousGula,
    previousGulaIncomplete,
    previousGulaDate,
  });

  // Always-fresh snapshot ref read inside queued async save tasks (never stale closure values)
  const latestFormStateRef = useRef({
    branch: activeBranch,
    date,
    stocks,
    expenses,
    omsetAkhir,
    qris,
    totalOmset,
    totalPengeluaran,
    gulaAmbil,
    gulaKemarin,
    sisaGula,
    gulaCair,
    habisGula,
    catatanGrab,
    catatanBarang,
    notes,
    revisionCreatedBy: revisionInfo?.createdBy,
    userName: user?.name,
    userRole: user?.role,
    userBranch: user?.branch,
    userId: user?.id,
    gulaValid: gulaValidation.valid,
    gulaError: gulaValidation.error,
    gulaDraftValid: gulaDraftValidation.valid,
    gulaDraftError: gulaDraftValidation.error,
  });
  latestFormStateRef.current = {
    branch: activeBranch,
    date,
    stocks,
    expenses,
    omsetAkhir,
    qris,
    totalOmset,
    totalPengeluaran,
    gulaAmbil,
    gulaKemarin,
    sisaGula,
    gulaCair,
    habisGula,
    catatanGrab,
    catatanBarang,
    notes,
    revisionCreatedBy: revisionInfo?.createdBy,
    userName: user?.name,
    userRole: user?.role,
    userBranch: user?.branch,
    userId: user?.id,
    gulaValid: gulaValidation.valid,
    gulaError: gulaValidation.error,
    gulaDraftValid: gulaDraftValidation.valid,
    gulaDraftError: gulaDraftValidation.error,
  };

  const fetchPreviousCarryover = useCallback(async (targetBranch: Branch, targetDate: string, signal?: AbortSignal) => {
    let serverResponded = false;
    let prevStocksMap: Record<string, number> | undefined;
    let autoGulaKemarin = 0;
    let foundPrevGula = false;
    let prevGulaIncomplete = false;
    let prevDateLabel: string | undefined;
    let prevFinalPending = false;
    let pendingPrevDate: string | undefined;

    try {
      const prevRes = await apiFetch(
        `/api/records/previous-stock?branch=${encodeURIComponent(targetBranch)}&date=${encodeURIComponent(targetDate)}`,
        signal ? { signal } : undefined
      );
      if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      if (prevRes.ok) {
        serverResponded = true;
        const prevData = await prevRes.json();
        if (prevData.stocks) {
          prevStocksMap = prevData.stocks;
        }
        if (prevData.gulaKemarin !== undefined) {
          autoGulaKemarin = prevData.gulaKemarin;
        }
        foundPrevGula = Boolean(prevData.hasPreviousGula);
        prevGulaIncomplete = Boolean(prevData.previousGulaIncomplete);
        prevDateLabel = prevData.previousDate;
        prevFinalPending = Boolean(prevData.previousFinalPending);
        pendingPrevDate = prevData.pendingPreviousDate;
      }
    } catch {
      // handled below when offline
    }

    // Offline / network-error fallback ONLY when server did not respond
    if (!serverResponded) {
      const cachedAll = getCachedRecords();
      const priorList = cachedAll
        .filter((r) => r.branch === targetBranch && r.date < targetDate)
        .sort((a, b) => b.date.localeCompare(a.date));
      const immediatePrev = priorList[0];
      prevFinalPending = Boolean(immediatePrev && immediatePrev.status === 'draft');
      pendingPrevDate = prevFinalPending ? immediatePrev?.date : undefined;

      const cachedPrior = priorList.find((r) => r.status !== 'draft');
      if (cachedPrior && cachedPrior.stocks) {
        prevStocksMap = {};
        for (const item of cachedPrior.stocks) {
          prevStocksMap[item.name] = item.st;
        }
      }
      const sugarFallback = resolvePreviousGulaCarryover(cachedAll, targetBranch, targetDate);
      autoGulaKemarin = sugarFallback.gulaKemarin;
      foundPrevGula = sugarFallback.hasPreviousGula;
      prevGulaIncomplete = sugarFallback.isIncomplete || prevFinalPending;
      prevDateLabel = sugarFallback.previousDate;
    }

    return {
      serverResponded,
      prevStocksMap,
      autoGulaKemarin,
      foundPrevGula,
      prevGulaIncomplete,
      prevDateLabel,
      prevFinalPending,
      pendingPrevDate,
    };
  }, []);

  // Load record or previous day carryover when branch or date changes
  const loadDataForBranchAndDate = useCallback(
    async (targetBranch: Branch, targetDate: string) => {
      if (!isValidDateStr(targetDate)) {
        return;
      }
      if (loadAbortRef.current) {
        loadAbortRef.current.abort();
      }
      const controller = new AbortController();
      loadAbortRef.current = controller;

      if (localAutosaveTimerRef.current) {
        clearTimeout(localAutosaveTimerRef.current);
        localAutosaveTimerRef.current = null;
      }
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      if (followupAutosaveTimerRef.current) {
        clearTimeout(followupAutosaveTimerRef.current);
        followupAutosaveTimerRef.current = null;
      }
      isInitialLoadRef.current = true;
      hasUserEditedRef.current = false;
      hasEditedGulaKemarinRef.current = false;
      setIsLoadingRecord(true);
      isLoadingRecordRef.current = true;
      setLoadError(null);
      setSaveMessage(null);
      setConflictModal(null);
      setAutosaveState('idle');
      setAutosaveError(null);
      setPreviousFinalPending(false);
      setPendingPreviousDate(undefined);
      setClosedBySystemInfo(null);

      try {
        // 1. Primary Source of Truth: Central Server Database (retry once on transient 5xx/429/network hiccup)
        let res: Response | null = null;
        let lastFetchErr: any = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            res = await apiFetch(`/api/records?branch=${targetBranch}&date=${targetDate}`, {
              signal: controller.signal,
            });
            if (controller.signal.aborted) return;
            if (res.ok || (res.status < 500 && res.status !== 429)) {
              break;
            }
          } catch (fetchErr: any) {
            if (fetchErr?.name === 'AbortError' || controller.signal.aborted) throw fetchErr;
            lastFetchErr = fetchErr;
          }
          if (attempt === 0) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 800);
              controller.signal.addEventListener('abort', () => {
                clearTimeout(timer);
                resolve();
              }, { once: true });
            });
            if (controller.signal.aborted) return;
          }
        }
        if (!res) {
          throw lastFetchErr || new Error('Gagal terhubung ke server.');
        }
        if (!res.ok) {
          // Do NOT silently fall through as "no server record" on HTTP errors (prevents overwriting real server data with blank form!)
          const cachedRec = getCachedRecords().find(
            (r) => r.branch === targetBranch && r.date === targetDate
          );
          const localDraftFallback = getLocalDraft(targetBranch, targetDate);
          const fallbackRec = cachedRec || (localDraftFallback && hasMeaningfulDraftContent(localDraftFallback) ? localDraftFallback : null);
          if (fallbackRec) {
            setRecordId(fallbackRec.id || null);
            setRecordStatus(fallbackRec.status || 'draft');
            setStocks(Array.isArray(fallbackRec.stocks) && fallbackRec.stocks.length > 0 ? fallbackRec.stocks : createInitialStockRows());
            setExpenses(fallbackRec.expenses || []);
            setOmsetAkhir(fallbackRec.omsetAkhir || 0);
            setQris(fallbackRec.qris || 0);
            setCatatanGrab(fallbackRec.catatanGrab || '');
            setCatatanBarang(fallbackRec.catatanBarang || '');
            setNotes(fallbackRec.notes || '');
            setGulaAmbil(fallbackRec.gulaDetail?.gulaAmbil || 0);
            setGulaKemarin(fallbackRec.gulaDetail?.gulaKemarin || 0);
            setSisaGula(fallbackRec.gulaDetail?.sisaGula || 0);
            setGulaCair(fallbackRec.gulaDetail?.gulaCair || 0);
            if (cachedRec) {
              hasServerRecordRef.current = true;
              setHasServerRecord(true);
            }
          }
          const errText = `Gagal memuat data Cabang ${targetBranch} (${formatDateIndo(targetDate)}) dari server (HTTP ${res.status}). Penyimpanan sementara dikunci agar data lama tidak tertimpa. Tekan "Coba Muat Ulang".`;
          setLoadError(errText);
          showSaveFeedback({ text: errText, type: 'error' });
          return;
        }
        if (res.ok) {
          const data = await res.json();
          if (controller.signal.aborted) return;
          if (data.records && data.records.length > 0) {
            const existing: RekapRecord = data.records[0];
            const pendingOffline = getSyncQueue().find(
              (q) => q.record?.branch === targetBranch && q.record?.date === targetDate
            );
            const useOfflineQueueDraft =
              existing.status === 'draft' &&
              pendingOffline &&
              new Date(pendingOffline.queuedAt || 0).getTime() >
                new Date(existing.updatedAt || 0).getTime();

            const chosenRecord: RekapRecord = useOfflineQueueDraft
              ? pendingOffline!.record
              : existing;

            let draftCarryover: Awaited<ReturnType<typeof fetchPreviousCarryover>> | null = null;
            let reconciledDraftStocks = chosenRecord.stocks;
            if (chosenRecord.status === 'draft') {
              draftCarryover = await fetchPreviousCarryover(targetBranch, targetDate, controller.signal);
              if (controller.signal.aborted) return;
              setPreviousFinalPending(draftCarryover.prevFinalPending);
              setPendingPreviousDate(draftCarryover.pendingPrevDate);
              if (draftCarryover.prevStocksMap) {
                const baseFresh = createInitialStockRows(draftCarryover.prevStocksMap);
                const recStocks = reconcileStockRowsWithCarryover(
                  chosenRecord.stocks,
                  draftCarryover.prevStocksMap,
                  baseFresh
                );
                if (recStocks.changed) {
                  reconciledDraftStocks = recStocks.stocks;
                }
              }
            }

            const targetKey = getRecordKey(targetBranch, targetDate);
            recordIdRef.current = existing.id;
            recordStatusRef.current = existing.status;
            hasServerRecordRef.current = true;
            loadedUpdatedAtRef.current = existing.updatedAt || null;
            recordSaveCoordinator.setKnownUpdatedAt(targetKey, existing.updatedAt || null, { force: true });
            setRecordId(existing.id);
            setRecordStatus(existing.status);
            setHasServerRecord(true);
            setLoadedUpdatedAt(existing.updatedAt || null);
            setHasPreviousGula(Boolean(draftCarryover?.foundPrevGula));
            setPreviousGulaIncomplete(Boolean(draftCarryover?.prevGulaIncomplete));
            setPreviousGulaDate(draftCarryover?.prevDateLabel);
            setStocks(reconciledDraftStocks);
            setExpenses(chosenRecord.expenses || []);
            setOmsetAkhir(
              chosenRecord.omsetAkhir ??
                calculateOmsetAkhir(
                  chosenRecord.totalOmset || 0,
                  chosenRecord.totalPengeluaran || 0,
                  chosenRecord.qris || 0
                )
            );
            setQris(chosenRecord.qris || 0);
            setCatatanGrab(chosenRecord.catatanGrab || '');
            setCatatanBarang(chosenRecord.catatanBarang || '');
            setNotes(chosenRecord.notes || '');
            setRevisionInfo({
              revisionCount: existing.revisionCount,
              lastEditedBy: existing.lastEditedBy,
              lastEditedAt: existing.lastEditedAt,
              createdBy: existing.createdBy,
            });
            setClosedBySystemInfo(
              existing.closedBySystem
                ? {
                    closedBySystem: true,
                    closingNote: existing.closingNote,
                    autoClosedAt: existing.autoClosedAt,
                  }
                : null
            );
            const resolvedDraftGulaKemarin =
              chosenRecord.status === 'draft' && draftCarryover?.foundPrevGula
                ? draftCarryover.autoGulaKemarin
                : chosenRecord.gulaDetail?.gulaKemarin || 0;
            if (chosenRecord.gulaDetail) {
              setGulaAmbil(chosenRecord.gulaDetail.gulaAmbil || 0);
              setGulaKemarin(resolvedDraftGulaKemarin);
              setSisaGula(chosenRecord.gulaDetail.sisaGula || 0);
              setGulaCair(chosenRecord.gulaDetail.gulaCair || 0);
            } else {
              setGulaAmbil(0);
              setGulaKemarin(resolvedDraftGulaKemarin);
              setSisaGula(0);
              setGulaCair(0);
            }
            if (useOfflineQueueDraft) {
              hasUserEditedRef.current = true;
              setAutosaveState('offline');
              setSaveMessage({
                text: `Melanjutkan perubahan draf offline tanggal ${formatDateIndo(targetDate)} yang belum tersinkron ke server.`,
                type: 'info',
              });
            } else {
              removeLocalDraft(targetBranch, targetDate);
              saveRecordToLocal(existing);
              if (existing.status === 'draft') {
                setAutosaveState('saved');
                setAutosaveTime(existing.timeStr ? `${existing.timeStr.slice(0, 5)} WIB` : null);
              }
              setSaveMessage({
                text:
                  existing.status === 'draft'
                    ? `Membuka draf tersimpan di server tanggal ${formatDateIndo(targetDate)}`
                    : existing.closedBySystem
                    ? existing.closingNote ||
                      `Rekapan tanggal ${formatDateIndo(targetDate)} ditutup otomatis oleh sistem.`
                    : `Membuka rekapan tersimpan di server pusat tanggal ${formatDateIndo(targetDate)}`,
                type: 'info',
              });
            }
            return;
          }
        }

        // Fetch previous day carryover (needed both for fresh form AND reconciling local drafts)
        const carryover = await fetchPreviousCarryover(targetBranch, targetDate, controller.signal);
        if (controller.signal.aborted) return;
        const baseFreshStocks = createInitialStockRows(carryover.prevStocksMap);
        setPreviousFinalPending(carryover.prevFinalPending);
        setPendingPreviousDate(carryover.pendingPrevDate);

        // 2. If no record on server, check local draft (ignore empty phantom drafts)
        const emptyTargetKey = getRecordKey(targetBranch, targetDate);
        hasServerRecordRef.current = false;
        loadedUpdatedAtRef.current = null;
        recordSaveCoordinator.clearKnownUpdatedAt(emptyTargetKey);
        setHasServerRecord(false);
        setLoadedUpdatedAt(null);
        const localDraft = getLocalDraft(targetBranch, targetDate);
        if (localDraft) {
          if (!hasMeaningfulDraftContent(localDraft)) {
            removeLocalDraft(targetBranch, targetDate);
          } else {
            const reconciled = reconcileStockRowsWithCarryover(
              localDraft.stocks,
              carryover.prevStocksMap,
              baseFreshStocks
            );
            setRecordId(localDraft.id || null);
            setRecordStatus(localDraft.status || 'draft');
            setStocks(reconciled.stocks);
            if (localDraft.expenses) setExpenses(localDraft.expenses);
            if (localDraft.omsetAkhir !== undefined) {
              setOmsetAkhir(localDraft.omsetAkhir);
            } else if (localDraft.totalOmset !== undefined) {
              const draftPengeluaran = calculateTotalPengeluaran(localDraft.expenses || []);
              setOmsetAkhir(
                calculateOmsetAkhir(localDraft.totalOmset, draftPengeluaran, localDraft.qris || 0)
              );
            }
            if (localDraft.qris !== undefined) setQris(localDraft.qris);
            setCatatanGrab(localDraft.catatanGrab || '');
            setCatatanBarang(localDraft.catatanBarang || '');
            setNotes(localDraft.notes || '');
            if (localDraft.gulaDetail) {
              setGulaAmbil(localDraft.gulaDetail.gulaAmbil || 0);
              setGulaKemarin(
                carryover.foundPrevGula
                  ? carryover.autoGulaKemarin
                  : localDraft.gulaDetail.gulaKemarin || 0
              );
              setSisaGula(localDraft.gulaDetail.sisaGula || 0);
              setGulaCair(localDraft.gulaDetail.gulaCair || 0);
            } else {
              setGulaAmbil(0);
              setGulaKemarin(carryover.autoGulaKemarin);
              setSisaGula(0);
              setGulaCair(0);
            }
            setHasPreviousGula(carryover.foundPrevGula);
            setPreviousGulaIncomplete(carryover.prevGulaIncomplete);
            setPreviousGulaDate(carryover.prevDateLabel);
            setRevisionInfo(null);
            hasUserEditedRef.current = true;
            setAutosaveState(navigator.onLine ? 'idle' : 'offline');
            if (reconciled.changed) {
              saveLocalDraft(targetBranch, targetDate, {
                ...localDraft,
                stocks: reconciled.stocks,
                gulaDetail: {
                  gulaAmbil: localDraft.gulaDetail?.gulaAmbil || 0,
                  gulaKemarin: carryover.foundPrevGula
                    ? carryover.autoGulaKemarin
                    : localDraft.gulaDetail?.gulaKemarin || 0,
                  sisaGula: localDraft.gulaDetail?.sisaGula || 0,
                  gulaCair: localDraft.gulaDetail?.gulaCair || 0,
                  habisGula: calculateHabisGula(
                    localDraft.gulaDetail?.gulaAmbil || 0,
                    carryover.foundPrevGula
                      ? carryover.autoGulaKemarin
                      : localDraft.gulaDetail?.gulaKemarin || 0,
                    localDraft.gulaDetail?.sisaGula || 0,
                    localDraft.gulaDetail?.gulaCair || 0
                  ),
                },
              });
            }
            setSaveMessage({
              text: reconciled.changed
                ? `Melanjutkan draf lokal tanggal ${formatDateIndo(targetDate)} dengan SA & ST terbaru dari server.`
                : `Melanjutkan draf lokal sementara untuk tanggal ${formatDateIndo(targetDate)}`,
              type: 'info',
            });
            return;
          }
        }

        // 3. New record: Auto-populate SA & Gula Kemarin from previous day ST / Sisa+Cair
        setStocks(baseFreshStocks);
        setRecordId(null);
        setRecordStatus('draft');
        setExpenses([]);
        setOmsetAkhir(0);
        setQris(0);
        setGulaAmbil(0);
        setGulaKemarin(carryover.autoGulaKemarin);
        setHasPreviousGula(carryover.foundPrevGula);
        setPreviousGulaIncomplete(carryover.prevGulaIncomplete);
        setPreviousGulaDate(carryover.prevDateLabel);
        setSisaGula(0);
        setGulaCair(0);
        setCatatanGrab('');
        setCatatanBarang('');
        setNotes('');
        setRevisionInfo(null);
      } catch (err: any) {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        console.warn('Error loading record, using cached/draft fallback', err);
        const cachedRec = getCachedRecords().find(
          (r) => r.branch === targetBranch && r.date === targetDate
        );
        const localDraftFallback = getLocalDraft(targetBranch, targetDate);
        const fallbackRec =
          (localDraftFallback && hasMeaningfulDraftContent(localDraftFallback) ? localDraftFallback : null) ||
          cachedRec ||
          null;
        if (fallbackRec) {
          setRecordId(fallbackRec.id || null);
          setRecordStatus(fallbackRec.status || 'draft');
          setStocks(
            Array.isArray(fallbackRec.stocks) && fallbackRec.stocks.length > 0
              ? fallbackRec.stocks
              : createInitialStockRows()
          );
          setExpenses(fallbackRec.expenses || []);
          setOmsetAkhir(fallbackRec.omsetAkhir || 0);
          setQris(fallbackRec.qris || 0);
          setCatatanGrab(fallbackRec.catatanGrab || '');
          setCatatanBarang(fallbackRec.catatanBarang || '');
          setNotes(fallbackRec.notes || '');
          setGulaAmbil(fallbackRec.gulaDetail?.gulaAmbil || 0);
          setGulaKemarin(fallbackRec.gulaDetail?.gulaKemarin || 0);
          setSisaGula(fallbackRec.gulaDetail?.sisaGula || 0);
          setGulaCair(fallbackRec.gulaDetail?.gulaCair || 0);
          if (cachedRec) {
            hasServerRecordRef.current = true;
            setHasServerRecord(true);
          }
          const isOfflineNow = typeof navigator !== 'undefined' && !navigator.onLine;
          if (!isOfflineNow) {
            const errText = `Koneksi gagal saat memuat data server Cabang ${targetBranch} (${formatDateIndo(targetDate)}). Menampilkan salinan lokal sementara — tekan "Coba Muat Ulang" sebelum menyimpan FINAL.`;
            setLoadError(errText);
            showSaveFeedback({ text: errText, type: 'error' });
          } else {
            showSaveFeedback({
              text: `Mode Offline: Menampilkan salinan lokal Cabang ${targetBranch} (${formatDateIndo(targetDate)}).`,
              type: 'info',
            });
          }
        } else {
          const isOfflineNow = typeof navigator !== 'undefined' && !navigator.onLine;
          if (!isOfflineNow) {
            const errText = `Koneksi gagal saat memuat data server Cabang ${targetBranch} (${formatDateIndo(targetDate)}). Penyimpanan dikunci sementara agar data lama tidak tertimpa. Tekan "Coba Muat Ulang".`;
            setLoadError(errText);
            showSaveFeedback({ text: errText, type: 'error' });
          }
          const freshStocks = createInitialStockRows();
          setStocks(freshStocks);
          setGulaAmbil(0);
          setGulaKemarin(0);
          setHasPreviousGula(false);
          setPreviousGulaIncomplete(false);
          setPreviousGulaDate(undefined);
          setSisaGula(0);
          setGulaCair(0);
        }
      } finally {
        if (loadAbortRef.current === controller) {
          setIsLoadingRecord(false);
          isLoadingRecordRef.current = false;
          setTimeout(() => {
            isInitialLoadRef.current = false;
          }, 0);
        }
      }
    },
    [fetchPreviousCarryover, showSaveFeedback]
  );

  // Reconcile SA & ST in place when an earlier date's record changes on another device
  const reconcileCarryoverInPlace = useCallback(
    async (targetBranch: Branch, targetDate: string, noticeSource?: string) => {
      const carryover = await fetchPreviousCarryover(targetBranch, targetDate);
      const baseFreshStocks = createInitialStockRows(carryover.prevStocksMap);
      const res = reconcileStockRowsWithCarryover(
        latestStocksRef.current,
        carryover.prevStocksMap,
        baseFreshStocks
      );
      if (res.changed) {
        setStocks(res.stocks);
      }
      setHasPreviousGula(carryover.foundPrevGula);
      setPreviousGulaIncomplete(carryover.prevGulaIncomplete);
      setPreviousGulaDate(carryover.prevDateLabel);
      setPreviousFinalPending(carryover.prevFinalPending);
      setPendingPreviousDate(carryover.pendingPrevDate);
      if (carryover.foundPrevGula && (!hasServerRecord || recordStatus === 'draft') && !hasEditedGulaKemarinRef.current) {
        setGulaKemarin(carryover.autoGulaKemarin);
      }
      if (res.changed && noticeSource) {
        setSaveMessage({
          text: `Stok Awal (SA) & ST Cabang ${targetBranch} otomatis disinkronkan dari pembaruan ${noticeSource}.`,
          type: 'info',
        });
      }
    },
    [fetchPreviousCarryover, hasServerRecord, recordStatus]
  );

  // Sync props if changed externally (e.g. from clicking edit or table row)
  useEffect(() => {
    if (initialDate && initialDate !== date) {
      setDate(initialDate);
    }
  }, [initialDate]);

  useEffect(() => {
    if (initialRecordId && initialRecordId !== recordId) {
      setRecordId(initialRecordId);
    }
  }, [initialRecordId]);

  // Trigger load on branch or date change
  useEffect(() => {
    loadDataForBranchAndDate(activeBranch, date);
    return () => {
      if (loadAbortRef.current) {
        loadAbortRef.current.abort();
      }
    };
  }, [activeBranch, date, loadDataForBranchAndDate]);

  // Automatically clear transient loadError by re-fetching when device reconnects online
  const prevOnlineRef = useRef<boolean>(isOnline);
  useEffect(() => {
    const justReconnected = !prevOnlineRef.current && isOnline;
    prevOnlineRef.current = isOnline;
    if (justReconnected && loadErrorRef.current && !hasUserEditedRef.current) {
      loadDataForBranchAndDate(activeBranch, date);
    }
  }, [isOnline, activeBranch, date, loadDataForBranchAndDate]);

  // Listen for real-time synchronization events from other devices (and ignore own-tab echoes)
  useEffect(() => {
    const isIncomingNewer = (incomingUpdatedAt?: string | null): boolean => {
      if (!incomingUpdatedAt) return false;
      const currentKnown =
        recordSaveCoordinator.getKnownUpdatedAt(activeKeyRef.current) || loadedUpdatedAtRef.current;
      if (!currentKnown) return true;
      const incomingMs = new Date(incomingUpdatedAt).getTime();
      const currentMs = new Date(currentKnown).getTime();
      if (Number.isNaN(incomingMs) || Number.isNaN(currentMs)) {
        return incomingUpdatedAt !== currentKnown;
      }
      return incomingMs > currentMs;
    };

    const handleSync = async (e: any) => {
      const detail = e.detail;
      if (!detail || detail.source === 'rekapan_reset' || detail.isInitialPoll) return;

      // Never treat our own tab's SSE/poll/sync echo as an external update or conflict
      if (detail.isSelf || recordSaveCoordinator.isSameTabEvent(detail)) {
        return;
      }

      const activeKey = activeKeyRef.current;
      const isSameDevice = Boolean(detail.isSameDevice || recordSaveCoordinator.isSameDeviceEvent(detail));

      if (detail.event === 'record_deleted') {
        const matchesSingle =
          detail.branch === activeBranch && (!detail.date || detail.date === date);
        const matchesList =
          Array.isArray(detail.deletedItems) &&
          detail.deletedItems.some(
            (item: any) =>
              (item.branch === 'All' || item.branch === activeBranch) &&
              (item.isReset || !item.date || item.date === date)
          );

        if (matchesSingle || matchesList) {
          if (localAutosaveTimerRef.current) {
            clearTimeout(localAutosaveTimerRef.current);
            localAutosaveTimerRef.current = null;
          }
          if (autosaveTimerRef.current) {
            clearTimeout(autosaveTimerRef.current);
            autosaveTimerRef.current = null;
          }
          if (followupAutosaveTimerRef.current) {
            clearTimeout(followupAutosaveTimerRef.current);
            followupAutosaveTimerRef.current = null;
          }
          isInitialLoadRef.current = true;
          hasUserEditedRef.current = false;
          recordSaveCoordinator.clearKnownUpdatedAt(activeKey);
          removeLocalDraft(activeBranch, date);
          removeRecordFromLocalCache(detail.deletedId, activeBranch, date);
          removeFromSyncQueue(detail.deletedId, activeBranch, date);
          await loadDataForBranchAndDate(activeBranch, date);
          setSaveMessage({
            text: `Rekapan Cabang ${activeBranch} tanggal ${formatDateIndo(date)} telah dihapus dari database server.`,
            type: 'info',
          });
          return;
        }

        const deletedPriorSingle =
          detail.branch === activeBranch && Boolean(detail.date && detail.date < date);
        const deletedPriorList =
          Array.isArray(detail.deletedItems) &&
          detail.deletedItems.some(
            (item: any) =>
              (item.branch === 'All' || item.branch === activeBranch) &&
              item.date &&
              item.date < date
          );
        if (deletedPriorSingle || deletedPriorList) {
          await reconcileCarryoverInPlace(activeBranch, date, detail.editedBy || 'penghapusan rekapan sebelumnya');
        }
        return;
      }

      if (detail.event === 'batch_sync') {
        if (!detail.branch || detail.branch === 'All' || detail.branch === activeBranch) {
          if (!hasUserEditedRef.current && !recordSaveCoordinator.isBusy(activeKey)) {
            if (localAutosaveTimerRef.current) {
              clearTimeout(localAutosaveTimerRef.current);
              localAutosaveTimerRef.current = null;
            }
            if (autosaveTimerRef.current) {
              clearTimeout(autosaveTimerRef.current);
              autosaveTimerRef.current = null;
            }
            isInitialLoadRef.current = true;
            removeLocalDraft(activeBranch, date);
            await loadDataForBranchAndDate(activeBranch, date);
          } else {
            await reconcileCarryoverInPlace(activeBranch, date, detail.editedBy || 'sinkronisasi offline');
          }
        }
        return;
      }

      if (detail.event === 'poll_update' && Array.isArray(detail.records)) {
        const branchRecords = detail.records.filter(
          (r: RekapRecord) => r && r.branch === activeBranch
        );
        if (branchRecords.length === 0) return;

        const sameDateRec = branchRecords.find((r: RekapRecord) => r.date === date);
        if (sameDateRec) {
          if (recordSaveCoordinator.isSameTabEvent({ record: sameDateRec })) {
            return;
          }
          const sameRecDevice = recordSaveCoordinator.isSameDeviceEvent({ record: sameDateRec });
          if (isIncomingNewer(sameDateRec.updatedAt)) {
            if (!hasUserEditedRef.current && !recordSaveCoordinator.isBusy(activeKey)) {
              await loadDataForBranchAndDate(activeBranch, date);
            } else if (sameRecDevice) {
              // Same browser session (another tab): keep updatedAt aligned without flagging external conflict
              loadedUpdatedAtRef.current = sameDateRec.updatedAt || loadedUpdatedAtRef.current;
              setLoadedUpdatedAt(sameDateRec.updatedAt || loadedUpdatedAtRef.current);
            } else {
              await reconcileCarryoverInPlace(
                activeBranch,
                date,
                detail.isInitialPoll ? undefined : sameDateRec.lastEditedBy || sameDateRec.createdBy
              );
            }
          }
          return;
        }

        if (branchRecords.some((r: RekapRecord) => r.date < date)) {
          await reconcileCarryoverInPlace(
            activeBranch,
            date,
            detail.isInitialPoll ? undefined : 'rekapan hari sebelumnya'
          );
        }
        return;
      }

      if (detail.branch === activeBranch && detail.date === date) {
        if (detail.event === 'record_updated' || detail.event === 'record_created') {
          if (!isIncomingNewer(detail.record?.updatedAt || detail.timestamp)) {
            return;
          }
          if (!hasUserEditedRef.current && !recordSaveCoordinator.isBusy(activeKey)) {
            await loadDataForBranchAndDate(activeBranch, date);
            if (!isSameDevice) {
              const editor = detail.editedBy || 'Pengguna lain';
              setSaveMessage({
                text: `Data rekapan Cabang ${activeBranch} tanggal ${formatDateIndo(date)} baru saja diperbarui oleh ${editor} dari perangkat lain.`,
                type: 'info',
              });
            }
          } else if (isSameDevice) {
            const incomingTs = detail.record?.updatedAt || detail.timestamp;
            if (incomingTs) {
              loadedUpdatedAtRef.current = incomingTs;
              setLoadedUpdatedAt(incomingTs);
              recordSaveCoordinator.setKnownUpdatedAt(activeKey, incomingTs);
            }
            setSaveMessage({
              text: `Tab lain pada perangkat ini baru menyimpan pembaruan rekapan tanggal ${formatDateIndo(date)}.`,
              type: 'info',
            });
          } else {
            const editor = detail.editedBy || 'Pengguna lain';
            await reconcileCarryoverInPlace(activeBranch, date, editor);
          }
        }
        return;
      }

      if (detail.branch === activeBranch && detail.date && detail.date < date) {
        if (detail.event === 'record_updated' || detail.event === 'record_created') {
          await reconcileCarryoverInPlace(activeBranch, date, detail.editedBy || 'rekapan hari sebelumnya');
        }
      }
    };

    const handleSyncTransfer = async (e: any) => {
      const detail = e?.detail;
      if (!detail || detail.isInitialPoll) return;
      const transfer = detail.transfer;
      const touchesActiveBranch =
        (transfer && (transfer.senderBranch === activeBranch || transfer.receiverBranch === activeBranch)) ||
        (Array.isArray(detail.transfers) &&
          detail.transfers.some(
            (t: any) => t && (t.senderBranch === activeBranch || t.receiverBranch === activeBranch)
          )) ||
        detail.branch === activeBranch ||
        detail.branch === 'All';
      if (!touchesActiveBranch) return;
      await reconcileCarryoverInPlace(activeBranch, date, 'mutasi transfer antar cabang');
    };

    // Instant cross-tab sync within the same browser session via BroadcastChannel
    const unsubscribeTabs = subscribeTabRecordUpdates((msg) => {
      if (msg.deviceId !== getClientDeviceId()) return;
      if (msg.branch !== activeBranch || (msg.date && msg.date !== date)) return;
      const activeKey = activeKeyRef.current;

      if (msg.type === 'record_deleted') {
        if (recordSaveCoordinator.isBusy(activeKey)) return;
        recordSaveCoordinator.clearKnownUpdatedAt(activeKey);
        loadDataForBranchAndDate(activeBranch, date);
        return;
      }

      if (msg.type === 'record_saved' && msg.record) {
        const incomingTs = msg.record.updatedAt;
        if (incomingTs) {
          recordSaveCoordinator.setKnownUpdatedAt(activeKey, incomingTs);
        }
        if (!hasUserEditedRef.current && !recordSaveCoordinator.isBusy(activeKey)) {
          loadDataForBranchAndDate(activeBranch, date);
        } else if (incomingTs && isIncomingNewer(incomingTs)) {
          loadedUpdatedAtRef.current = incomingTs;
          setLoadedUpdatedAt(incomingTs);
          setHasServerRecord(true);
          hasServerRecordRef.current = true;
          if (msg.record.id) {
            recordIdRef.current = msg.record.id;
            setRecordId(msg.record.id);
          }
          if (msg.record.status && msg.record.status !== 'draft') {
            recordStatusRef.current = msg.record.status;
            setRecordStatus(msg.record.status);
          }
          setSaveMessage({
            text: `Tab lain pada perangkat ini baru menyimpan pembaruan rekapan tanggal ${formatDateIndo(date)}.`,
            type: 'info',
          });
        }
      }
    });

    window.addEventListener('tehkota:sync-record', handleSync);
    window.addEventListener('tehkota:sync-transfer', handleSyncTransfer);
    return () => {
      unsubscribeTabs();
      window.removeEventListener('tehkota:sync-record', handleSync);
      window.removeEventListener('tehkota:sync-transfer', handleSyncTransfer);
    };
  }, [
    activeBranch,
    date,
    loadDataForBranchAndDate,
    reconcileCarryoverInPlace,
  ]);

  // Handle stock value changes
  const handleStockChange = (
    itemName: string,
    field: 'inQty' | 'outQty' | 'so',
    value: string | number | null
  ) => {
    markUserEdited();
    setStocks((prev) =>
      prev.map((item) => {
        if (item.name !== itemName) return item;

        const updated = { ...item };

        if (field === 'so') {
          if (value === '' || value === null || value === undefined) {
            updated.so = null;
          } else {
            const num = Number(value);
            updated.so = Number.isFinite(num) ? Math.max(0, num) : null;
          }
          return updated;
        }

        const safeVal = Math.max(0, Number(value) || 0);

        if (field === 'inQty') {
          updated.inQty = safeVal;
          updated.st = calculateStokAkhir(updated.sa, updated.inQty, updated.outQty);
        } else if (field === 'outQty') {
          updated.outQty = safeVal;
          updated.st = calculateStokAkhir(updated.sa, updated.inQty, updated.outQty);
        }

        return updated;
      })
    );
  };

  // Handle CUP Modal Save
  const handleSaveCupDetail = (detail: CupDetail) => {
    markUserEdited();
    setStocks((prev) =>
      prev.map((item) => {
        if (item.name !== 'CUP') return item;
        return {
          ...item,
          so: detail.calculatedSo,
          cupDetail: detail,
        };
      })
    );
  };

  // Handle Product SO Calculator Save (LEMON, LECI, PASSION, MELON, APEL, MANGGA, GRAPE)
  const handleSaveProductSoDetail = (productName: string, detail: ProductSoDetail) => {
    markUserEdited();
    setStocks((prev) =>
      prev.map((item) => {
        if (item.name !== productName) return item;
        return {
          ...item,
          so: detail.calculatedSo,
          soDetail: detail,
        };
      })
    );
  };

  // Expenses management
  const handleAddExpenseRow = () => {
    markUserEdited();
    setExpenses((prev) => [
      ...prev,
      { id: `exp_${Date.now()}_${Math.random().toString(36).substring(2, 5)}`, name: '', amount: 0 },
    ]);
  };

  const handleExpenseChange = (id: string, field: 'name' | 'amount', val: any) => {
    markUserEdited();
    setExpenses((prev) =>
      prev.map((exp) => {
        if (exp.id !== id) return exp;
        return {
          ...exp,
          [field]: field === 'amount' ? Math.max(0, Number(val) || 0) : val,
        };
      })
    );
  };

  const handleDeleteExpenseRow = (id: string) => {
    markUserEdited();
    setExpenses((prev) => prev.filter((exp) => exp.id !== id));
  };

  // Reset current form for revision (confirmed via in-app modal)
  const executeResetCurrentForm = async () => {
    setShowResetConfirm(false);
    const targetId = recordId || `rek_${activeBranch.toLowerCase()}_${date.replace(/-/g, '')}`;

    try {
      if (hasServerRecord || recordId) {
        if (!isOnline) {
          setSaveMessage({
            text: 'Gagal mereset: Penghapusan rekapan tersimpan memerlukan koneksi internet ke database server.',
            type: 'error',
          });
          return;
        }
        setSyncStatus('saving');
        const res = await apiFetch(`/api/records/${targetId}`, { method: 'DELETE' });
        const resJson = await res.json().catch(() => null);
        if (!res.ok || !resJson?.success) {
          if (res.status !== 404) {
            setSyncStatus('error');
            setSaveMessage({
              text: resJson?.error || 'Gagal menghapus rekapan dari database server.',
              type: 'error',
            });
            return;
          }
        }
      }

      if (localAutosaveTimerRef.current) {
        clearTimeout(localAutosaveTimerRef.current);
        localAutosaveTimerRef.current = null;
      }
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      if (followupAutosaveTimerRef.current) {
        clearTimeout(followupAutosaveTimerRef.current);
        followupAutosaveTimerRef.current = null;
      }
      isInitialLoadRef.current = true;
      const resetKey = getRecordKey(activeBranch, date);
      recordSaveCoordinator.clearKnownUpdatedAt(resetKey);
      removeLocalDraft(activeBranch, date);
      removeRecordFromLocalCache(targetId, activeBranch, date);
      removeFromSyncQueue(targetId, activeBranch, date);

      let prevStocksMap: Record<string, number> | undefined;
      let autoGulaKemarin = 0;
      let foundPrevGula = false;
      try {
        const prevRes = await apiFetch(`/api/records/previous-stock?branch=${activeBranch}&date=${date}`);
        if (prevRes.ok) {
          const prevData = await prevRes.json();
          if (prevData.stocks) prevStocksMap = prevData.stocks;
          if (prevData.gulaKemarin !== undefined) autoGulaKemarin = prevData.gulaKemarin;
          foundPrevGula = Boolean(prevData.hasPreviousGula);
        }
      } catch {
        // fallback
      }

      const freshRows = createInitialStockRows(prevStocksMap);
      setStocks(freshRows);
      setExpenses([]);
      setOmsetAkhir(0);
      setQris(0);
      setGulaAmbil(0);
      setGulaKemarin(autoGulaKemarin);
      setHasPreviousGula(foundPrevGula);
      setSisaGula(0);
      setGulaCair(0);
      setCatatanGrab('');
      setCatatanBarang('');
      setNotes('');
      recordIdRef.current = null;
      hasServerRecordRef.current = false;
      loadedUpdatedAtRef.current = null;
      recordStatusRef.current = 'draft';
      setRecordId(null);
      setHasServerRecord(false);
      setLoadedUpdatedAt(null);
      setRecordStatus('draft');
      setRevisionInfo(null);

      broadcastTabRecordUpdate({
        type: 'record_deleted',
        branch: activeBranch,
        date,
        deletedId: targetId,
        userId: user?.id,
      });

      window.dispatchEvent(
        new CustomEvent('tehkota:sync-record', {
          detail: { event: 'record_deleted', deletedId: targetId, branch: activeBranch, date, source: 'rekapan_reset', isSelf: true, isSameDevice: true },
        })
      );

      setSyncStatus('saved');
      setLastSavedTime(`${getJakartaTimeStr()} WIB`);
      setLoadError(null);
      hasUserEditedRef.current = false;
      setAutosaveState('idle');
      setAutosaveError(null);
      showSaveFeedback({
        text: `Rekapan tanggal ${formatDateIndo(date)} berhasil dihapus dari server dan siap diisi ulang.`,
        type: 'success',
      });
    } catch (err: any) {
      setSyncStatus('error');
      showSaveFeedback({
        text: 'Gagal mereset rekapan: ' + (err.message || 'Terjadi kesalahan'),
        type: 'error',
      });
    } finally {
      // Critical fix: always re-enable autosave & pagehide flush after reset completes
      setTimeout(() => {
        isInitialLoadRef.current = false;
      }, 0);
    }
  };

  // Helper to build a fresh save payload from current refs (never stale closures)
  const buildCurrentPayload = useCallback(
    (statusToSave: 'draft' | 'saved', isAutosave: boolean, forceOverwrite: boolean, clientMutationId: string) => {
      const snap = latestFormStateRef.current;
      const targetKey = getRecordKey(snap.branch, snap.date);
      const now = new Date();
      const timeStr = getJakartaTimeStr(now);
      const editorName =
        snap.userName || (snap.userRole === 'admin' ? 'Owner Teh Kota' : `Kasir ${snap.branch}`);
      const latestExpectedUpdatedAt =
        recordSaveCoordinator.getKnownUpdatedAt(targetKey) || loadedUpdatedAtRef.current || undefined;
      const payload: any = {
        id: recordIdRef.current || `rek_${snap.branch.toLowerCase()}_${snap.date.replace(/-/g, '')}`,
        branch: snap.branch,
        date: snap.date,
        timeStr,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        createdBy: snap.revisionCreatedBy || editorName,
        editorRole: snap.userRole,
        editorBranch: snap.userBranch,
        status: statusToSave,
        stocks: snap.stocks,
        expenses:
          statusToSave === 'draft'
            ? snap.expenses
            : inspectExpenses(snap.expenses).sanitizedForSave,
        totalOmset: snap.totalOmset,
        totalPengeluaran: snap.totalPengeluaran,
        qris: snap.qris,
        omsetAkhir: snap.omsetAkhir,
        gulaDetail: {
          gulaAmbil: snap.gulaAmbil,
          gulaKemarin: snap.gulaKemarin,
          sisaGula: snap.sisaGula,
          gulaCair: snap.gulaCair,
          habisGula: snap.habisGula,
        },
        catatanGrab: snap.catatanGrab,
        catatanBarang: snap.catatanBarang,
        notes: snap.notes,
        mode: hasServerRecordRef.current ? 'update' : 'create',
        expectedUpdatedAt: latestExpectedUpdatedAt,
        forceOverwrite,
        isAutosave,
        clientId: getClientTabId(),
        deviceId: getClientDeviceId(),
        clientMutationId,
      };
      return { payload, snap, targetKey, timeStr, nowIso: now.toISOString() };
    },
    []
  );

  const scheduleFollowupAutosaveRef = useRef<() => void>(() => {});

  // Unified serialized save task for both manual save and server autosave (strictly queued per branch+date)
  const executeSerializedSave = useCallback(
    async ({
      statusToSave,
      isAutosave,
      forceOverwrite = false,
      targetKey,
    }: {
      statusToSave: 'draft' | 'saved';
      isAutosave: boolean;
      forceOverwrite?: boolean;
      targetKey: string;
    }) => {
      return recordSaveCoordinator.runExclusive(targetKey, async () => {
        // Guard against stale queued autosave after switching record, finalizing, or already saving latest edits
        if (isAutosave) {
          if (activeKeyRef.current !== targetKey) return;
          if (isLoadingRecordRef.current || isInitialLoadRef.current || conflictModalRef.current) return;
          if (recordStatusRef.current !== 'draft') return;
          if (!hasUserEditedRef.current) return;
        }

        const mutationId = generateClientMutationId();
        recordSaveCoordinator.markOwnMutation(mutationId);
        const { payload, snap, timeStr, nowIso } = buildCurrentPayload(
          statusToSave,
          isAutosave,
          forceOverwrite,
          mutationId
        );
        const hadServerRecordBeforeSave = hasServerRecordRef.current;

        if (!isValidDateStr(snap.date)) {
          if (!isAutosave) {
            showSaveFeedback({
              text: 'Tanggal rekapan tidak valid atau kosong. Pilih tanggal terlebih dahulu.',
              type: 'error',
            });
          }
          return false;
        }

        if (loadErrorRef.current && !forceOverwrite) {
          if (!isAutosave) {
            showSaveFeedback({
              text: 'Data server sebelumnya gagal dimuat. Tekan "Coba Muat Ulang" terlebih dahulu agar data lama tidak tertimpa.',
              type: 'error',
            });
          }
          return false;
        }

        if (isAutosave && !hasMeaningfulDraftContent(payload)) {
          removeLocalDraft(snap.branch, snap.date);
          setAutosaveState('idle');
          return false;
        }

        const validationValid = statusToSave === 'draft' ? snap.gulaDraftValid : snap.gulaValid;
        const validationError = statusToSave === 'draft' ? snap.gulaDraftError : snap.gulaError;
        if (!validationValid) {
          if (isAutosave) {
            setAutosaveState('error');
            setAutosaveError(validationError || 'Input gula tidak valid');
          } else {
            showSaveFeedback({
              text: validationError || 'Angka perhitungan gula tidak valid.',
              type: 'error',
            });
            setSectionFilter('gula');
          }
          return false;
        }

        const versionAtSave = editVersionRef.current;
        activeInFlightVersionRef.current = versionAtSave;

        const draftStoredLocally = saveLocalDraft(snap.branch, snap.date, payload);
        if (!draftStoredLocally && !isAutosave) {
          showSaveFeedback({
            text: 'Peringatan: Memori lokal browser (localStorage) penuh. Pastikan tetap terhubung ke internet agar data masuk ke server.',
            type: 'error',
          });
        }

        if (!isOnlineRef.current || (typeof navigator !== 'undefined' && !navigator.onLine)) {
          saveRecordToLocal(payload);
          const queuedId = addToSyncQueue(payload);
          if (!queuedId) {
            setSyncStatus('error');
            setAutosaveState('error');
            setAutosaveError('Memori browser penuh & perangkat sedang offline');
            if (!isAutosave) {
              showSaveFeedback({
                text: 'Gagal menyimpan offline: Memori lokal browser penuh! Hubungkan internet dan coba Simpan lagi.',
                type: 'error',
              });
            }
            return false;
          }
          setSyncStatus('offline');
          setAutosaveState('offline');
          setAutosaveError(null);
          setLastSavedTime(`${timeStr} WIB`);
          if (!isAutosave) {
            showSaveFeedback({
              text:
                statusToSave === 'draft'
                  ? 'Draf HANYA tersimpan di HP (OFFLINE) — belum masuk ke server pusat. Akan dikirim otomatis saat Online.'
                  : 'Rekapan masuk antrean HP (OFFLINE) — belum masuk ke server pusat. Akan dikirim otomatis saat Online.',
              type: 'info',
            });
          }
          return true;
        }

        if (statusToSave === 'draft') {
          setAutosaveState('saving');
          setAutosaveError(null);
        }
        setSyncStatus('saving');

        try {
          const res = await apiFetch('/api/records', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const contentType = res.headers.get('content-type') || '';

          if (res.status === 409 && contentType.includes('application/json')) {
            const conflictData = await res.json();
            if (isAutosave && conflictData.conflictType === 'already_finalized') {
              await loadDataForBranchAndDate(snap.branch, snap.date);
              showSaveFeedback({
                text: 'Rekapan tanggal ini sudah berstatus FINAL di server.',
                type: 'info',
              });
              return false;
            }
            setSyncStatus('error');
            if (statusToSave === 'draft') {
              setAutosaveState('error');
              setAutosaveError('Konflik edit dari perangkat lain');
            }
            setConflictModal({
              conflictType: conflictData.conflictType || 'concurrent_edit',
              message: conflictData.error,
              serverRecord: conflictData.serverRecord,
              pendingStatus: statusToSave,
            });
            return false;
          }

          if (res.ok && contentType.includes('application/json')) {
            const resData = await res.json().catch(() => null);
            const savedRecord: RekapRecord | undefined = resData?.record;
            if (!resData || !savedRecord || typeof savedRecord !== 'object' || !savedRecord.id) {
              setSyncStatus('error');
              if (statusToSave === 'draft') {
                setAutosaveState('error');
                setAutosaveError('Respons server tidak lengkap (record kosong)');
              }
              if (!isAutosave) {
                showSaveFeedback({
                  text: 'Gagal memverifikasi penyimpanan: Server mengirim respons tidak lengkap (record kosong). Silakan coba simpan lagi.',
                  type: 'error',
                });
              }
              return false;
            }
            // Synchronously update authoritative server timestamp BEFORE releasing the mutex
            if (savedRecord.updatedAt) {
              recordSaveCoordinator.setKnownUpdatedAt(targetKey, savedRecord.updatedAt);
            }

            if (activeKeyRef.current === targetKey) {
              recordIdRef.current = savedRecord.id;
              hasServerRecordRef.current = true;
              loadedUpdatedAtRef.current = savedRecord.updatedAt || null;
              recordStatusRef.current = savedRecord.status || statusToSave;
              setRecordId(savedRecord.id);
              setRecordStatus(savedRecord.status || statusToSave);
              setHasServerRecord(true);
              setLoadedUpdatedAt(savedRecord.updatedAt || null);
              setConflictModal(null);
              setRevisionInfo({
                revisionCount: savedRecord.revisionCount,
                lastEditedBy: savedRecord.lastEditedBy,
                lastEditedAt: savedRecord.lastEditedAt,
                createdBy: savedRecord.createdBy,
              });
            }

            removeSyncQueueByMutationId(mutationId);
            removeSyncQueueIfNotNewer(snap.branch, snap.date, nowIso);
            saveRecordToLocal(savedRecord);

            if (statusToSave !== 'draft') {
              removeLocalDraft(snap.branch, snap.date);
              setClosedBySystemInfo(null);
              if (activeKeyRef.current === targetKey && Array.isArray(savedRecord?.expenses)) {
                setExpenses(savedRecord.expenses);
              }
            } else {
              saveLocalDraft(snap.branch, snap.date, savedRecord);
              const savedWib = `${getJakartaTimeStr().slice(0, 5)} WIB`;
              setAutosaveState('saved');
              setAutosaveTime(savedWib);
            }

            setSyncStatus('saved');
            setLastSavedTime(`${getJakartaTimeStr()} WIB`);

            broadcastTabRecordUpdate({
              type: 'record_saved',
              branch: snap.branch,
              date: snap.date,
              record: savedRecord,
              mutationId,
              userId: snap.userId,
            });

            if (editVersionRef.current === versionAtSave) {
              hasUserEditedRef.current = false;
            } else if (
              activeKeyRef.current === targetKey &&
              recordStatusRef.current === 'draft' &&
              isOnlineRef.current
            ) {
              // User kept typing while this save was in-flight: immediately queue a follow-up autosave using the brand-new updatedAt
              scheduleFollowupAutosaveRef.current();
            }

            if (!isAutosave) {
              const savedWibShort = getJakartaTimeStr().slice(0, 5);
              if (resData?.warning) {
                showSaveFeedback({
                  text: `${resData.warning} • ${savedWibShort} WIB`,
                  type: 'info',
                });
              } else {
                showSaveFeedback({
                  text:
                    statusToSave === 'draft'
                      ? `Draf tersimpan di SERVER pusat • ${savedWibShort} WIB`
                      : hadServerRecordBeforeSave
                      ? `Perubahan rekapan tersimpan di SERVER pusat • ${savedWibShort} WIB`
                      : `Rekapan berhasil disimpan di SERVER pusat • ${savedWibShort} WIB`,
                  type: 'success',
                });
              }
              if (statusToSave === 'saved' && onSavedSuccess) {
                setTimeout(onSavedSuccess, 800);
              }
            }
            return true;
          } else {
            let errorDetail = '';
            if (contentType.includes('application/json')) {
              const errorData = await res.json().catch(() => null);
              errorDetail = typeof errorData?.error === 'string' ? errorData.error.trim() : '';
            } else {
              const rawText = await res.text().catch(() => '');
              if (rawText && !/^\s*<(!doctype|html)/i.test(rawText)) {
                errorDetail = rawText.replace(/\s+/g, ' ').trim().slice(0, 140);
              } else if (res.ok) {
                errorDetail = 'Server mengembalikan halaman HTML bukan data API.';
              }
            }
            const statusLabel = `HTTP ${res.status}`;
            const formattedError = errorDetail
              ? `Gagal menyimpan (${statusLabel}): ${errorDetail}`
              : `Gagal menyimpan (${statusLabel}): Server menolak permintaan.`;

            if (res.status === 401 || isAutosave) {
              saveRecordToLocal(payload);
              addToSyncQueue(payload);
            }
            if (res.status === 401) {
              setSyncStatus('offline');
              if (statusToSave === 'draft') {
                setAutosaveState('offline');
                setAutosaveError(isAutosave ? 'Sesi kedaluwarsa, draf aman di antrean lokal' : null);
              }
              if (!isAutosave) {
                showSaveFeedback({
                  text: 'Sesi login kedaluwarsa (HTTP 401). Data disimpan aman di antrean lokal dan akan otomatis dikirim setelah login ulang.',
                  type: 'info',
                });
              }
              return false;
            }
            setSyncStatus('error');
            if (statusToSave === 'draft') {
              setAutosaveState('error');
              setAutosaveError(formattedError);
            }
            if (!isAutosave) {
              showSaveFeedback({
                text: formattedError,
                type: 'error',
              });
            }
            return false;
          }
        } catch (err: any) {
          saveRecordToLocal(payload);
          const queuedId = addToSyncQueue(payload);
          const offlineMode = typeof navigator !== 'undefined' && !navigator.onLine;
          const errMsg = typeof err?.message === 'string' && err.message.trim() ? err.message.trim() : '';
          const isNetworkError =
            offlineMode ||
            err?.name === 'TypeError' ||
            /fetch|network|timeout|abort/i.test(errMsg);
          setSyncStatus(offlineMode ? 'offline' : 'error');
          setAutosaveState(offlineMode ? 'offline' : 'error');
          setAutosaveError(
            offlineMode
              ? null
              : isNetworkError
              ? 'Koneksi terputus saat menyimpan'
              : `Kesalahan lokal: ${errMsg.slice(0, 100) || 'Error tidak diketahui'}`
          );
          setLastSavedTime(`${timeStr} WIB`);
          if (!isAutosave) {
            showSaveFeedback({
              text: queuedId
                ? isNetworkError
                  ? 'Koneksi ke server terganggu. Data sementara tersimpan di antrean HP (OFFLINE) dan belum masuk server.'
                  : `Gagal menyimpan (${errMsg.slice(0, 100) || 'kesalahan tak terduga'}). Data sementara diamankan di antrean lokal.`
                : 'Koneksi terputus DAN memori lokal browser penuh! Jangan tutup halaman ini, coba simpan lagi saat sinyal stabil.',
              type: queuedId ? 'info' : 'error',
            });
          }
          return false;
        }
      });
    },
    [buildCurrentPayload, loadDataForBranchAndDate, onSavedSuccess, setLastSavedTime, setSyncStatus, showSaveFeedback]
  );

  scheduleFollowupAutosaveRef.current = () => {
    if (followupAutosaveTimerRef.current) {
      clearTimeout(followupAutosaveTimerRef.current);
    }
    const targetKey = activeKeyRef.current;
    followupAutosaveTimerRef.current = setTimeout(() => {
      followupAutosaveTimerRef.current = null;
      if (
        activeKeyRef.current === targetKey &&
        hasUserEditedRef.current &&
        recordStatusRef.current === 'draft' &&
        !conflictModalRef.current
      ) {
        executeSerializedSave({
          statusToSave: 'draft',
          isAutosave: true,
          forceOverwrite: false,
          targetKey,
        });
      }
    }, 800);
  };

  // Save Record (Save as Draft or Save Final — strictly queued behind any in-flight autosave & guarded against double-click)
  const handleSaveRecord = async (statusToSave: 'draft' | 'saved' = 'saved', forceOverwrite = false) => {
    if (localAutosaveTimerRef.current) {
      clearTimeout(localAutosaveTimerRef.current);
      localAutosaveTimerRef.current = null;
    }
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    if (followupAutosaveTimerRef.current) {
      clearTimeout(followupAutosaveTimerRef.current);
      followupAutosaveTimerRef.current = null;
    }

    if (manualSaveInFlightRef.current && !forceOverwrite) {
      return;
    }

    if (loadErrorRef.current && !forceOverwrite) {
      showSaveFeedback({
        text: 'Data server sebelumnya gagal dimuat. Tekan "Coba Muat Ulang" terlebih dahulu agar data lama tidak tertimpa.',
        type: 'error',
      });
      return;
    }

    if (!isValidDateStr(latestFormStateRef.current.date)) {
      showSaveFeedback({
        text: 'Tanggal rekapan tidak valid atau kosong. Pilih tanggal terlebih dahulu.',
        type: 'error',
      });
      return;
    }

    const activeValidation = statusToSave === 'draft' ? gulaDraftValidation : gulaValidation;
    if (!activeValidation.valid) {
      showSaveFeedback({
        text: activeValidation.error || 'Angka perhitungan gula tidak valid.',
        type: 'error',
      });
      setSectionFilter('gula');
      return;
    }

    const targetKey = activeKeyRef.current;
    manualSaveInFlightRef.current = true;
    setIsSaving(true);
    try {
      await executeSerializedSave({
        statusToSave,
        isAutosave: false,
        forceOverwrite,
        targetKey,
      });
    } finally {
      manualSaveInFlightRef.current = false;
      setIsSaving(false);
    }
  };

  // Trigger pre-finalization checklist modal instead of blind 1-tap FINAL save
  const handleRequestSaveFinal = () => {
    if (isSaving || isLoadingRecord) return;
    if (saveChecklist.blockers.length > 0) {
      showSaveFeedback({ text: saveChecklist.blockers[0], type: 'error' });
      if (saveChecklist.targetSection) {
        setSectionFilter(saveChecklist.targetSection);
      }
      return;
    }
    setShowReviewModal(true);
  };

  // Fast Local Draft Save (500ms debounce) so browser refreshes/offline switches/load errors never lose edits
  useEffect(() => {
    if (isLoadingRecord || isInitialLoadRef.current || !hasUserEditedRef.current || conflictModal) {
      return;
    }
    if (recordStatus !== 'draft' || !isValidDateStr(date)) {
      return;
    }

    if (localAutosaveTimerRef.current) {
      clearTimeout(localAutosaveTimerRef.current);
    }

    localAutosaveTimerRef.current = setTimeout(() => {
      const snap = latestFormStateRef.current;
      const targetKey = getRecordKey(snap.branch, snap.date);
      const now = new Date();
      const timeStr = getJakartaTimeStr(now);
      const editorName =
        snap.userName || (snap.userRole === 'admin' ? 'Owner Teh Kota' : `Kasir ${snap.branch}`);
      const draftPayload: any = {
        id: recordIdRef.current || `rek_${snap.branch.toLowerCase()}_${snap.date.replace(/-/g, '')}`,
        branch: snap.branch,
        date: snap.date,
        timeStr,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        createdBy: snap.revisionCreatedBy || editorName,
        status: 'draft',
        stocks: snap.stocks,
        expenses: snap.expenses,
        totalOmset: snap.totalOmset,
        totalPengeluaran: snap.totalPengeluaran,
        qris: snap.qris,
        omsetAkhir: snap.omsetAkhir,
        gulaDetail: {
          gulaAmbil: snap.gulaAmbil,
          gulaKemarin: snap.gulaKemarin,
          sisaGula: snap.sisaGula,
          gulaCair: snap.gulaCair,
          habisGula: snap.habisGula,
        },
        catatanGrab: snap.catatanGrab,
        catatanBarang: snap.catatanBarang,
        notes: snap.notes,
        isAutosave: true,
        clientId: getClientTabId(),
        deviceId: getClientDeviceId(),
        expectedUpdatedAt:
          recordSaveCoordinator.getKnownUpdatedAt(targetKey) || loadedUpdatedAtRef.current || undefined,
      };

      if (!hasMeaningfulDraftContent(draftPayload)) {
        removeLocalDraft(snap.branch, snap.date);
        setAutosaveState('idle');
        return;
      }

      const savedOk = saveLocalDraft(snap.branch, snap.date, draftPayload);
      if (!savedOk) {
        setAutosaveState('error');
        setAutosaveError('Memori lokal browser penuh');
        return;
      }

      if (!snap.gulaDraftValid) {
        setAutosaveState('error');
        setAutosaveError(snap.gulaDraftError || 'Input gula tidak valid');
        return;
      }

      if (loadErrorRef.current) {
        return;
      }

      if (!isOnlineRef.current || (typeof navigator !== 'undefined' && !navigator.onLine)) {
        saveRecordToLocal(draftPayload);
        const qid = addToSyncQueue(draftPayload);
        setSyncStatus(qid ? 'offline' : 'error');
        setAutosaveState(qid ? 'offline' : 'error');
        setAutosaveError(qid ? null : 'Memori lokal penuh saat offline');
      }
    }, 500);

    return () => {
      if (localAutosaveTimerRef.current) clearTimeout(localAutosaveTimerRef.current);
    };
  }, [
    stocks,
    expenses,
    omsetAkhir,
    qris,
    notes,
    catatanGrab,
    catatanBarang,
    activeBranch,
    date,
    gulaAmbil,
    gulaKemarin,
    sisaGula,
    gulaCair,
    habisGula,
    isLoadingRecord,
    conflictModal,
    recordStatus,
    isOnline,
    totalOmset,
    totalPengeluaran,
    gulaDraftValidation.valid,
    gulaDraftValidation.error,
    setSyncStatus,
  ]);

  // Server-backed Draft Autosave (Debounced 5.5s, strictly serialized with manual saves via recordSaveCoordinator)
  useEffect(() => {
    if (isLoadingRecord || isInitialLoadRef.current || isSaving || !hasUserEditedRef.current || conflictModal || loadError) {
      return;
    }
    if (recordStatus !== 'draft' || !isValidDateStr(date)) {
      return;
    }

    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
    }

    const targetKey = activeKeyRef.current;

    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null;
      if (recordSaveCoordinator.isBusy(targetKey)) {
        // Another save for this record is currently in-flight; schedule follow-up instead of overlapping
        scheduleFollowupAutosaveRef.current();
        return;
      }
      executeSerializedSave({
        statusToSave: 'draft',
        isAutosave: true,
        forceOverwrite: false,
        targetKey,
      });
    }, 5500);

    return () => {
      if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    };
  }, [
    stocks,
    expenses,
    omsetAkhir,
    qris,
    notes,
    catatanGrab,
    catatanBarang,
    activeBranch,
    date,
    gulaAmbil,
    gulaKemarin,
    sisaGula,
    gulaCair,
    habisGula,
    isLoadingRecord,
    isSaving,
    conflictModal,
    loadError,
    recordStatus,
    isOnline,
    totalOmset,
    totalPengeluaran,
    gulaDraftValidation.valid,
    gulaDraftValidation.error,
    executeSerializedSave,
  ]);

  // Flush unsaved draft locally + keepalive request when tab hides / closes (never races an in-flight save)
  const latestFlushRef = useRef<() => void>(() => {});
  latestFlushRef.current = () => {
    if (
      isLoadingRecordRef.current ||
      isInitialLoadRef.current ||
      !hasUserEditedRef.current ||
      recordStatusRef.current !== 'draft' ||
      loadErrorRef.current
    ) {
      return;
    }
    const mutationId = generateClientMutationId();
    const { payload, snap, targetKey, nowIso } = buildCurrentPayload('draft', true, false, mutationId);
    if (!isValidDateStr(snap.date) || !hasMeaningfulDraftContent(payload) || !snap.gulaDraftValid) return;
    saveLocalDraft(snap.branch, snap.date, payload);

    // If a save is already in-flight for this record, only queue newer edits locally (never fire a competing POST)
    if (recordSaveCoordinator.isBusy(targetKey)) {
      if (editVersionRef.current > activeInFlightVersionRef.current) {
        addToSyncQueue(payload);
      }
      return;
    }

    addToSyncQueue(payload);
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      recordSaveCoordinator.markOwnMutation(mutationId);
      const versionAtFlush = editVersionRef.current;
      const compactStocks = snap.stocks.map((s) => ({
        name: s.name,
        category: s.category,
        unit: s.unit,
        sa: s.sa,
        inQty: s.inQty,
        outQty: s.outQty,
        st: s.st,
        so: s.so,
        ...(s.notes ? { notes: s.notes } : {}),
        ...(s.cupDetail ? { cupDetail: s.cupDetail } : {}),
        ...(s.soDetail ? { soDetail: s.soDetail } : {}),
      }));
      const compactExpenses = snap.expenses.map((e) => ({
        id: e.id,
        name: e.name,
        amount: e.amount,
      }));
      const networkPayload = {
        id: payload.id,
        branch: payload.branch,
        date: payload.date,
        updatedAt: payload.updatedAt,
        createdBy: payload.createdBy,
        status: payload.status,
        stocks: compactStocks,
        expenses: compactExpenses,
        totalOmset: payload.totalOmset,
        totalPengeluaran: payload.totalPengeluaran,
        qris: payload.qris,
        omsetAkhir: payload.omsetAkhir,
        gulaDetail: payload.gulaDetail,
        catatanGrab: payload.catatanGrab,
        catatanBarang: payload.catatanBarang,
        notes: payload.notes,
        isAutosave: true,
        clientId: payload.clientId,
        deviceId: payload.deviceId,
        clientMutationId: mutationId,
        ...(payload.expectedUpdatedAt ? { expectedUpdatedAt: payload.expectedUpdatedAt } : {}),
      };
      const serializedBody = JSON.stringify(networkPayload);
      const bodyBytes = typeof Blob !== 'undefined' ? new Blob([serializedBody]).size : serializedBody.length;
      const canUseKeepalive = bodyBytes <= 60 * 1024;
      try {
        fetch('/api/records', {
          method: 'POST',
          keepalive: canUseKeepalive,
          headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: serializedBody,
        })
          .then(async (res) => {
            if (!res.ok) return;
            const resData = await res.json().catch(() => null);
            removeSyncQueueByMutationId(mutationId);
            removeSyncQueueIfNotNewer(snap.branch, snap.date, nowIso);
            if (resData?.record) {
              if (resData.record.updatedAt) {
                recordSaveCoordinator.setKnownUpdatedAt(targetKey, resData.record.updatedAt);
              }
              if (activeKeyRef.current === targetKey) {
                recordIdRef.current = resData.record.id;
                hasServerRecordRef.current = true;
                loadedUpdatedAtRef.current = resData.record.updatedAt || null;
                setRecordId(resData.record.id);
                setHasServerRecord(true);
                setLoadedUpdatedAt(resData.record.updatedAt || null);
                if (editVersionRef.current === versionAtFlush) {
                  hasUserEditedRef.current = false;
                }
              }
              saveRecordToLocal(resData.record);
              saveLocalDraft(snap.branch, snap.date, resData.record);
              broadcastTabRecordUpdate({
                type: 'record_saved',
                branch: snap.branch,
                date: snap.date,
                record: resData.record,
                mutationId,
                userId: snap.userId,
              });
            }
          })
          .catch(() => null);
      } catch {
        // already in local sync queue
      }
    }
  };

  useEffect(() => {
    const onPageHide = () => latestFlushRef.current();
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (hasUserEditedRef.current || manualSaveInFlightRef.current || recordSaveCoordinator.isBusy(activeKeyRef.current)) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onBeforeUnload);

    const unregisterGuard = registerUnsavedGuard({
      id: 'rekapan_form',
      isDirty: () => hasUserEditedRef.current,
      isSaving: () => manualSaveInFlightRef.current || recordSaveCoordinator.isBusy(activeKeyRef.current),
      canSaveDraft: () => recordStatusRef.current === 'draft' && !loadErrorRef.current && isValidDateStr(latestFormStateRef.current.date),
      recordLabel: () => `Cabang ${latestFormStateRef.current.branch} (${formatDateIndo(latestFormStateRef.current.date)})`,
      saveDraftAndAllow: async () => {
        if (localAutosaveTimerRef.current) {
          clearTimeout(localAutosaveTimerRef.current);
          localAutosaveTimerRef.current = null;
        }
        if (autosaveTimerRef.current) {
          clearTimeout(autosaveTimerRef.current);
          autosaveTimerRef.current = null;
        }
        if (followupAutosaveTimerRef.current) {
          clearTimeout(followupAutosaveTimerRef.current);
          followupAutosaveTimerRef.current = null;
        }
        const ok = await executeSerializedSave({
          statusToSave: 'draft',
          isAutosave: false,
          forceOverwrite: false,
          targetKey: activeKeyRef.current,
        });
        return Boolean(ok);
      },
      discardChanges: () => {
        if (localAutosaveTimerRef.current) {
          clearTimeout(localAutosaveTimerRef.current);
          localAutosaveTimerRef.current = null;
        }
        if (autosaveTimerRef.current) {
          clearTimeout(autosaveTimerRef.current);
          autosaveTimerRef.current = null;
        }
        if (followupAutosaveTimerRef.current) {
          clearTimeout(followupAutosaveTimerRef.current);
          followupAutosaveTimerRef.current = null;
        }
        hasUserEditedRef.current = false;
      },
    });

    return () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onBeforeUnload);
      unregisterGuard();
      if (followupAutosaveTimerRef.current) {
        clearTimeout(followupAutosaveTimerRef.current);
      }
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, [executeSerializedSave]);

  // Filter stocks by category and search
  const filteredStocks = stocks.filter((item) => {
    const matchesCategory =
      activeCategory === 'Semua' ||
      (activeCategory === 'Bahan Pokok' && item.category === 'Perlengkapan / Bahan Pokok') ||
      (activeCategory === 'Yoghurt' && item.category === 'Yoghurt Series') ||
      (activeCategory === 'Tea' && item.category === 'Tea Series') ||
      (activeCategory === 'Coffee' && item.category === 'Coffee Series');

    const matchesSearch =
      searchQuery.trim() === '' || item.name.toLowerCase().includes(searchQuery.toLowerCase());

    return matchesCategory && matchesSearch;
  });

  const cupItem = stocks.find((s) => s.name === 'CUP');

  return (
    <div className="space-y-5 pb-32 md:pb-12">
      {/* Top Form Header Card: Branch, Date, Quick Buttons, Time */}
      <div className="bg-white rounded-2xl p-4 sm:p-5 border border-slate-200/90 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
          <div>
            <h2 className="text-lg sm:text-xl font-bold text-slate-900 flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-emerald-600" />
              <span>Input Rekapan Harian</span>
              <span className="text-xs font-semibold text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                Cabang {activeBranch}
              </span>
            </h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Kelola stok barang masuk, keluar, opname, dan pengeluaran harian
            </p>
          </div>

          {/* Quick Branch & Save Status info */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-slate-600">
              {recordStatus === 'draft' ? (
                <span className="text-amber-800 bg-amber-50 px-2 py-1 rounded-md font-bold border border-amber-200">
                  Status: Draf
                </span>
              ) : (
                <span className="text-emerald-800 bg-emerald-50 px-2 py-1 rounded-md font-bold border border-emerald-200">
                  Status: Final (Server)
                </span>
              )}
            </span>

            {closedBySystemInfo?.closedBySystem && (
              <span
                className="text-[11px] font-bold text-indigo-800 bg-indigo-50 px-2.5 py-1 rounded-md border border-indigo-200 inline-flex items-center gap-1"
                title={closedBySystemInfo.closingNote || 'Ditutup otomatis oleh sistem pada pukul 22.00 WIB'}
              >
                <Bot className="w-3.5 h-3.5" />
                <span>Auto-Close Sistem</span>
              </span>
            )}

            {/* Live Autosave Indicator Badge */}
            {recordStatus === 'draft' && autosaveState !== 'idle' && (
              <span
                className={`text-[11px] font-bold px-2.5 py-1 rounded-md border inline-flex items-center gap-1.5 ${
                  autosaveState === 'saving'
                    ? 'text-blue-800 bg-blue-50 border-blue-200'
                    : autosaveState === 'saved'
                    ? 'text-emerald-800 bg-emerald-50 border-emerald-200'
                    : autosaveState === 'offline'
                    ? 'text-amber-800 bg-amber-50 border-amber-200'
                    : 'text-rose-800 bg-rose-50 border-rose-200'
                }`}
                title={autosaveError || undefined}
              >
                {autosaveState === 'saving' ? (
                  <>
                    <RefreshCw className="w-3 h-3 animate-spin" />
                    <span>Menyimpan...</span>
                  </>
                ) : autosaveState === 'saved' ? (
                  <>
                    <CheckCircle2 className="w-3 h-3" />
                    <span>Tersimpan otomatis{autosaveTime ? ` • ${autosaveTime}` : ''}</span>
                  </>
                ) : autosaveState === 'offline' ? (
                  <>
                    <WifiOff className="w-3 h-3" />
                    <span>Offline • Disimpan lokal</span>
                  </>
                ) : (
                  <>
                    <AlertTriangle className="w-3 h-3 shrink-0" />
                    <span className="truncate max-w-[200px] sm:max-w-[260px]">
                      {autosaveError || 'Gagal menyimpan'}
                    </span>
                  </>
                )}
              </span>
            )}

            {/* Revision Badge if edited */}
            {revisionInfo && revisionInfo.revisionCount !== undefined && revisionInfo.revisionCount > 0 && (
              <span
                className="text-[11px] font-bold text-blue-800 bg-blue-50 px-2.5 py-1 rounded-md border border-blue-200"
                title={`Dibuat oleh: ${revisionInfo.createdBy || '-'}. Terakhir diedit oleh: ${revisionInfo.lastEditedBy || '-'} (${revisionInfo.lastEditedAt ? new Date(revisionInfo.lastEditedAt).toLocaleTimeString('id-ID') : '-'})`}
              >
                Revisi #{revisionInfo.revisionCount} ({revisionInfo.lastEditedBy || 'Editor'})
              </span>
            )}

            <button
              type="button"
              onClick={() =>
                requestProtectedAction('memuat ulang data server', () => {
                  loadDataForBranchAndDate(activeBranch, date);
                })
              }
              className="flex items-center gap-1 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 px-3 py-1.5 rounded-lg transition"
              title="Batalkan perubahan lokal & muat ulang data terbaru dari server"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Muat Ulang</span>
            </button>

            <button
              type="button"
              onClick={() => setShowResetConfirm(true)}
              className="flex items-center gap-1 text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 px-3 py-1.5 rounded-lg border border-rose-200 transition"
              title="Hapus / reset rekapan tanggal ini agar dapat diisi ulang"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>{recordStatus !== 'draft' ? 'Hapus / Reset' : 'Reset'}</span>
            </button>
            {recordStatus === 'draft' && (
              <button
                type="button"
                disabled={isSaving || isLoadingRecord}
                onClick={() => handleSaveRecord('draft')}
                className="text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 px-3 py-1.5 rounded-lg transition disabled:opacity-50"
                title="Simpan sebagai draf sekarang"
              >
                Simpan Draf
              </button>
            )}
            <button
              type="button"
              disabled={isSaving || isLoadingRecord}
              onClick={handleRequestSaveFinal}
              className="flex items-center gap-1.5 text-xs font-bold text-white bg-emerald-800 hover:bg-emerald-700 px-3.5 py-1.5 rounded-lg shadow-sm transition active:scale-95 disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{isSaving ? 'Menyimpan...' : hasServerRecord ? 'Simpan Perubahan' : 'Simpan Rekapan'}</span>
            </button>
          </div>
        </div>

        {/* Critical Server Load Error Banner (prevents blind overwrite of existing server record) */}
        {loadError && (
          <div className="p-3.5 rounded-xl text-xs bg-rose-50 text-rose-950 border border-rose-300 flex flex-col sm:flex-row sm:items-center justify-between gap-2 font-semibold">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{loadError}</span>
            </div>
            <button
              type="button"
              onClick={() => loadDataForBranchAndDate(activeBranch, date)}
              className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-bold text-[11px] shrink-0 self-start sm:self-auto"
            >
              Coba Muat Ulang
            </button>
          </div>
        )}

        {recordStatus !== 'draft' && hasServerRecord && (
          <div className="p-3 rounded-xl text-xs bg-emerald-50 text-emerald-950 border border-emerald-300 flex items-center gap-2 font-semibold">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span>
              Rekapan Cabang {activeBranch} tanggal {formatDateIndo(date)} berstatus FINAL. Perubahan atau penghapusan dapat dilakukan langsung sesuai akses cabang dan akan tercatat di riwayat audit.
            </span>
          </div>
        )}

        {/* Date Selector Strip with "Kemarin" & "Hari Ini" Buttons */}
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-center">
          <div className="sm:col-span-5 flex items-center gap-2">
            <div className="relative flex-1">
              <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                Pilih Tanggal Rekapan
              </label>
              <div className="relative">
                <input
                  type="date"
                  value={date}
                  onChange={(e) => {
                    const nextDate = e.target.value;
                    if (!isValidDateStr(nextDate) || nextDate === date) return;
                    requestProtectedAction(`berpindah ke tanggal ${formatDateIndo(nextDate)}`, () => {
                      setDate(nextDate);
                    });
                  }}
                  className="w-full pl-9 pr-3 py-2 text-xs sm:text-sm font-semibold rounded-xl border border-slate-300 focus:ring-2 focus:ring-emerald-600 focus:border-emerald-600 outline-none"
                />
                <Calendar className="w-4 h-4 text-slate-600 absolute left-3 top-2.5" />
              </div>
            </div>
            <div className="flex items-end gap-1.5 pt-4">
              <button
                type="button"
                onClick={() => {
                  const yest = getYesterdayDateStr();
                  if (date === yest) return;
                  requestProtectedAction(`berpindah ke tanggal kemarin (${formatDateIndo(yest)})`, () => {
                    setDate(yest);
                  });
                }}
                className={`px-3 py-2 rounded-xl text-xs font-bold border transition ${
                  date === getYesterdayDateStr()
                    ? 'bg-emerald-800 text-white border-emerald-800'
                    : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200'
                }`}
              >
                Kemarin
              </button>
              <button
                type="button"
                onClick={() => {
                  const tod = getTodayDateStr();
                  if (date === tod) return;
                  requestProtectedAction(`berpindah ke hari ini (${formatDateIndo(tod)})`, () => {
                    setDate(tod);
                  });
                }}
                className={`px-3 py-2 rounded-xl text-xs font-bold border transition ${
                  date === getTodayDateStr()
                    ? 'bg-emerald-800 text-white border-emerald-800'
                    : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200'
                }`}
              >
                Hari Ini
              </button>
            </div>
          </div>

          {/* Branch Selector for Admin */}
          <div className="sm:col-span-4">
            <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
              Cabang Operasional
            </label>
            <div className="grid grid-cols-2 gap-2">
              {(['Sompok', 'Suyudono'] as Branch[]).map((b) => (
                <button
                  key={b}
                  type="button"
                  disabled={user?.role !== 'admin' && user?.branch !== b}
                  onClick={() => {
                    if (b === activeBranch) return;
                    requestProtectedAction(`berpindah ke Cabang ${b}`, () => {
                      setActiveBranch(b);
                    });
                  }}
                  className={`py-2 px-3 rounded-xl text-xs font-bold border flex items-center justify-center gap-1.5 transition ${
                    activeBranch === b
                      ? 'bg-emerald-50 border-emerald-700 text-emerald-900 shadow-sm'
                      : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed'
                  }`}
                >
                  <span className={`w-2 h-2 rounded-full ${activeBranch === b ? 'bg-emerald-600' : 'bg-slate-300'}`} />
                  <span>Cabang {b}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Feedback & Last Saved Indicator */}
          <div className="sm:col-span-3 text-right">
            <div className="text-[11px] text-slate-600">
              Terakhir disimpan:
            </div>
            <div className="text-xs font-bold text-slate-800 tabular-nums">
              {lastSavedTime || 'Belum disimpan hari ini'}
            </div>
          </div>
        </div>

        {/* Pending Prior Final Warning Banner */}
        {previousFinalPending && pendingPreviousDate && (
          <div className="p-3 rounded-xl text-xs bg-amber-50 text-amber-950 border border-amber-300 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>
                Rekapan tanggal <strong>{formatDateIndo(pendingPreviousDate)}</strong> Cabang {activeBranch} masih berstatus <strong>DRAF</strong>. Saldo Awal (SA) dan Gula Kemarin sementara memakai rekapan final sebelumnya sampai draf tsb difinalisasi.
              </span>
            </div>
            <button
              type="button"
              onClick={() =>
                requestProtectedAction(`membuka draf ${pendingPreviousDate}`, () => {
                  setDate(pendingPreviousDate);
                })
              }
              className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold text-[11px] shrink-0 self-start sm:self-auto"
            >
              Buka Draf {pendingPreviousDate}
            </button>
          </div>
        )}

        {/* Informative Banner if saveMessage exists */}
        {saveMessage && (
          <div
            className={`p-3 rounded-xl text-xs flex items-center justify-between border ${
              saveMessage.type === 'success'
                ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
                : saveMessage.type === 'error'
                ? 'bg-rose-50 text-rose-900 border-rose-200'
                : 'bg-blue-50 text-blue-900 border-blue-200'
            }`}
          >
            <span>{saveMessage.text}</span>
            <button
              onClick={() => setSaveMessage(null)}
              className="text-slate-600 hover:text-slate-700 font-bold ml-2"
            >
              ✕
            </button>
          </div>
        )}
        {/* Quick Section Tabs (including dedicated Rekapan Gula focus) */}
        <div className="flex items-center gap-1.5 overflow-x-auto pt-2 border-t border-slate-100 custom-scrollbar">
          {[
            { id: 'all', label: 'Semua Bagian', badge: null as 'error' | 'warn' | null },
            {
              id: 'stok',
              label: 'Tabel Stok',
              badge: saveChecklist.negativeStockCount > 0 ? ('warn' as const) : null,
            },
            {
              id: 'pengeluaran',
              label: 'Pengeluaran',
              badge: saveChecklist.expenseIssuesCount > 0 ? ('warn' as const) : null,
            },
            {
              id: 'gula',
              label: 'Rekapan Gula',
              badge: !gulaValidation.valid
                ? ('error' as const)
                : gulaValidation.warning
                ? ('warn' as const)
                : null,
            },
            { id: 'keuangan', label: 'Keuangan Akhir', badge: null },
          ].map((sec) => (
            <button
              key={sec.id}
              type="button"
              onClick={() => setSectionFilter(sec.id as any)}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition inline-flex items-center gap-1.5 ${
                sectionFilter === sec.id
                  ? 'bg-emerald-800 text-white shadow-xs'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              <span>{sec.label}</span>
              {sec.badge && (
                <span
                  className={`w-2 h-2 rounded-full ${
                    sec.badge === 'error' ? 'bg-rose-500' : 'bg-amber-400'
                  }`}
                  title={sec.badge === 'error' ? 'Ada error yang harus diperbaiki' : 'Perlu diperiksa'}
                />
              )}
            </button>
          ))}
        </div>
      </div>

      {/* SECTION 1: TABEL REKAP STOK */}
      {(sectionFilter === 'all' || sectionFilter === 'stok') && (
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        {/* Table Toolbar: Category Tabs & Search */}
        <div className="p-4 border-b border-slate-100 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <span>Tabel Rekap Stok</span>
                <span className="text-xs font-semibold text-slate-600">
                  ({filteredStocks.length} dari {stocks.length} barang)
                </span>
              </h3>
              <p className="text-xs text-slate-600">
                Rumus: <code className="text-emerald-800 font-bold">ST = SA + IN - OUT</code>. Stok awal (SA) otomatis mengambil ST rekapan sebelumnya.
              </p>
            </div>

            {/* Quick Search */}
            <div className="relative w-full sm:w-64">
              <input
                type="text"
                placeholder="Cari nama barang..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-8 pr-3 py-1.5 text-xs rounded-xl border border-slate-300 focus:ring-2 focus:ring-emerald-600 outline-none"
              />
              <Search className="w-3.5 h-3.5 text-slate-600 absolute left-2.5 top-2.5" />
            </div>
          </div>

          {/* Category Filter Buttons */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 custom-scrollbar">
            {['Semua', 'Bahan Pokok', 'Yoghurt', 'Tea', 'Coffee'].map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setActiveCategory(cat)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition ${
                  activeCategory === cat
                    ? 'bg-emerald-800 text-white shadow-sm'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        {/* Special Highlight Banner for CUP */}
        {cupItem && (
          <div className="bg-emerald-50/70 border-b border-emerald-200 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-emerald-700 text-white flex items-center justify-center shrink-0">
                <Coffee className="w-4 h-4" />
              </div>
              <div>
                <div className="text-xs font-bold text-emerald-950">
                  Perhitungan Khusus CUP: 1 Slop = 50 Pcs
                </div>
                <div className="text-[11px] text-emerald-800">
                  {cupItem.cupDetail ? (
                    <span>
                      {cupItem.cupDetail.slop} Slop + {cupItem.cupDetail.pcs} Pcs = SO <strong>{cupItem.so} Pcs</strong>
                      {cupItem.cupDetail.rusakPcs > 0 && (
                        <span className="text-rose-700 font-bold ml-2">
                          (Rusak: {cupItem.cupDetail.rusakPcs} pcs)
                        </span>
                      )}
                    </span>
                  ) : (
                    <span>Klik tombol untuk menghitung SO CUP secara akurat</span>
                  )}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setIsCupModalOpen(true)}
              className="px-3.5 py-1.5 rounded-lg bg-emerald-800 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm transition active:scale-95 shrink-0"
            >
              Buka Hitung SO CUP
            </button>
          </div>
        )}

        {/* Horizontally scrollable responsive table */}
        <div className="overflow-x-auto custom-scrollbar">
          <table className="w-full text-left border-collapse min-w-[700px]">
            <thead>
              <tr className="bg-[#064e3b] text-white text-xs uppercase font-bold tracking-wider">
                <th className="py-3 px-4 sticky-col-left bg-[#064e3b] z-20 min-w-[180px]">
                  Barang
                </th>
                <th className="py-3 px-3 text-center w-20">Satuan</th>
                <th className="py-3 px-3 text-right w-24">
                  <span title="Stok Awal (diambil dari ST hari sebelumnya)">SA</span>
                </th>
                <th className="py-3 px-3 text-right w-28">
                  <span title="Barang Masuk">IN</span>
                </th>
                <th className="py-3 px-3 text-right w-28">
                  <span title="Barang Keluar">OUT</span>
                </th>
                <th className="py-3 px-3 text-right w-28 bg-[#047857]">
                  <span title="Stok Akhir = SA + IN - OUT">ST (Otomatis)</span>
                </th>
                <th className="py-3 px-3 text-right w-32 bg-[#065f46]">
                  <span title="Stok Opname (Fisik Aktual)">SO (Fisik)</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {filteredStocks.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-600">
                    Tidak ada barang yang cocok dengan pencarian "{searchQuery}"
                  </td>
                </tr>
              ) : (
                filteredStocks.map((row, idx) => {
                  const isCup = row.name === 'CUP';
                  const isProductSoCalc = isProductSoCalculatorItem(row.name);

                  return (
                    <tr
                      key={row.name}
                      className={`hover:bg-slate-50 transition ${
                        idx % 2 === 0 ? 'bg-white' : 'bg-slate-50/50'
                      }`}
                    >
                      {/* Frozen Barang Column */}
                      <td className="py-2.5 px-4 sticky-col-left bg-inherit font-semibold text-slate-900 border-r border-slate-100">
                        <div className="flex items-center justify-between gap-1.5">
                          <span>{row.name}</span>
                          {isCup && (
                            <button
                              type="button"
                              onClick={() => setIsCupModalOpen(true)}
                              className="text-[10px] text-emerald-700 bg-emerald-100/70 hover:bg-emerald-200 px-1.5 py-0.5 rounded font-bold"
                              title="Buka kalkulator CUP"
                            >
                              Slop/Pcs
                            </button>
                          )}
                          {isProductSoCalc && (
                            <button
                              type="button"
                              onClick={() => setActiveSoModalProduct(row.name)}
                              className="text-[10px] text-emerald-700 bg-emerald-100/70 hover:bg-emerald-200 px-1.5 py-0.5 rounded font-bold"
                              title={`Buka kalkulator SO ${row.name}`}
                            >
                              Eceran/Pcs
                            </button>
                          )}
                        </div>
                      </td>

                      {/* Satuan */}
                      <td className="py-2.5 px-3 text-center text-slate-600">
                        {row.unit}
                      </td>

                      {/* SA (Stok Awal) - Read-only from previous ST */}
                      <td className="py-2.5 px-3 text-right font-mono font-medium text-slate-700 tabular-nums">
                        {row.sa}
                      </td>

                      {/* IN (Editable) */}
                      <td className="py-2 px-2 text-right">
                        <input
                          type="number"
                          min="0"
                          step="1"
                          value={row.inQty === 0 ? '' : row.inQty}
                          onWheel={(e) => e.currentTarget.blur()}
                          onChange={(e) => handleStockChange(row.name, 'inQty', Number(e.target.value))}
                          placeholder="0"
                          className="w-full px-2 py-1.5 text-right font-mono font-semibold rounded-lg border border-slate-200 focus:ring-1 focus:ring-emerald-600 outline-none bg-white tabular-nums hover:border-slate-300"
                        />
                      </td>

                      {/* OUT (Editable) */}
                      <td className="py-2 px-2 text-right">
                        <input
                          type="number"
                          min="0"
                          step="1"
                          value={row.outQty === 0 ? '' : row.outQty}
                          onWheel={(e) => e.currentTarget.blur()}
                          onChange={(e) => handleStockChange(row.name, 'outQty', Number(e.target.value))}
                          placeholder="0"
                          className="w-full px-2 py-1.5 text-right font-mono font-semibold rounded-lg border border-slate-200 focus:ring-1 focus:ring-emerald-600 outline-none bg-white tabular-nums hover:border-slate-300"
                        />
                      </td>

                      {/* ST (Calculated: SA + IN - OUT) */}
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-emerald-800 bg-emerald-50/40 tabular-nums">
                        {row.st}
                      </td>

                      {/* SO (Manual, CUP calculated, or Product Eceran+PCS calculated) */}
                      <td className="py-2 px-2 text-right bg-emerald-50/20">
                        {isCup ? (
                          <div
                            onClick={() => setIsCupModalOpen(true)}
                            className="w-full px-2 py-1.5 text-right font-mono font-bold text-emerald-900 bg-emerald-100/60 hover:bg-emerald-200 rounded-lg cursor-pointer tabular-nums flex items-center justify-between"
                            title="Klik untuk mengisi/ubah rincian slop/pcs"
                          >
                            <span className="text-[10px] text-emerald-700 font-sans">
                              {row.so !== null && row.so !== undefined ? 'edit' : 'isi'}
                            </span>
                            <span>{row.so !== null && row.so !== undefined ? row.so : '-'}</span>
                          </div>
                        ) : isProductSoCalc ? (
                          <div
                            onClick={() => setActiveSoModalProduct(row.name)}
                            className="w-full px-2 py-1.5 text-right font-mono font-bold text-emerald-900 bg-emerald-100/60 hover:bg-emerald-200 rounded-lg cursor-pointer tabular-nums flex items-center justify-between"
                            title={`Klik untuk hitung SO ${row.name} (Eceran + PCS)`}
                          >
                            <span className="text-[10px] text-emerald-700 font-sans">
                              {row.so !== null && row.so !== undefined ? 'edit' : 'isi'}
                            </span>
                            <span>{row.so !== null && row.so !== undefined ? row.so : '-'}</span>
                          </div>
                        ) : (
                          <input
                            type="number"
                            min="0"
                            step="1"
                            value={row.so === null || row.so === undefined ? '' : row.so}
                            onWheel={(e) => e.currentTarget.blur()}
                            onChange={(e) => handleStockChange(row.name, 'so', e.target.value)}
                            placeholder="-"
                            className="w-full px-2 py-1.5 text-right font-mono font-semibold rounded-lg border border-emerald-200 focus:ring-1 focus:ring-emerald-600 outline-none bg-white tabular-nums hover:border-emerald-300 text-emerald-950"
                          />
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* SECTION 2: FORM PENGELUARAN */}
      {(sectionFilter === 'all' || sectionFilter === 'pengeluaran') && (
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 sm:p-5 space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
          <div>
            <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <span>Form Pengeluaran Operasional</span>
            </h3>
            <p className="text-xs text-slate-600">
              Catat pembelian es batu, kantong kresek, air galon, atau kebutuhan outlet lainnya.
            </p>
          </div>
          <button
            type="button"
            onClick={handleAddExpenseRow}
            className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-800 hover:bg-emerald-700 text-white text-xs font-bold shadow-sm transition active:scale-95"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Tambah Baris</span>
          </button>
        </div>

        {/* Expense Rows List */}
        <div className="space-y-2.5">
          {expenses.length === 0 ? (
            <div className="py-4 text-center text-xs text-slate-600 bg-slate-50 rounded-xl border border-dashed border-slate-200">
              Belum ada pengeluaran hari ini. Tekan "Tambah Baris" jika ada pengeluaran kasir.
            </div>
          ) : (
            expenses.map((item, index) => {
              const trimmedName = (item.name || '').trim();
              const isEmptyRow = !trimmedName && item.amount === 0;
              const isMissingName = !trimmedName && item.amount > 0;
              const isZeroAmount = Boolean(trimmedName) && item.amount === 0;
              return (
                <div
                  key={item.id}
                  className={`p-2.5 rounded-xl border space-y-1 ${
                    isMissingName || isZeroAmount
                      ? 'bg-amber-50/70 border-amber-300'
                      : 'bg-slate-50 border-slate-200/80'
                  }`}
                >
                  <div className="flex items-center gap-2.5">
                    <span className="text-xs font-bold text-slate-600 w-6 text-center">
                      #{index + 1}
                    </span>

                    <div className="flex-1">
                      <input
                        type="text"
                        value={item.name}
                        onChange={(e) => handleExpenseChange(item.id, 'name', e.target.value)}
                        placeholder="Contoh: Es Batu Kristal (3 sak)"
                        className="w-full px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-300 focus:ring-1 focus:ring-emerald-600 outline-none bg-white"
                      />
                    </div>

                    <div className="w-36 sm:w-44 relative">
                      <span className="absolute left-2.5 top-2 text-xs text-slate-600 font-bold">
                        Rp
                      </span>
                      <input
                        type="text"
                        inputMode="numeric"
                        value={item.amount === 0 ? '' : formatNumberId(item.amount)}
                        onChange={(e) => handleExpenseChange(item.id, 'amount', parseRupiahInput(e.target.value))}
                        placeholder="0"
                        className="w-full pl-8 pr-3 py-1.5 text-xs font-mono font-bold text-slate-800 rounded-lg border border-slate-300 focus:ring-1 focus:ring-emerald-600 outline-none bg-white text-right tabular-nums"
                      />
                    </div>

                    <button
                      type="button"
                      onClick={() => handleDeleteExpenseRow(item.id)}
                      className="p-1.5 text-rose-500 hover:text-rose-700 hover:bg-rose-50 rounded-lg transition"
                      title="Hapus baris pengeluaran ini"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                  {(isMissingName || isZeroAmount || isEmptyRow) && (
                    <p className="pl-8 text-[11px] font-semibold text-amber-800">
                      {isMissingName
                        ? 'Keterangan pengeluaran belum diisi.'
                        : isZeroAmount
                        ? 'Nominal pengeluaran masih Rp 0.'
                        : 'Baris kosong (akan dibersihkan otomatis saat Simpan Rekapan).'}
                    </p>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Total Pengeluaran Display */}
        <div className="flex items-center justify-between pt-3 border-t border-slate-100 bg-rose-50/50 p-3 rounded-xl border border-rose-100">
          <span className="text-xs font-bold text-rose-900">
            Total Pengeluaran (Otomatis):
          </span>
          <span className="text-base font-bold text-rose-700 font-mono tabular-nums">
            {formatRupiah(totalPengeluaran)}
          </span>
        </div>
      </div>
      )}

      {/* SECTION 3: REKAP & PERHITUNGAN GULA PASIR */}
      {(sectionFilter === 'all' || sectionFilter === 'gula') && (
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-100">
          <div>
            <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <Scale className="w-4 h-4 text-emerald-700" />
              <span>Rekapan Gula Pasir (KG)</span>
            </h3>
            <p className="text-xs text-slate-600">
              Rumus Otomatis: <code className="text-emerald-800 font-bold">Gula Habis = Ambil + Gula Kemarin - Sisa - Cair</code>
            </p>
          </div>
          <div className="bg-emerald-50 px-3 py-1.5 rounded-xl border border-emerald-200 text-xs font-bold text-emerald-900">
            Total Gula Habis: <span className="font-mono text-sm text-emerald-800">{habisGula} KG</span>
          </div>
        </div>

        {/* Sugar Validation Error / Warning */}
        {!gulaValidation.valid && gulaValidation.error && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-xs text-rose-900 flex items-start gap-2 font-semibold">
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <span>{gulaValidation.error}</span>
          </div>
        )}
        {gulaValidation.valid && gulaValidation.warning && (
          <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-xs text-amber-900 flex items-start gap-2 font-semibold">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <span>{gulaValidation.warning}</span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          {/* Gula Ambil */}
          <div className="bg-slate-50 p-3.5 rounded-xl border border-slate-200">
            <label className="block text-xs font-bold text-slate-700 mb-1">
              1. Ambil (KG)
            </label>
            <div className="relative">
              <DecimalKgInput
                value={gulaAmbil}
                onChangeValue={(val) => {
                  markUserEdited();
                  setGulaAmbil(val);
                }}
                placeholder="0"
                className="w-full pl-3 pr-10 py-2 text-sm font-mono font-bold text-slate-900 rounded-lg border border-slate-300 focus:ring-2 focus:ring-emerald-600 outline-none bg-white text-right tabular-nums"
              />
              <span className="absolute right-3 top-2.5 text-[11px] font-bold text-slate-500">KG</span>
            </div>
            <p className="text-[10px] text-slate-500 mt-1">
              Gula pasir baru diambil hari ini
            </p>
          </div>

          {/* Gula Kemarin */}
          <div className="bg-slate-50 p-3.5 rounded-xl border border-slate-200">
            <div className="flex items-center justify-between mb-1">
              <label className="block text-xs font-bold text-slate-700">
                2. Gula Kemarin (KG)
              </label>
              <span
                className={`text-[9px] font-bold px-1.5 py-0.5 rounded ${
                  hasPreviousGula
                    ? 'bg-emerald-100 text-emerald-800'
                    : 'bg-amber-100 text-amber-800'
                }`}
              >
                {hasPreviousGula
                  ? `Auto Sisa+Cair ${previousGulaDate || 'Kemarin'}`
                  : previousGulaIncomplete
                  ? `Gula ${previousGulaDate || 'Kemarin'} Belum Lengkap`
                  : 'Sisa Gula + Gula Cair'}
              </span>
            </div>
            <div className="relative">
              <DecimalKgInput
                value={gulaKemarin}
                onChangeValue={(val) => {
                  markUserEdited();
                  hasEditedGulaKemarinRef.current = true;
                  setGulaKemarin(val);
                }}
                placeholder="0"
                className="w-full pl-3 pr-10 py-2 text-sm font-mono font-bold text-slate-900 rounded-lg border border-slate-300 focus:ring-2 focus:ring-emerald-600 outline-none bg-white text-right tabular-nums"
              />
              <span className="absolute right-3 top-2.5 text-[11px] font-bold text-slate-500">KG</span>
            </div>
            <p className="text-[10px] text-slate-500 mt-1">
              Otomatis dari (Sisa Gula + Gula Cair) kemarin (bisa dikoreksi)
            </p>
          </div>

          {/* Sisa Gula */}
          <div className="bg-slate-50 p-3.5 rounded-xl border border-slate-200">
            <label className="block text-xs font-bold text-slate-700 mb-1">
              3. Sisa Gula Fisik (KG)
            </label>
            <div className="relative">
              <DecimalKgInput
                value={sisaGula}
                onChangeValue={(val) => {
                  markUserEdited();
                  setSisaGula(val);
                }}
                placeholder="0"
                className="w-full pl-3 pr-10 py-2 text-sm font-mono font-bold text-slate-900 rounded-lg border border-slate-300 focus:ring-2 focus:ring-emerald-600 outline-none bg-white text-right tabular-nums"
              />
              <span className="absolute right-3 top-2.5 text-[11px] font-bold text-slate-500">KG</span>
            </div>
            <p className="text-[10px] text-slate-500 mt-1">
              Digabung dg Gula Cair ke Gula Kemarin besok
            </p>
          </div>

          {/* Gula Cair */}
          <div className="bg-slate-50 p-3.5 rounded-xl border border-slate-200">
            <label className="block text-xs font-bold text-slate-700 mb-1">
              4. Gula Cair (KG)
            </label>
            <div className="relative">
              <DecimalKgInput
                value={gulaCair}
                onChangeValue={(val) => {
                  markUserEdited();
                  setGulaCair(val);
                }}
                placeholder="0"
                className="w-full pl-3 pr-10 py-2 text-sm font-mono font-bold text-slate-900 rounded-lg border border-slate-300 focus:ring-2 focus:ring-emerald-600 outline-none bg-white text-right tabular-nums"
              />
              <span className="absolute right-3 top-2.5 text-[11px] font-bold text-slate-500">KG</span>
            </div>
            <p className="text-[10px] text-slate-500 mt-1">
              Ikut diteruskan ke Gula Kemarin besok (KG)
            </p>
          </div>
        </div>

        {/* Calculation Result Breakdown Strip */}
        <div
          className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl border ${
            gulaValidation.valid
              ? 'bg-emerald-50/80 border-emerald-200'
              : 'bg-rose-50 border-rose-300'
          }`}
        >
          <div className="text-xs text-emerald-950">
            <span className="font-bold">Rincian Perhitungan:</span>{' '}
            <span className="font-mono">
              ({gulaAmbil} + {gulaKemarin}) - {sisaGula} - {gulaCair} ={' '}
              <strong className={gulaValidation.valid ? 'text-emerald-900 font-bold' : 'text-rose-700 font-bold'}>
                {habisGula} KG
              </strong>
            </span>
          </div>
          <div className="text-xs font-bold text-emerald-900 flex items-center gap-1.5">
            <span>Gula Habis:</span>
            <span
              className={`text-sm font-mono bg-white px-2.5 py-0.5 rounded-lg border shadow-2xs ${
                gulaValidation.valid
                  ? 'border-emerald-300 text-emerald-800'
                  : 'border-rose-400 text-rose-700'
              }`}
            >
              {habisGula} KG
            </span>
          </div>
        </div>
      </div>
      )}

      {/* SECTION 4: FORM KEUANGAN AKHIR */}
      {(sectionFilter === 'all' || sectionFilter === 'keuangan') && (
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4 sm:p-5 space-y-4">
        <div>
          <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <span>Form Perhitungan Keuangan Akhir</span>
          </h3>
          <p className="text-xs text-slate-600">
            Rumus Wajib: <code className="text-emerald-800 font-bold">OMZET KOTOR = PENGELUARAN + QRIS + OMZET BERSIH</code>
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          {/* Total Omset (Otomatis dari Pengeluaran + QRIS + Omzet Bersih) */}
          <div className="bg-slate-50 p-3.5 rounded-xl border border-slate-200">
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Total Omset (Kotor)
            </label>
            <div className="py-2 px-3 text-sm font-mono font-bold text-slate-900 bg-white rounded-lg border border-slate-300 text-right tabular-nums">
              {formatRupiah(totalOmset)}
            </div>
            <p className="text-[10px] text-slate-600 mt-1">
              Pengeluaran + QRIS + Omzet Bersih
            </p>
          </div>

          {/* Total Pengeluaran (Read-only Auto synced) */}
          <div className="bg-rose-50/40 p-3.5 rounded-xl border border-rose-200">
            <label className="block text-xs font-bold text-rose-800 mb-1">
              Total Pengeluaran (Otomatis)
            </label>
            <div className="py-2 px-3 text-sm font-mono font-bold text-rose-700 bg-white rounded-lg border border-rose-200 text-right tabular-nums">
              {formatRupiah(totalPengeluaran)}
            </div>
            <p className="text-[10px] text-rose-700 mt-1">
              Dihitung otomatis dari tabel pengeluaran
            </p>
          </div>

          {/* QRIS Input */}
          <div className="bg-blue-50/40 p-3.5 rounded-xl border border-blue-200">
            <label className="block text-xs font-bold text-blue-800 mb-1">
              QRIS (Non-Tunai)
            </label>
            <div className="relative">
              <span className="absolute left-3 top-2.5 text-xs text-blue-600 font-bold">
                Rp
              </span>
              <input
                type="text"
                inputMode="numeric"
                value={qris === 0 ? '' : formatNumberId(qris)}
                onChange={(e) => {
                  markUserEdited();
                  setQris(parseRupiahInput(e.target.value));
                }}
                placeholder="0"
                className="w-full pl-9 pr-3 py-2 text-sm font-mono font-bold text-blue-900 rounded-lg border border-blue-300 focus:ring-2 focus:ring-blue-600 outline-none bg-white text-right tabular-nums"
              />
            </div>
            <p className="text-[10px] text-blue-700 mt-1">
              Uang langsung masuk ke rekening QRIS
            </p>
          </div>

          {/* Omset Akhir (Setoran Bersih Input) */}
          <div className="bg-emerald-50 p-3.5 rounded-xl border-2 border-emerald-600 shadow-sm">
            <label className="block text-xs font-bold text-emerald-900 mb-1">
              Omset Akhir (Setoran Bersih)
            </label>
            <div className="relative">
              <span className="absolute left-3 top-2.5 text-xs text-emerald-700 font-bold">
                Rp
              </span>
              <input
                type="text"
                inputMode="numeric"
                value={omsetAkhir === 0 ? '' : formatNumberId(omsetAkhir)}
                onChange={(e) => {
                  markUserEdited();
                  setOmsetAkhir(parseRupiahInput(e.target.value));
                }}
                placeholder="0"
                className="w-full pl-9 pr-3 py-2 text-base sm:text-lg font-mono font-extrabold text-emerald-800 bg-white rounded-lg border border-emerald-300 focus:ring-2 focus:ring-emerald-600 outline-none text-right tabular-nums shadow-inner"
              />
            </div>
            <p className="text-[10px] text-emerald-800 font-semibold mt-1">
              Omzet setelah dikurangi pengeluaran
            </p>
          </div>
        </div>

        {/* Optional Operational Notes */}
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                CATATAN GO FOOD (Opsional)
              </label>
              <textarea
                rows={2}
                value={catatanGrab}
                onChange={(e) => {
                  markUserEdited();
                  setCatatanGrab(e.target.value);
                }}
                placeholder="Contoh: Grab 2 pesanan, ShopeeFood 1 pesanan."
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-300 focus:ring-1 focus:ring-emerald-600 outline-none bg-white"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                CATATAN BARANG (Opsional)
              </label>
              <textarea
                rows={2}
                value={catatanBarang}
                onChange={(e) => {
                  markUserEdited();
                  setCatatanBarang(e.target.value);
                }}
                placeholder="Contoh: Cup kurang 2 slop, gula 1 karung, plastik belum datang."
                className="w-full px-3 py-2 text-xs rounded-xl border border-slate-300 focus:ring-1 focus:ring-emerald-600 outline-none bg-white"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Catatan Tambahan Kasir / Outlet (Opsional)
            </label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => {
                markUserEdited();
                setNotes(e.target.value);
              }}
              placeholder="Catatan tambahan umum shift, kondisi mesin sealer, atau keterangan lainnya..."
              className="w-full px-3 py-2 text-xs rounded-xl border border-slate-300 focus:ring-1 focus:ring-emerald-600 outline-none"
            />
          </div>
        </div>
      </div>
      )}

      {/* Floating Bottom Sticky Action Bar */}
      <div className="fixed bottom-16 md:bottom-0 left-0 right-0 z-30 bg-white/95 backdrop-blur-md border-t border-slate-200 p-3 sm:px-6 shadow-xl">
        <div className="max-w-7xl mx-auto flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div>
              <span className="text-[10px] font-bold text-slate-600 uppercase block">
                Omset Bersih
              </span>
              <span className="text-base sm:text-lg font-extrabold text-emerald-800 font-mono tabular-nums leading-none">
                {formatRupiah(omsetAkhir)}
              </span>
            </div>
            <div className="hidden sm:block text-xs text-slate-600 pl-3 border-l border-slate-200">
              <div>
                Gula Habis: <strong className="font-mono text-emerald-800">{habisGula} KG</strong> •{' '}
                <span
                  className={`font-bold ${
                    autosaveState === 'saving' || syncStatus === 'saving'
                      ? 'text-blue-700'
                      : autosaveState === 'error' || syncStatus === 'error'
                      ? 'text-rose-700'
                      : autosaveState === 'offline' || syncStatus === 'offline'
                      ? 'text-amber-700'
                      : 'text-emerald-700'
                  }`}
                >
                  {autosaveState === 'saving' || syncStatus === 'saving'
                    ? 'Menyimpan...'
                    : autosaveState === 'error' || syncStatus === 'error'
                    ? 'Gagal menyimpan'
                    : autosaveState === 'offline' || syncStatus === 'offline'
                    ? 'Offline • Tersimpan lokal'
                    : autosaveState === 'saved' && recordStatus === 'draft'
                    ? 'Tersimpan otomatis'
                    : syncStatus === 'saved'
                    ? 'Tersimpan di Server'
                    : 'Online'}
                </span>
              </div>
              {lastSavedTime && (
                <div className="text-[10px] text-slate-500">Terakhir diperbarui: {lastSavedTime}</div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            {recordStatus === 'draft' && (
              <button
                type="button"
                disabled={isSaving || isLoadingRecord}
                onClick={() => handleSaveRecord('draft')}
                className="px-3 sm:px-4 py-2.5 rounded-xl border border-slate-300 hover:bg-slate-100 text-slate-700 text-xs font-bold transition disabled:opacity-50"
              >
                Simpan Draf
              </button>
            )}
            <button
              type="button"
              disabled={isSaving || isLoadingRecord}
              onClick={handleRequestSaveFinal}
              className="flex items-center gap-2 px-4 sm:px-6 py-2.5 rounded-xl bg-[#064e3b] hover:bg-[#047857] text-white text-xs sm:text-sm font-bold shadow-md hover:shadow-lg transition active:scale-95 disabled:opacity-50"
            >
              <Save className="w-4 h-4" />
              <span>{isSaving ? 'Sedang menyimpan...' : hasServerRecord ? 'Simpan Perubahan' : 'Simpan Rekapan'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Floating Feedback Toast (always visible right above the sticky bottom action bar) */}
      {floatingToast && (
        <div className="fixed bottom-36 md:bottom-20 left-3 right-3 sm:left-auto sm:right-6 sm:max-w-md z-40">
          <div
            className={`p-3 rounded-xl border shadow-xl text-xs font-bold flex items-start justify-between gap-2.5 ${
              floatingToast.type === 'success'
                ? 'bg-emerald-900 text-white border-emerald-700'
                : floatingToast.type === 'error'
                ? 'bg-rose-700 text-white border-rose-500'
                : 'bg-slate-900 text-white border-slate-700'
            }`}
          >
            <div className="flex items-start gap-2 leading-relaxed">
              {floatingToast.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-300 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
              )}
              <span>{floatingToast.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setFloatingToast(null)}
              className="text-white/80 hover:text-white px-1 font-bold shrink-0"
              aria-label="Tutup pemberitahuan"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {/* Pre-Finalization Review Modal (Anti-Human-Error Check) */}
      {showReviewModal && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-md bg-white rounded-2xl p-5 shadow-2xl border border-slate-200 space-y-4 max-h-[90vh] overflow-y-auto">
            <div>
              <h3 className="text-base font-bold text-slate-900">
                {saveChecklist.summary.isFinalUpdate
                  ? 'Konfirmasi Simpan Perubahan Rekapan'
                  : 'Periksa Ringkasan Sebelum Simpan FINAL'}
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Cabang <strong>{saveChecklist.summary.branch}</strong> •{' '}
                <strong
                  className={
                    saveChecklist.summary.isToday ? 'text-emerald-800' : 'text-amber-700 underline'
                  }
                >
                  {saveChecklist.summary.dateLabel}
                </strong>
                {!saveChecklist.summary.isToday && (
                  <span className="ml-1.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">
                    Bukan Hari Ini
                  </span>
                )}
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2 text-xs bg-slate-50 p-3 rounded-xl border border-slate-200">
              <div>
                <span className="text-[10px] text-slate-500 uppercase font-bold block">Omset Kotor</span>
                <span className="font-mono font-bold text-slate-900 tabular-nums">
                  {formatRupiah(saveChecklist.summary.totalOmset)}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-slate-500 uppercase font-bold block">Pengeluaran</span>
                <span className="font-mono font-bold text-rose-700 tabular-nums">
                  {formatRupiah(saveChecklist.summary.totalPengeluaran)}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-slate-500 uppercase font-bold block">QRIS</span>
                <span className="font-mono font-bold text-blue-800 tabular-nums">
                  {formatRupiah(saveChecklist.summary.qris)}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-slate-500 uppercase font-bold block">Omset Bersih</span>
                <span className="font-mono font-extrabold text-emerald-800 tabular-nums">
                  {formatRupiah(saveChecklist.summary.omsetAkhir)}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-slate-500 uppercase font-bold block">Gula Habis</span>
                <span className="font-mono font-bold text-slate-900 tabular-nums">
                  {saveChecklist.summary.habisGula} KG
                </span>
              </div>
              <div>
                <span className="text-[10px] text-slate-500 uppercase font-bold block">SO Fisik Terisi</span>
                <span className="font-mono font-bold text-slate-900 tabular-nums">
                  {saveChecklist.summary.filledSoCount} / {saveChecklist.summary.totalStockCount} barang
                </span>
              </div>
            </div>

            {saveChecklist.warnings.length > 0 && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 space-y-1.5">
                <div className="text-xs font-bold text-amber-900 flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                  <span>Perlu Diperiksa ({saveChecklist.warnings.length}):</span>
                </div>
                <ul className="list-disc pl-4 space-y-1 text-[11px] text-amber-950 leading-relaxed">
                  {saveChecklist.warnings.map((w, idx) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowReviewModal(false)}
                className="flex-1 py-2.5 px-3 rounded-xl border border-slate-300 text-slate-700 hover:bg-slate-50 text-xs font-bold"
              >
                Periksa Lagi
              </button>
              <button
                type="button"
                disabled={isSaving}
                onClick={() => {
                  setShowReviewModal(false);
                  handleSaveRecord('saved');
                }}
                className="flex-1 py-2.5 px-3 rounded-xl bg-[#064e3b] hover:bg-[#047857] text-white text-xs font-bold shadow-md disabled:opacity-50"
              >
                {saveChecklist.summary.isFinalUpdate ? 'Ya, Simpan Perubahan' : 'Ya, Simpan Rekapan'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CUP Special Calculation Modal */}
      {isCupModalOpen && (
        <CupModal
          initialDetail={cupItem?.cupDetail}
          onSave={handleSaveCupDetail}
          onClose={() => setIsCupModalOpen(false)}
        />
      )}

      {/* Product SO Calculator Modal (LEMON, LECI, PASSION, MELON, APEL, MANGGA, GRAPE) */}
      {activeSoModalProduct && (
        <ProductSoModal
          key={activeSoModalProduct}
          productName={activeSoModalProduct}
          unit={stocks.find((s) => s.name === activeSoModalProduct)?.unit || 'porsi'}
          initialDetail={stocks.find((s) => s.name === activeSoModalProduct)?.soDetail}
          onSave={(detail) => handleSaveProductSoDetail(activeSoModalProduct, detail)}
          onClose={() => setActiveSoModalProduct(null)}
        />
      )}

      {/* In-app Reset Confirmation Modal */}
      {showResetConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-sm bg-white rounded-2xl p-5 shadow-2xl text-center space-y-3">
            <div className="w-11 h-11 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <h3 className="text-base font-bold text-slate-900">
              Reset Rekapan Tanggal {date}?
            </h3>
            <p className="text-xs text-slate-600">
              Isian rekapan Cabang <strong>{activeBranch}</strong> tanggal <strong>{formatDateIndo(date)}</strong> akan dikosongkan kembali. Jika sudah tersimpan di server, rekapan lama untuk tanggal ini akan dihapus.
            </p>
            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowResetConfirm(false)}
                className="flex-1 py-2 text-xs font-semibold rounded-xl border border-slate-300 text-slate-700 hover:bg-slate-50"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={executeResetCurrentForm}
                className="flex-1 py-2 text-xs font-bold rounded-xl bg-rose-600 text-white hover:bg-rose-700"
              >
                Ya, Reset Sekarang
              </button>
            </div>
          </div>
        </div>
      )}

      {/* HTTP 409 Conflict / Duplicate Date Resolution Modal */}
      {conflictModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-md bg-white rounded-2xl p-5 shadow-2xl space-y-3 border border-amber-300">
            <div className="flex items-center gap-2.5 text-amber-800">
              <div className="w-10 h-10 rounded-full bg-amber-100 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  {conflictModal.conflictType === 'duplicate_date'
                    ? 'Data Rekapan Tanggal Ini Sudah Ada'
                    : 'Konflik Edit Multi-Perangkat Terdeteksi'}
                </h3>
                <p className="text-[11px] text-amber-800">
                  Cabang {activeBranch} • {date}
                </p>
              </div>
            </div>

            <p className="text-xs text-slate-700 bg-amber-50 p-3 rounded-xl border border-amber-200 leading-relaxed">
              {conflictModal.message}
            </p>

            <div className="text-[11px] text-slate-600 space-y-1">
              <div>
                Data di server saat ini: Omset <strong>{formatRupiah(calculateOmsetKotor(conflictModal.serverRecord.totalPengeluaran || 0, conflictModal.serverRecord.qris || 0, conflictModal.serverRecord.omsetAkhir || 0))}</strong> • Diperbarui oleh <strong>{conflictModal.serverRecord.lastEditedBy || conflictModal.serverRecord.createdBy}</strong>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setConflictModal(null);
                  loadDataForBranchAndDate(activeBranch, date);
                }}
                className="flex-1 py-2.5 px-3 rounded-xl border border-emerald-700 bg-emerald-50 text-emerald-900 text-xs font-bold hover:bg-emerald-100"
              >
                {conflictModal.serverRecord.status !== 'draft'
                  ? 'Muat Data Final Server'
                  : 'Muat Data Terbaru Server'}
              </button>
              {(conflictModal.serverRecord.status === 'draft' || conflictModal.pendingStatus !== 'draft') && (
                <button
                  type="button"
                  onClick={() => handleSaveRecord(conflictModal.pendingStatus, true)}
                  className="flex-1 py-2.5 px-3 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold"
                >
                  Timpa dengan Data Saya
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => setConflictModal(null)}
              className="w-full py-1.5 text-[11px] font-semibold text-slate-500 hover:text-slate-800"
            >
              Tutup
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
