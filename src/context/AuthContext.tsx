import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { Branch, User } from '../types';
import {
  clearBranchCacheAndQueue,
  getSyncQueue,
  removeFromSyncQueue,
  removeLocalDraft,
  removeRecordFromLocalCache,
  removeSyncQueueIds,
  saveRecordToLocal,
  setCachedRecords,
} from '../utils/storage';
import { apiFetch } from '../utils/api';
import { getJakartaTimeStr } from '../utils/calculations';
import { getRecordKey, recordSaveCoordinator } from '../utils/saveCoordinator';

export type CentralSyncStatus = 'connected' | 'saving' | 'saved' | 'offline' | 'error';

export interface StorageHealthInfo {
  mode: 'postgresql' | 'file' | string;
  persistentCloud: boolean;
  ephemeralWarning?: boolean;
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  activeBranch: Branch;
  setActiveBranch: (branch: Branch) => void;
  login: (username: string, password: string, branch?: Branch) => Promise<{ success: boolean; error?: string }>;
  quickLogin: (branch: Branch) => Promise<{ success: boolean; error?: string }>;
  logout: () => void;
  isOnline: boolean;
  syncStatus: CentralSyncStatus;
  setSyncStatus: (status: CentralSyncStatus) => void;
  lastSavedTime: string | null;
  setLastSavedTime: (time: string) => void;
  syncNotice: string | null;
  setSyncNotice: (notice: string | null) => void;
  storageHealth: StorageHealthInfo | null;
  triggerSync: () => Promise<number>;
  refreshCentralData: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const TOKEN_KEY = 'tehkota_auth_token';
const USER_KEY = 'tehkota_auth_user';
const BRANCH_KEY = 'tehkota_active_branch';

const SYNC_MODE_KEY = 'tehkota_sync_mode';
const IDLE_POLL_INTERVAL_MS = 35_000;
const FOCUS_COOLDOWN_MS = 15_000;

function readInitialSseUnsupported(): boolean {
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem(SYNC_MODE_KEY) === 'polling_only') {
      return true;
    }
    if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(SYNC_MODE_KEY) === 'polling_only') {
      return true;
    }
  } catch {
    // ignore storage access errors
  }
  return false;
}

