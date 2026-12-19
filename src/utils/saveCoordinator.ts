import { Branch, RekapRecord } from '../types';

const DEVICE_ID_KEY = 'tehkota_device_id';
const TAB_ID_KEY = 'tehkota_tab_id';
const BROADCAST_CHANNEL_NAME = 'tehkota_record_sync';
const MAX_TRACKED_MUTATIONS = 100;

export interface TabRecordSyncMessage {
  type: 'record_saved' | 'record_deleted';
  branch: Branch | 'All';
  date?: string;
  record?: RekapRecord;
  deletedId?: string;
  clientId: string;
  deviceId: string;
  mutationId?: string;
  userId?: string;
  timestamp: string;
}

export function getRecordKey(branch: string, date: string): string {
  return `${branch}:::${date}`;
}

function generateId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;
  return `${prefix}_${Date.now()}_${rand}`;
}

let memoryDeviceId: string | null = null;
let memoryTabId: string | null = null;

export function getClientDeviceId(): string {
  try {
    if (typeof localStorage !== 'undefined') {
      const existing = localStorage.getItem(DEVICE_ID_KEY);
      if (existing && existing.length > 0 && existing.length <= 128) {
        memoryDeviceId = existing;
        return existing;
      }
      const created = generateId('dev');
      localStorage.setItem(DEVICE_ID_KEY, created);
      memoryDeviceId = created;
      return created;
    }
  } catch {
    // fallback to in-memory ID if storage unavailable
  }
  if (!memoryDeviceId) {
    memoryDeviceId = generateId('dev');
  }
  return memoryDeviceId;
}

export function getClientTabId(): string {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const existing = sessionStorage.getItem(TAB_ID_KEY);
      if (existing && existing.length > 0 && existing.length <= 128) {
        memoryTabId = existing;
        return existing;
      }
      const created = generateId('tab');
      sessionStorage.setItem(TAB_ID_KEY, created);
      memoryTabId = created;
      return created;
    }
  } catch {
    // fallback to in-memory ID if storage unavailable
  }
  if (!memoryTabId) {
    memoryTabId = generateId('tab');
  }
  return memoryTabId;
}

export function generateClientMutationId(): string {
  return generateId('mut');
}

export class RecordSaveCoordinator {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly activeCounts = new Map<string, number>();
  private readonly knownUpdatedAt = new Map<string, string>();
  private readonly ownMutations: string[] = [];
  private readonly ownMutationSet = new Set<string>();
  private readonly deviceId: string;
  private readonly tabId: string;

  constructor(options?: { deviceId?: string; tabId?: string }) {
    this.deviceId = options?.deviceId || '';
    this.tabId = options?.tabId || '';
  }

  getDeviceId(): string {
    return this.deviceId || getClientDeviceId();
  }

  getTabId(): string {
    return this.tabId || getClientTabId();
  }

  isBusy(recordKey: string): boolean {
    return (this.activeCounts.get(recordKey) || 0) > 0;
  }

  hasPending(recordKey: string): boolean {
    return this.queues.has(recordKey);
  }

  runExclusive<T>(recordKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(recordKey) || Promise.resolve();
    this.activeCounts.set(recordKey, (this.activeCounts.get(recordKey) || 0) + 1);

    let resultPromise: Promise<T>;
    const nextInChain = previous
      .catch(() => undefined)
      .then(async () => {
        try {
          return await task();
        } finally {
          const remaining = (this.activeCounts.get(recordKey) || 1) - 1;
          if (remaining <= 0) {
            this.activeCounts.delete(recordKey);
          } else {
            this.activeCounts.set(recordKey, remaining);
          }
        }
      });

    resultPromise = nextInChain;

    const tail = nextInChain.then(
      () => undefined,
      () => undefined
    );
    this.queues.set(recordKey, tail);
    tail.finally(() => {
      if (this.queues.get(recordKey) === tail) {
        this.queues.delete(recordKey);
      }
    });

    return resultPromise;
  }

  getKnownUpdatedAt(recordKey: string): string | null {
    return this.knownUpdatedAt.get(recordKey) || null;
  }

