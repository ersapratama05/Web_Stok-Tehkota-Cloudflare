import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { registerSW } from 'virtual:pwa-register';
import { APP_RELEASE_DATE, APP_VERSION } from '../utils/version';
import {
  compareSemver,
  fetchRemoteAppVersion,
  getDismissedUpdateVersion,
  hasPendingLocalChanges,
  PendingOperationalStatus,
  setDismissedUpdateVersion,
} from '../utils/versionCheck';

export interface AppUpdateContextType {
  currentVersion: string;
  currentReleaseDate: string;
  latestVersion: string;
  latestReleaseDate?: string;
  updateAvailable: boolean;
  isPromptVisible: boolean;
  isChecking: boolean;
  isApplyingUpdate: boolean;
  hasWaitingServiceWorker: boolean;
  lastCheckedAt: string | null;
  updateError: string | null;
  pendingStatus: PendingOperationalStatus | null;
  checkForUpdates: (manual?: boolean) => Promise<boolean>;
  applyUpdate: (options?: {
    confirmWithPending?: boolean;
    onSyncBeforeUpdate?: () => Promise<number>;
  }) => Promise<'applied' | 'pending_confirmation' | 'error'>;
  dismissUpdate: () => void;
  reopenUpdatePrompt: () => void;
}

const AppUpdateContext = createContext<AppUpdateContextType | undefined>(undefined);

const VERSION_CHECK_INTERVAL_MS = 5 * 60 * 1000;