function persistPollingOnlyMode(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SYNC_MODE_KEY, 'polling_only');
    }
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(SYNC_MODE_KEY, 'polling_only');
    }
  } catch {
    // ignore storage access errors
  }
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem(TOKEN_KEY));
  const [user, setUser] = useState<User | null>(() => {
    const raw = localStorage.getItem(USER_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed.name === 'Kasir' && parsed.branch && parsed.branch !== 'All') {
        parsed.name = `Kasir ${parsed.branch}`;
        localStorage.setItem(USER_KEY, JSON.stringify(parsed));
      }
      return parsed;
    } catch {
      return null;
    }
  });
  const [activeBranch, setActiveBranchState] = useState<Branch>(() => {
    const saved = localStorage.getItem(BRANCH_KEY);
    return (saved as Branch) || 'Sompok';
  });

  const [isOnline, setIsOnline] = useState<boolean>(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const [syncStatus, setSyncStatus] = useState<CentralSyncStatus>('connected');
  const [lastSavedTime, setLastSavedTime] = useState<string | null>(() => `${getJakartaTimeStr()} WIB`);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [storageHealth, setStorageHealth] = useState<StorageHealthInfo | null>(null);
  const lastSyncTimestampRef = useRef<string | null>(null);
  const isPollingRef = useRef<boolean>(false);
  const isTriggeringSyncRef = useRef<boolean>(false);
  const tokenRef = useRef<string | null>(token);
  const userRef = useRef<User | null>(user);
  const pollFailCountRef = useRef<number>(0);
  const nextPollAllowedAtRef = useRef<number>(0);
  const lastFocusPollAtRef = useRef<number>(0);
  const queueFailCountRef = useRef<number>(0);
  const nextQueueRetryAtRef = useRef<number>(0);
  const queueAutoPausedRef = useRef<boolean>(false);
  const busyRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skippedInitialAuthMeRef = useRef<boolean>(false);
  const skipImmediatePollOnLoginRef = useRef<boolean>(false);
  const sseUnsupportedRef = useRef<boolean>(readInitialSseUnsupported());
  const pollNowRef = useRef<((forceFull?: boolean) => Promise<void>) | null>(null);

  tokenRef.current = token;
  userRef.current = user;

  // Check backend storage health & SSE capability only when authenticated and not already loaded from login/me
  useEffect(() => {
    if (!isOnline || !token) return;
    if (storageHealth) return;
    apiFetch('/api/health')
      .then(async (res) => {
        if (res.ok) {
          const data = await res.json().catch(() => null);
          if (data?.storage) {
            setStorageHealth(data.storage);
          }
          if (data?.syncMode === 'polling_only') {
            sseUnsupportedRef.current = true;
            persistPollingOnlyMode();
          }
        }
      })
      .catch(() => {});
  }, [isOnline, token, storageHealth]);

  // Validate session on boot if token exists (skip redundant call right after login/quickLogin; branchPreparation also verifies)
  useEffect(() => {
    if (!token || !isOnline) return;
    if (skippedInitialAuthMeRef.current) {
      skippedInitialAuthMeRef.current = false;
      return;
    }
    apiFetch('/api/auth/me')
      .then(async (res) => {
        if (res.status === 401) {
          handleSessionExpired();
        } else if (res.ok) {
          const json = await res.json().catch(() => null);
          if (json?.storage) {
            setStorageHealth(json.storage);
          }
          if (json?.syncMode === 'polling_only') {
            sseUnsupportedRef.current = true;
            persistPollingOnlyMode();
          }
          if (json?.user) {
            setUser(json.user);
            localStorage.setItem(USER_KEY, JSON.stringify(json.user));
          }
        }
      })
      .catch(() => {});
  }, [token, isOnline]);

  // SSE EventSource & Smart 35s Polling setup (skips SSE cleanly on polling_only / Cloudflare Workers)
  useEffect(() => {
    if (!user || !token) return;

    let eventSource: EventSource | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let sseFailCount = 0;
    let disposed = false;

    const pollUpdates = async (forceFull = false) => {
      if (!isOnline || !token || disposed || isPollingRef.current) return;
      if (!forceFull && Date.now() < nextPollAllowedAtRef.current) return;
      isPollingRef.current = true;
      try {
        // Owner always monitors All branches so Sompok & Suyudono updates arrive in real time
        const pollBranch = user.role === 'admin' ? 'All' : user.branch;
        const sinceParam = !forceFull && lastSyncTimestampRef.current
          ? `&since=${encodeURIComponent(lastSyncTimestampRef.current)}`
          : '';
        const res = await apiFetch(`/api/sync/poll?branch=${encodeURIComponent(pollBranch)}${sinceParam}`);
        if (res.status === 401) {
          handleSessionExpired();
          return;
        }
        if (res.ok) {
          pollFailCountRef.current = 0;
          nextPollAllowedAtRef.current = 0;
          const json = await res.json();
          if (json.syncMode === 'polling_only') {
            sseUnsupportedRef.current = true;
            persistPollingOnlyMode();
            if (eventSource) {
              eventSource.close();
              eventSource = null;
            }
          }
          const wasInitialized = Boolean(lastSyncTimestampRef.current);
          if (json.serverTime) {
            lastSyncTimestampRef.current = json.serverTime;
          }

          const deletedList: Array<{ id?: string; branch?: string; date?: string; isReset?: boolean }> =
            Array.isArray(json.deletedItems) ? json.deletedItems : [];

          if (json.hasDeletions || deletedList.length > 0) {
            let includesReset = false;
            for (const item of deletedList) {
              if (item.isReset) {
                includesReset = true;
                const targetB =
                  item.branch === 'Sompok' || item.branch === 'Suyudono' || item.branch === 'All'
                    ? item.branch
                    : 'All';
                clearBranchCacheAndQueue(targetB);
              } else {
                removeRecordFromLocalCache(item.id, item.branch, item.date);
                if (item.branch && item.date) {
                  removeLocalDraft(item.branch, item.date);
                }
                removeFromSyncQueue(item.id, item.branch, item.date);
              }
            }
            await reloadRecordsCacheSilently();
            if (wasInitialized) {
              setSyncNotice('Data rekapan telah dihapus/diperbarui dari perangkat lain. Tampilan disinkronkan.');
              setTimeout(() => setSyncNotice(null), 5000);
            }
            window.dispatchEvent(
              new CustomEvent('tehkota:sync-record', {
                detail: { event: 'record_deleted', deletedItems: deletedList },
              })
            );
            if (includesReset) {
              window.dispatchEvent(
                new CustomEvent('tehkota:sync-transfer', {
                  detail: { event: 'record_deleted', deletedItems: deletedList },
                })
              );
            }
          } else if (Array.isArray(json.records) && json.records.length > 0) {
            if (!wasInitialized) {
              setCachedRecords(json.records);
              for (const rec of json.records) {
                if (
                  rec?.branch &&
                  rec?.date &&
                  rec?.updatedAt &&
                  (recordSaveCoordinator.isSameTabEvent({ record: rec }) ||
                    recordSaveCoordinator.isSameDeviceEvent({ record: rec }))
                ) {
                  recordSaveCoordinator.setKnownUpdatedAt(getRecordKey(rec.branch, rec.date), rec.updatedAt);
                }
              }
            } else {
              let hasExternalUpdate = false;
              let latestExternal: any = null;
              let allFromSelf = true;
              let allFromSameDevice = true;
              for (const rec of json.records) {
                saveRecordToLocal(rec);
                const fromSelf = recordSaveCoordinator.isSameTabEvent({ record: rec });
                const fromSameDevice = recordSaveCoordinator.isSameDeviceEvent({ record: rec });
                if ((fromSelf || fromSameDevice) && rec?.branch && rec?.date && rec?.updatedAt) {
                  recordSaveCoordinator.setKnownUpdatedAt(getRecordKey(rec.branch, rec.date), rec.updatedAt);
                }
                if (!fromSelf) allFromSelf = false;
                if (!fromSameDevice) {
                  allFromSameDevice = false;
                  hasExternalUpdate = true;
                  if (!latestExternal || (rec?.status !== 'draft' && latestExternal?.status === 'draft')) {
                    latestExternal = rec;
                  }
                }
              }
              if (hasExternalUpdate && latestExternal && latestExternal.status !== 'draft') {
                const editor = latestExternal?.lastEditedBy || latestExternal?.createdBy || 'Perangkat lain';
                setSyncNotice(
                  `Data terbaru Cabang ${latestExternal.branch} (${latestExternal.date}) diperbarui oleh ${editor}.`
                );
                setTimeout(() => setSyncNotice(null), 5000);
              }
              window.dispatchEvent(
                new CustomEvent('tehkota:sync-record', {
                  detail: {
                    event: 'poll_update',
                    records: json.records,
                    isInitialPoll: false,
                    isSelf: allFromSelf,
                    isSameDevice: allFromSameDevice,
                  },
                })
              );
            }
            if (!wasInitialized) {
              window.dispatchEvent(
                new CustomEvent('tehkota:sync-record', {
                  detail: {
                    event: 'poll_update',
                    records: json.records,
                    isInitialPoll: true,
                  },
                })
              );
            }
            setSyncStatus('saved');
            setLastSavedTime(`${getJakartaTimeStr()} WIB`);
          } else {
            setLastSavedTime(`${getJakartaTimeStr()} WIB`);
          }

          if (Array.isArray(json.transfers) && json.transfers.length > 0) {
            if (wasInitialized) {
              setSyncStatus('saved');
              setLastSavedTime(`${getJakartaTimeStr()} WIB`);
            }
            window.dispatchEvent(
              new CustomEvent('tehkota:sync-transfer', {
                detail: {
                  event: 'poll_update',
                  transfers: json.transfers,
                  isInitialPoll: !wasInitialized,
                },
              })
            );
          }
        } else {
          // Exponential backoff on HTTP errors (5xx/429/etc.): 30s -> 60s -> 120s
          pollFailCountRef.current = Math.min(pollFailCountRef.current + 1, 3);
          const backoffMs = Math.min(120000, 30000 * Math.pow(2, pollFailCountRef.current - 1));
          nextPollAllowedAtRef.current = Date.now() + backoffMs;
        }
      } catch {
        // Exponential backoff on transient network/timeout errors
        pollFailCountRef.current = Math.min(pollFailCountRef.current + 1, 3);
        const backoffMs = Math.min(120000, 30000 * Math.pow(2, pollFailCountRef.current - 1));
        nextPollAllowedAtRef.current = Date.now() + backoffMs;
      } finally {
        isPollingRef.current = false;
      }
    };

    pollNowRef.current = pollUpdates;

    const setupSSE = async () => {
      if (!isOnline || disposed || sseUnsupportedRef.current) {
        if (!isOnline) setSyncStatus('offline');
        return;
      }

      try {
        const ticketRes = await apiFetch('/api/sync/stream-ticket', { method: 'POST' });
        if (disposed) return;
        if (!ticketRes.ok) {
          sseFailCount += 1;
          if (sseFailCount >= 2) {
            sseUnsupportedRef.current = true;
            persistPollingOnlyMode();
          }
          return;
        }
        const ticketJson = await ticketRes.json().catch(() => null);
        if (disposed) return;
        if (ticketJson?.syncMode === 'polling_only') {
          sseUnsupportedRef.current = true;
          persistPollingOnlyMode();
          setSyncStatus('connected');
          return;
        }
        const ticket = ticketJson?.ticket;
        if (!ticket) return;

        const sseBranch = user.role === 'admin' ? 'All' : user.branch;
        const sseUrl = `/api/sync/stream?branch=${encodeURIComponent(
          sseBranch
        )}&ticket=${encodeURIComponent(ticket)}`;
        eventSource = new EventSource(sseUrl);

        eventSource.onopen = () => {
          sseFailCount = 0;
          setSyncStatus('connected');
        };

        eventSource.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data.mode === 'polling_only') {
              sseUnsupportedRef.current = true;
              persistPollingOnlyMode();
              eventSource?.close();
              eventSource = null;
              setSyncStatus('connected');
              return;
            }
            if (data.event === 'record_created' || data.event === 'record_updated') {
              const isSelf = recordSaveCoordinator.isSameTabEvent({
                sourceClientId: data.sourceClientId,
                sourceMutationId: data.sourceMutationId,
                record: data.record,
              });
              const isSameDevice = recordSaveCoordinator.isSameDeviceEvent({
                sourceDeviceId: data.sourceDeviceId,
                record: data.record,
              });
              if (data.record) {
                saveRecordToLocal(data.record);
                if ((isSelf || isSameDevice) && data.record.branch && data.record.date && data.record.updatedAt) {
                  recordSaveCoordinator.setKnownUpdatedAt(
                    getRecordKey(data.record.branch, data.record.date),
                    data.record.updatedAt
                  );
                }
                if (!isSelf && !isSameDevice && !data.isAutosave && data.record.status !== 'draft') {
                  const editor = data.editedBy || 'Pengguna lain';
                  const actionText = data.event === 'record_updated' ? 'memperbarui' : 'menginput';
                  setSyncNotice(`${editor} baru saja ${actionText} rekapan Cabang ${data.branch} (${data.date}).`);
                  setTimeout(() => setSyncNotice(null), 5000);
                }
              }
              if (data.timestamp) lastSyncTimestampRef.current = data.timestamp;
              setSyncStatus('saved');
              setLastSavedTime(`${getJakartaTimeStr()} WIB`);
              window.dispatchEvent(
                new CustomEvent('tehkota:sync-record', {
                  detail: { ...data, isSelf, isSameDevice },
                })
              );
            } else if (
              data.event === 'transfer_created' ||
              data.event === 'transfer_confirmed' ||
              data.event === 'transfer_cancelled'
            ) {
              const tr = data.transfer;
              if (tr) {
                const msgMap: Record<string, string> = {
                  transfer_created: `Pengiriman baru ${tr.transferNumber} dari Cabang ${tr.senderBranch} ke ${tr.receiverBranch}.`,
                  transfer_confirmed: `Pengiriman ${tr.transferNumber} telah dikonfirmasi (${tr.status}) oleh ${tr.receiverName || tr.receiverBranch}.`,
                  transfer_cancelled: `Pengiriman ${tr.transferNumber} dibatalkan.`,
                };
                setSyncNotice(msgMap[data.event] || 'Data pengiriman barang diperbarui.');
                setTimeout(() => setSyncNotice(null), 6000);
              }
              if (data.timestamp) lastSyncTimestampRef.current = data.timestamp;
              setSyncStatus('saved');
              setLastSavedTime(`${getJakartaTimeStr()} WIB`);
              window.dispatchEvent(new CustomEvent('tehkota:sync-transfer', { detail: data }));
            } else if (data.event === 'record_deleted' || data.event === 'batch_sync') {
              const isSelfBatch =
                data.event === 'batch_sync' &&
                recordSaveCoordinator.isSameTabEvent({
                  sourceClientId: data.sourceClientId,
                  sourceMutationId: data.sourceMutationId,
                });
              const isSameDeviceBatch =
                data.event === 'batch_sync' &&
                recordSaveCoordinator.isSameDeviceEvent({
                  sourceDeviceId: data.sourceDeviceId,
                });
              if (data.event === 'record_deleted') {
                removeRecordFromLocalCache(data.deletedId, data.branch, data.date);
                if (data.branch && data.date) {
                  removeLocalDraft(data.branch, data.date);
                  recordSaveCoordinator.clearKnownUpdatedAt(getRecordKey(data.branch, data.date));
                }
                removeFromSyncQueue(data.deletedId, data.branch, data.date);
                const actor = data.editedBy || 'Pengguna lain';
                setSyncNotice(
                  `Rekapan Cabang ${data.branch || '-'} (${data.date || '-'}) dihapus permanen oleh ${actor}.`
                );
                setTimeout(() => setSyncNotice(null), 5000);
              } else if (
                data.branch === 'Sompok' ||
                data.branch === 'Suyudono' ||
                data.branch === 'All'
              ) {
                if (!isSelfBatch && !isSameDeviceBatch) {
                  clearBranchCacheAndQueue(data.branch);
                  const actor = data.editedBy || 'Owner';
                  setSyncNotice(
                    `Data operasional ${data.branch === 'All' ? 'Sompok & Suyudono' : `Cabang ${data.branch}`} di-reset oleh ${actor}.`
                  );
                  setTimeout(() => setSyncNotice(null), 5000);
                }
              }
              if (data.timestamp) lastSyncTimestampRef.current = data.timestamp;
              setSyncStatus('saved');
              setLastSavedTime(`${getJakartaTimeStr()} WIB`);
              if (isSelfBatch) {
                window.dispatchEvent(
                  new CustomEvent('tehkota:sync-record', {
                    detail: { ...data, isSelf: true, isSameDevice: true },
                  })
                );
              } else {
                reloadRecordsCacheSilently().then(() => {
                  window.dispatchEvent(
                    new CustomEvent('tehkota:sync-record', {
                      detail: { ...data, isSelf: isSelfBatch, isSameDevice: isSameDeviceBatch },
                    })
                  );
                  if (data.event === 'batch_sync') {
                    window.dispatchEvent(
                      new CustomEvent('tehkota:sync-transfer', {
                        detail: { ...data, isSelf: isSelfBatch, isSameDevice: isSameDeviceBatch },
                      })
                    );
                  }
                });
              }
            }
          } catch {}
        };

        eventSource.onerror = () => {
          eventSource?.close();
          eventSource = null;
          sseFailCount += 1;
          // Stop SSE reconnect loop after 2 consecutive failures (e.g., serverless/Workers polling-only runtime)
          if (sseUnsupportedRef.current || sseFailCount >= 2) {
            sseUnsupportedRef.current = true;
            persistPollingOnlyMode();
            return;
          }
          if (!disposed) {
            reconnectTimer = setTimeout(setupSSE, 15000);
          }
        };
      } catch {
        sseUnsupportedRef.current = true;
        persistPollingOnlyMode();
      }
    };

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        const now = Date.now();
        if (now - lastFocusPollAtRef.current < FOCUS_COOLDOWN_MS) return;
        lastFocusPollAtRef.current = now;
        // Skip routine focus polling if SSE is actively connected and receiving live updates
        if (eventSource && eventSource.readyState === EventSource.OPEN) return;
        pollUpdates(false);
      }
    };

    // Skip redundant immediate poll right after fresh login because prepareBranchWorkspace already loads workspace data
    if (skipImmediatePollOnLoginRef.current) {
      skipImmediatePollOnLoginRef.current = false;
      setupSSE();
    } else {
      // Wait for initial poll so syncMode ('polling_only' on Cloudflare Workers) is known before requesting an SSE ticket
      pollUpdates(true).finally(() => {
        if (!disposed && !sseUnsupportedRef.current) {
          setupSSE();
        }
      });
    }
    pollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      // Skip routine 35s polling if SSE is actively connected and healthy
      if (eventSource && eventSource.readyState === EventSource.OPEN) {
        return;
      }
      pollUpdates(false);
    }, IDLE_POLL_INTERVAL_MS);
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      disposed = true;
      pollNowRef.current = null;
      if (eventSource) eventSource.close();
      if (pollTimer) clearInterval(pollTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [isOnline, user?.id, user?.role, user?.branch, token]);

  useEffect(() => {
    const handleOnline = async () => {
      setIsOnline(true);
      setSyncStatus('connected');
      queueFailCountRef.current = 0;
      nextQueueRetryAtRef.current = 0;
      queueAutoPausedRef.current = false;
      if (tokenRef.current && userRef.current) {
        await triggerSync(true);
        if (pollNowRef.current) {
          await pollNowRef.current(false);
        } else {
          await refreshCentralData();
        }
      }
    };
    const handleOffline = () => {
      setIsOnline(false);
      setSyncStatus('offline');
    };
    const onSessionExpiredEvent = () => {
      if (tokenRef.current) {
        handleSessionExpired();
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('tehkota:session-expired', onSessionExpiredEvent);

    const retryQueueTimer = setInterval(() => {
      if (!navigator.onLine) return;
      if (!tokenRef.current || !userRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (queueAutoPausedRef.current) return;
      if (Date.now() < nextQueueRetryAtRef.current) return;
      if (getSyncQueue().length > 0) {
        triggerSync(false);
      }
    }, 30000);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('tehkota:session-expired', onSessionExpiredEvent);
      clearInterval(retryQueueTimer);
      if (busyRetryTimerRef.current) {
        clearTimeout(busyRetryTimerRef.current);
        busyRetryTimerRef.current = null;
      }
    };
  }, []);

  // Automatically flush any preserved offline queue items after login/re-login
  useEffect(() => {
    if (!token || !user || !isOnline) return;
    const eligibleCount = getSyncQueue().filter(
      (q) => user.role === 'admin' || q.record?.branch === user.branch
    ).length;
    if (eligibleCount > 0) {
      const timer = setTimeout(() => {
        triggerSync(true);
      }, 400);
      return () => clearTimeout(timer);
    }
  }, [token, user?.id, isOnline]);

  const setActiveBranch = (b: Branch) => {
    if (user && user.role !== 'admin' && user.branch !== 'All' && user.branch !== b) {
      return;
    }
    setActiveBranchState(b);
    localStorage.setItem(BRANCH_KEY, b);
  };

  const login = async (username: string, password: string, branch?: Branch) => {
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, branch }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok || !data) {
        return { success: false, error: (data && data.error) || 'Username atau kata sandi salah' };
      }

      if (data.storage) {
        setStorageHealth(data.storage);
      }
      if (data.syncMode === 'polling_only') {
        sseUnsupportedRef.current = true;
        persistPollingOnlyMode();
      }
      setCachedRecords([]);
      lastSyncTimestampRef.current = data.serverTime || new Date().toISOString();
      skipImmediatePollOnLoginRef.current = true;
      pollFailCountRef.current = 0;
      nextPollAllowedAtRef.current = 0;
      queueFailCountRef.current = 0;
      nextQueueRetryAtRef.current = 0;
      queueAutoPausedRef.current = false;
      skippedInitialAuthMeRef.current = true;
      tokenRef.current = data.token;
      userRef.current = data.user;
      setToken(data.token);
      setUser(data.user);
      localStorage.setItem(TOKEN_KEY, data.token);
      localStorage.setItem(USER_KEY, JSON.stringify(data.user));

      const assignedBranch = (data.user.branch !== 'All' ? data.user.branch : branch || 'Sompok') as Branch;
      setActiveBranchState(assignedBranch);
      localStorage.setItem(BRANCH_KEY, assignedBranch);
      setLastSavedTime(`${getJakartaTimeStr()} WIB`);
      setSyncNotice(null);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message || 'Gagal terhubung ke server API' };
    }
  };

  const quickLogin = async (branch: Branch) => {
    try {
      const res = await fetch('/api/auth/quick-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok || !data) {
        return { success: false, error: (data && data.error) || `Gagal masuk ke Cabang ${branch}` };
      }

      if (data.storage) {
        setStorageHealth(data.storage);
      }
      if (data.syncMode === 'polling_only') {
        sseUnsupportedRef.current = true;
        persistPollingOnlyMode();
      }
      setCachedRecords([]);
      lastSyncTimestampRef.current = data.serverTime || new Date().toISOString();
      skipImmediatePollOnLoginRef.current = true;
      pollFailCountRef.current = 0;
      nextPollAllowedAtRef.current = 0;
      queueFailCountRef.current = 0;
      nextQueueRetryAtRef.current = 0;
      queueAutoPausedRef.current = false;
      skippedInitialAuthMeRef.current = true;
      tokenRef.current = data.token;
      userRef.current = data.user;
      setToken(data.token);
      setUser(data.user);
      localStorage.setItem(TOKEN_KEY, data.token);
      localStorage.setItem(USER_KEY, JSON.stringify(data.user));
      setActiveBranchState(branch);
      localStorage.setItem(BRANCH_KEY, branch);
      setLastSavedTime(`${getJakartaTimeStr()} WIB`);
      setSyncNotice(null);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message || 'Gagal terhubung ke server API' };
    }
  };

  const handleSessionExpired = () => {
    setToken(null);
    setUser(null);
    tokenRef.current = null;
    userRef.current = null;
    lastSyncTimestampRef.current = null;
    pollFailCountRef.current = 0;
    nextPollAllowedAtRef.current = 0;
    queueFailCountRef.current = 0;
    nextQueueRetryAtRef.current = 0;
    queueAutoPausedRef.current = false;
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    setCachedRecords([]);
    // Keep offline sync queue untouched so unsynced drafts are preserved until user logs back in
    if (getSyncQueue().length > 0) {
      setSyncNotice(
        'Sesi login berakhir (401). Data antrean offline tetap tersimpan aman dan akan disinkronkan setelah Anda login ulang.'
      );
    }
  };

  const logout = () => {
    setToken(null);
    setUser(null);
    tokenRef.current = null;
    userRef.current = null;
    lastSyncTimestampRef.current = null;
    pollFailCountRef.current = 0;
    nextPollAllowedAtRef.current = 0;
    queueFailCountRef.current = 0;
    nextQueueRetryAtRef.current = 0;
    queueAutoPausedRef.current = false;
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    setCachedRecords([]);
    // Preserve any pending offline sync queue safely; timers stay idle while logged out
  };

  const triggerSync = async (forceManual = true): Promise<number> => {
    const activeUser = userRef.current;
    const activeToken = tokenRef.current;
    if (!activeToken || !activeUser || isTriggeringSyncRef.current) return 0;

    const myDeviceId = recordSaveCoordinator.getDeviceId();
    const myTabId = recordSaveCoordinator.getTabId();
    const rawQueue = getSyncQueue().filter(
      (q) => activeUser.role === 'admin' || q.record?.branch === activeUser.branch
    );
    if (rawQueue.length === 0) return 0;

    // Deadlock-free coordination: skip records with an active in-flight save and drop obsolete same-device items
    const queueToSend = [];
    const obsoleteIds: string[] = [];
    let skippedBusyCount = 0;

    for (const item of rawQueue) {
      const rec = item.record;
      if (!rec?.branch || !rec?.date) continue;
      const key = getRecordKey(rec.branch, rec.date);
      if (recordSaveCoordinator.isBusy(key)) {
        skippedBusyCount += 1;
        continue;
      }
      const knownUpdatedAt = recordSaveCoordinator.getKnownUpdatedAt(key);
      const itemDeviceId = item.deviceId || rec.deviceId;
      const queuedMs = new Date(item.queuedAt || 0).getTime();
      const knownMs = knownUpdatedAt ? new Date(knownUpdatedAt).getTime() : NaN;
      if (
        knownUpdatedAt &&
        itemDeviceId === myDeviceId &&
        Number.isFinite(queuedMs) &&
        Number.isFinite(knownMs) &&
        knownMs > queuedMs
      ) {
        obsoleteIds.push(item.id);
        continue;
      }
      // Refresh expectedUpdatedAt only when item came from this device and has no external baseline mismatch
      const refreshedRecord =
        knownUpdatedAt && itemDeviceId === myDeviceId
          ? {
              ...rec,
              clientId: rec.clientId || myTabId,
              deviceId: rec.deviceId || myDeviceId,
            }
          : rec;
      queueToSend.push({
        ...item,
        clientId: item.clientId || myTabId,
        deviceId: item.deviceId || myDeviceId,
        record: refreshedRecord,
      });
    }

    if (obsoleteIds.length > 0) {
      removeSyncQueueIds(obsoleteIds);
    }

    if (skippedBusyCount > 0 && !busyRetryTimerRef.current) {
      busyRetryTimerRef.current = setTimeout(() => {
        busyRetryTimerRef.current = null;
        if (navigator.onLine && tokenRef.current && userRef.current && getSyncQueue().length > 0) {
          triggerSync(false);
        }
      }, 1500);
    }

    if (queueToSend.length === 0) return 0;

    if (forceManual) {
      queueAutoPausedRef.current = false;
      queueFailCountRef.current = 0;
      nextQueueRetryAtRef.current = 0;
    }

    isTriggeringSyncRef.current = true;
    const sentIds = queueToSend.map((q) => q.id);
    try {
      setSyncStatus('saving');
      const res = await apiFetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          queue: queueToSend,
          clientId: myTabId,
          deviceId: myDeviceId,
        }),
      });

      if (res.status === 401) {
        // Keep queue intact when JWT expired; pause session until re-login
        setSyncStatus('error');
        handleSessionExpired();
        return 0;
      }

      if (res.ok) {
        const data = await res.json();
        removeSyncQueueIds(sentIds);
        queueFailCountRef.current = 0;
        nextQueueRetryAtRef.current = 0;
        queueAutoPausedRef.current = false;
        if (Array.isArray(data.records)) {
          const conflictKeys = new Set<string>(
            Array.isArray(data.conflicts)
              ? data.conflicts.map((c: any) => getRecordKey(c.branch, c.date))
              : []
          );
          for (const rec of data.records) {
            saveRecordToLocal(rec);
            if (rec?.branch && rec?.date && rec?.updatedAt) {
              const key = getRecordKey(rec.branch, rec.date);
              if (!conflictKeys.has(key)) {
                recordSaveCoordinator.setKnownUpdatedAt(key, rec.updatedAt);
              }
            }
          }
        }
        const skippedFinal = Number(data.skippedFinalized || 0);
        const skippedConf = Number(data.skippedConflict || 0);
        if (skippedFinal > 0 || skippedConf > 0) {
          setSyncNotice(
            skippedFinal > 0
              ? 'Sebagian draf offline dilewati karena rekapan tanggal tersebut sudah berstatus FINAL di server.'
              : 'Sebagian perubahan offline dilewati karena sudah ada pembaruan lebih baru dari perangkat lain.'
          );
        }
        setSyncStatus('saved');
        setLastSavedTime(`${getJakartaTimeStr()} WIB`);
        window.dispatchEvent(
          new CustomEvent('tehkota:sync-record', {
            detail: {
              event: 'batch_sync',
              isSelf: true,
              isSameDevice: true,
              records: data.records,
            },
          })
        );
        return data.synced || 0;
      } else {
        setSyncStatus('error');
        // Stop auto-retry on permanent 4xx errors; exponential backoff with max 5 attempts on 5xx
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          queueAutoPausedRef.current = true;
          setSyncNotice('Sinkronisasi antrean ditahan karena ditolak server. Silakan periksa data atau sinkronkan manual.');
        } else {
          queueFailCountRef.current += 1;
          if (queueFailCountRef.current >= 5) {
            queueAutoPausedRef.current = true;
            setSyncNotice('Sinkronisasi otomatis dijeda setelah beberapa kali gagal. Coba sinkronkan manual saat server stabil.');
          } else {
            const backoffMs = Math.min(480000, 30000 * Math.pow(2, queueFailCountRef.current - 1));
            nextQueueRetryAtRef.current = Date.now() + backoffMs;
          }
        }
        return 0;
      }
    } catch {
      setSyncStatus('error');
      queueFailCountRef.current += 1;
      if (queueFailCountRef.current >= 5) {
        queueAutoPausedRef.current = true;
        setSyncNotice('Sinkronisasi otomatis dijeda setelah beberapa kali gagal. Periksa koneksi lalu sinkronkan manual.');
      } else {
        const backoffMs = Math.min(480000, 30000 * Math.pow(2, queueFailCountRef.current - 1));
        nextQueueRetryAtRef.current = Date.now() + backoffMs;
      }
      return 0;
    } finally {
      isTriggeringSyncRef.current = false;
    }
  };

  const reloadRecordsCacheSilently = async (): Promise<boolean> => {
    try {
      const currentUser = userRef.current;
      const branchQuery = currentUser?.role === 'admin' ? 'All' : currentUser?.branch || activeBranch;
      const res = await apiFetch(`/api/records?branch=${encodeURIComponent(branchQuery)}`);
      if (!res.ok) return false;
      const json = await res.json();
      if (Array.isArray(json.records)) {
        setCachedRecords(json.records);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const refreshCentralData = async (): Promise<void> => {
    try {
      setSyncStatus('saving');
      const currentUser = userRef.current;
      const branchQuery = currentUser?.role === 'admin' ? 'All' : currentUser?.branch || activeBranch;
      const res = await apiFetch(`/api/records?branch=${encodeURIComponent(branchQuery)}`);
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json.records)) {
          setCachedRecords(json.records);
          setSyncStatus('saved');
          setLastSavedTime(`${getJakartaTimeStr()} WIB`);
          window.dispatchEvent(
            new CustomEvent('tehkota:sync-record', { detail: { event: 'manual_refresh', records: json.records } })
          );
        }
      } else {
        setSyncStatus('error');
      }
    } catch {
      setSyncStatus('error');
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        activeBranch,
        setActiveBranch,
        login,
        quickLogin,
        logout,
        isOnline,
        syncStatus,
        setSyncStatus,
        lastSavedTime,
        setLastSavedTime,
        syncNotice,
        setSyncNotice,
        storageHealth,
        triggerSync,
        refreshCentralData,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