  setKnownUpdatedAt(recordKey: string, updatedAt: string | null | undefined, options?: { force?: boolean }): void {
    if (!updatedAt) {
      if (options?.force) {
        this.knownUpdatedAt.delete(recordKey);
      }
      return;
    }
    if (options?.force) {
      this.knownUpdatedAt.set(recordKey, updatedAt);
      return;
    }
    const existing = this.knownUpdatedAt.get(recordKey);
    if (!existing) {
      this.knownUpdatedAt.set(recordKey, updatedAt);
      return;
    }
    const existingMs = new Date(existing).getTime();
    const incomingMs = new Date(updatedAt).getTime();
    if (Number.isNaN(existingMs) || (!Number.isNaN(incomingMs) && incomingMs >= existingMs)) {
      this.knownUpdatedAt.set(recordKey, updatedAt);
    }
  }

  clearKnownUpdatedAt(recordKey: string): void {
    this.knownUpdatedAt.delete(recordKey);
  }

  markOwnMutation(mutationId: string | null | undefined): void {
    if (!mutationId) return;
    if (this.ownMutationSet.has(mutationId)) return;
    this.ownMutationSet.add(mutationId);
    this.ownMutations.push(mutationId);
    while (this.ownMutations.length > MAX_TRACKED_MUTATIONS) {
      const oldest = this.ownMutations.shift();
      if (oldest) this.ownMutationSet.delete(oldest);
    }
  }

  isOwnMutation(mutationId: string | null | undefined): boolean {
    if (!mutationId) return false;
    return this.ownMutationSet.has(mutationId);
  }

  isSameTabEvent(meta?: {
    sourceClientId?: string | null;
    sourceMutationId?: string | null;
    record?: Partial<RekapRecord> | null;
    isSelf?: boolean;
  }): boolean {
    if (!meta) return false;
    if (meta.isSelf) return true;
    const myTabId = this.getTabId();
    if (meta.sourceClientId && meta.sourceClientId === myTabId) return true;
    if (meta.record?.lastClientId && meta.record.lastClientId === myTabId) return true;
    if (meta.sourceMutationId && this.isOwnMutation(meta.sourceMutationId)) return true;
    if (meta.record?.lastMutationId && this.isOwnMutation(meta.record.lastMutationId)) return true;
    return false;
  }

  isSameDeviceEvent(meta?: {
    sourceDeviceId?: string | null;
    record?: Partial<RekapRecord> | null;
    isSameDevice?: boolean;
  }): boolean {
    if (!meta) return false;
    if (meta.isSameDevice) return true;
    const myDeviceId = this.getDeviceId();
    if (meta.sourceDeviceId && meta.sourceDeviceId === myDeviceId) return true;
    if (meta.record?.lastDeviceId && meta.record.lastDeviceId === myDeviceId) return true;
    return false;
  }

  resetForTests(): void {
    this.queues.clear();
    this.activeCounts.clear();
    this.knownUpdatedAt.clear();
    this.ownMutations.length = 0;
    this.ownMutationSet.clear();
  }
}

export const recordSaveCoordinator = new RecordSaveCoordinator();

let sharedBroadcastChannel: BroadcastChannel | null = null;
let broadcastChannelUnavailable = false;

function getBroadcastChannel(): BroadcastChannel | null {
  if (broadcastChannelUnavailable) return null;
  if (typeof BroadcastChannel === 'undefined') {
    broadcastChannelUnavailable = true;
    return null;
  }
  if (!sharedBroadcastChannel) {
    try {
      sharedBroadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
    } catch {
      broadcastChannelUnavailable = true;
      return null;
    }
  }
  return sharedBroadcastChannel;
}

export function broadcastTabRecordUpdate(
  message: Omit<TabRecordSyncMessage, 'clientId' | 'deviceId' | 'timestamp'>
): void {
  const ch = getBroadcastChannel();
  if (!ch) return;
  try {
    const fullMessage: TabRecordSyncMessage = {
      ...message,
      clientId: recordSaveCoordinator.getTabId(),
      deviceId: recordSaveCoordinator.getDeviceId(),
      timestamp: new Date().toISOString(),
    };
    ch.postMessage(fullMessage);
  } catch {
    // ignore cross-tab broadcast failures
  }
}

export function subscribeTabRecordUpdates(
  listener: (message: TabRecordSyncMessage) => void
): () => void {
  const ch = getBroadcastChannel();
  if (!ch) return () => {};
  const handler = (event: MessageEvent<TabRecordSyncMessage>) => {
    const msg = event?.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.clientId === recordSaveCoordinator.getTabId()) return;
    listener(msg);
  };
  ch.addEventListener('message', handler);
  return () => {
    ch.removeEventListener('message', handler);
  };
}