export const AppUpdateProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [latestVersion, setLatestVersion] = useState<string>(APP_VERSION);
  const [latestReleaseDate, setLatestReleaseDate] = useState<string | undefined>(APP_RELEASE_DATE);
  const [needSwRefresh, setNeedSwRefresh] = useState<boolean>(false);
  const [hasRemoteNewerVersion, setHasRemoteNewerVersion] = useState<boolean>(false);
  const [isChecking, setIsChecking] = useState<boolean>(false);
  const [isApplyingUpdate, setIsApplyingUpdate] = useState<boolean>(false);
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [pendingStatus, setPendingStatus] = useState<PendingOperationalStatus | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(() => getDismissedUpdateVersion());

  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const updateSWRef = useRef<((reloadPage?: boolean) => Promise<void>) | null>(null);
  const isCheckingRef = useRef<boolean>(false);
  const needSwRefreshRef = useRef<boolean>(needSwRefresh);
  const lastAutoCheckAtRef = useRef<number>(0);

  needSwRefreshRef.current = needSwRefresh;

  const checkForUpdates = useCallback(async (manual = false): Promise<boolean> => {
    if (isCheckingRef.current) return false;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      if (manual) {
        setUpdateError('Perangkat sedang offline. Pemeriksaan versi membutuhkan koneksi internet.');
      }
      return false;
    }

    isCheckingRef.current = true;
    setIsChecking(true);
    if (manual) {
      setUpdateError(null);
      setPendingStatus(null);
    }

    try {
      // 1. Trigger Service Worker update check if registered
      if (registrationRef.current) {
        await registrationRef.current.update().catch(() => {});
        if (registrationRef.current.waiting) {
          setNeedSwRefresh(true);
        }
      }

      // 2. Compare running version against live server version.json
      const remote = await fetchRemoteAppVersion();
      setLastCheckedAt(new Date().toISOString());

      if (remote && remote.version) {
        const isNewer = compareSemver(remote.version, APP_VERSION) > 0;
        const swWaiting = Boolean(registrationRef.current?.waiting);

        if (isNewer) {
          setLatestVersion(remote.version);
          setLatestReleaseDate(remote.releaseDate);
          setHasRemoteNewerVersion(true);
          if (manual) {
            setDismissedUpdateVersion(null);
            setDismissedVersion(null);
          }
          return true;
        }

        if (swWaiting || needSwRefreshRef.current) {
          setLatestVersion(remote.version);
          setLatestReleaseDate(remote.releaseDate);
          if (manual) {
            setDismissedUpdateVersion(null);
            setDismissedVersion(null);
          }
          return true;
        }

        setLatestVersion(APP_VERSION);
        setLatestReleaseDate(APP_RELEASE_DATE);
        setHasRemoteNewerVersion(false);
        return false;
      }

      return Boolean(registrationRef.current?.waiting || needSwRefreshRef.current);
    } catch {
      if (manual) {
        setUpdateError('Gagal memeriksa versi terbaru dari server. Coba lagi sesaat lagi.');
      }
      return false;
    } finally {
      isCheckingRef.current = false;
      setIsChecking(false);
    }
  }, []);

  // Register VitePWA service worker in prompt mode (safe user-controlled updates)
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;

    const updateSW = registerSW({
      immediate: true,
      onNeedRefresh() {
        setNeedSwRefresh(true);
        fetchRemoteAppVersion().then((remote) => {
          if (remote?.version) {
            setLatestVersion(remote.version);
            setLatestReleaseDate(remote.releaseDate);
            if (compareSemver(remote.version, APP_VERSION) > 0) {
              setHasRemoteNewerVersion(true);
            }
          }
        });
      },
      onRegisteredSW(_swUrl, registration) {
        if (registration) {
          registrationRef.current = registration;
          if (registration.waiting) {
            setNeedSwRefresh(true);
          }
        }
      },
      onRegisterError(err) {
        console.warn('[Teh Kota PWA] SW registration error:', err);
      },
    });

    updateSWRef.current = updateSW;
  }, []);

  // Periodic & visibility-driven real version checks
  useEffect(() => {
    const runAutoCheck = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastAutoCheckAtRef.current < 60_000) return;
      lastAutoCheckAtRef.current = now;
      checkForUpdates(false);
    };

    const initialTimer = setTimeout(() => {
      runAutoCheck();
    }, 1800);

    const interval = setInterval(() => {
      runAutoCheck();
    }, VERSION_CHECK_INTERVAL_MS);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        runAutoCheck();
      }
    };

    const handleOnline = () => {
      runAutoCheck();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);

    return () => {
      clearTimeout(initialTimer);
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
    };
  }, [checkForUpdates]);

  const updateAvailable = hasRemoteNewerVersion || needSwRefresh;
  const isPromptVisible =
    updateAvailable &&
    dismissedVersion !== latestVersion;

  const dismissUpdate = useCallback(() => {
    setDismissedUpdateVersion(latestVersion);
    setDismissedVersion(latestVersion);
    setPendingStatus(null);
  }, [latestVersion]);

  const reopenUpdatePrompt = useCallback(() => {
    setDismissedUpdateVersion(null);
    setDismissedVersion(null);
    setPendingStatus(null);
  }, []);

  const applyUpdate = useCallback(
    async (options?: {
      confirmWithPending?: boolean;
      onSyncBeforeUpdate?: () => Promise<number>;
    }): Promise<'applied' | 'pending_confirmation' | 'error'> => {
      if (typeof window === 'undefined') return 'error';
      if (!navigator.onLine) {
        setUpdateError('Tidak dapat memperbarui saat offline. Hubungkan ke internet terlebih dahulu.');
        return 'error';
      }

      setUpdateError(null);

      // 1. Protect unsaved drafts & unsynced offline data before reloading
      let pending = hasPendingLocalChanges();
      if (pending.hasPendingSync && options?.onSyncBeforeUpdate) {
        try {
          await options.onSyncBeforeUpdate();
          pending = hasPendingLocalChanges();
        } catch {
          // re-evaluate below
        }
      }

      if (pending.hasAnyPending && !options?.confirmWithPending) {
        setPendingStatus(pending);
        return 'pending_confirmation';
      }

      setIsApplyingUpdate(true);
      try {
        const reg = registrationRef.current || (await navigator.serviceWorker?.getRegistration?.());
        if (reg) {
          registrationRef.current = reg;
          await reg.update().catch(() => {});

          // Wait if a new SW is still installing so we never reload prematurely
          if (reg.installing && !reg.waiting) {
            await new Promise<void>((resolve) => {
              const installing = reg.installing!;
              const timeout = setTimeout(resolve, 8000);
              const onStateChange = () => {
                if (installing.state === 'installed' || installing.state === 'redundant') {
                  clearTimeout(timeout);
                  installing.removeEventListener('statechange', onStateChange);
                  resolve();
                }
              };
              installing.addEventListener('statechange', onStateChange);
            });
          }

          const waitingWorker = reg.waiting;
          if (waitingWorker || needSwRefresh) {
            setDismissedUpdateVersion(null);
            setDismissedVersion(null);

            await new Promise<void>((resolve) => {
              let settled = false;
              const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(fallbackTimer);
                navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
                resolve();
              };
              const onControllerChange = () => finish();
              navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
              const fallbackTimer = setTimeout(finish, 4500);

              if (updateSWRef.current) {
                updateSWRef.current(false).catch(() => {
                  waitingWorker?.postMessage({ type: 'SKIP_WAITING' });
                });
              } else if (waitingWorker) {
                waitingWorker.postMessage({ type: 'SKIP_WAITING' });
              } else {
                finish();
              }
            });

            window.location.reload();
            return 'applied';
          }
        }

        // Fallback when SW waiting worker is absent (e.g., fresh Vercel deploy detected via version.json)
        // Verify server responds cleanly BEFORE clearing static asset caches or reloading
        const verifyRes = await fetch(`/index.html?v=${Date.now()}`, { cache: 'no-store' });
        if (!verifyRes.ok) {
          throw new Error('Server belum siap melayani versi terbaru.');
        }

        if ('caches' in window) {
          const cacheKeys = await caches.keys();
          await Promise.all(cacheKeys.map((k) => caches.delete(k)));
        }

        setDismissedUpdateVersion(null);
        setDismissedVersion(null);
        window.location.reload();
        return 'applied';
      } catch (err: any) {
        setIsApplyingUpdate(false);
        setUpdateError(err?.message || 'Pembaruan belum siap. Data Anda tetap aman, silakan coba lagi.');
        return 'error';
      }
    },
    [needSwRefresh]
  );

  return (
    <AppUpdateContext.Provider
      value={{
        currentVersion: APP_VERSION,
        currentReleaseDate: APP_RELEASE_DATE,
        latestVersion,
        latestReleaseDate,
        updateAvailable,
        isPromptVisible,
        isChecking,
        isApplyingUpdate,
        hasWaitingServiceWorker: needSwRefresh,
        lastCheckedAt,
        updateError,
        pendingStatus,
        checkForUpdates,
        applyUpdate,
        dismissUpdate,
        reopenUpdatePrompt,
      }}
    >
      {children}
    </AppUpdateContext.Provider>
  );
};

export function useAppUpdate() {
  const ctx = useContext(AppUpdateContext);
  if (!ctx) {
    throw new Error('useAppUpdate must be used within AppUpdateProvider');
  }
  return ctx;
}
