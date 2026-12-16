import { readSafeJson, removeSafeKey, writeSafeJson } from '../firebase/safeStorage';
import { setStorageMetrics } from './observability';

export type CacheStoreName = 'publicCache' | 'userCache' | 'meta';
export type AllStoreName = CacheStoreName | 'actionQueue' | 'diagnostics';
export type CachePriority = 'critical' | 'normal' | 'low';

export interface StoredCacheRecord<T = unknown> {
  key: string;
  store: CacheStoreName;
  uid?: string;
  category: string;
  data: T;
  savedAt: number;
  lastAccessedAt: number;
  softRefreshAt: number;
  expiresAt: number;
  version: number;
  bytesEstimate: number;
  priority: CachePriority;
}

export interface SyncCheckpointRecord {
  key: string;
  store: 'meta';
  category: string;
  uid?: string;
  subKey?: string;
  lastSyncedAt: string;
  highWaterTimestamp: string;
  versionTag?: string;
  lastFullReconcileAt?: string;
  itemCount?: number;
  compositeIndexUnsupported?: boolean;
  updatedAt: number;
}

export type QueuedActionStatus =
  | 'SAVED_LOCALLY'
  | 'WAITING_FOR_CONNECTION'
  | 'UPLOADING'
  | 'SUBMITTED'
  | 'FAILED'
  | 'NEEDS_ATTENTION';

export type QueuedActionKind =
  | 'proof_submit'
  | 'connect_post'
  | 'mark_notification_read'
  | 'profile_update';

export interface StoredQueueItem {
  operationId: string;
  uid: string;
  kind: QueuedActionKind;
  title: string;
  status: QueuedActionStatus;
  statusLabel: string;
  payload: Record<string, any>;
  attempts: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  nextRetryAt?: number;
  bytesEstimate: number;
}

const DB_NAME = 'areuse_local_first_v1';
const DB_VERSION = 2;
export const DEFAULT_CACHE_BUDGET_BYTES = 10 * 1024 * 1024; // 10 MB cache budget

const FALLBACK_PREFIX = 'areuse_lf_fb_';
const memoryFallback = new Map<string, any>();

let dbPromise: Promise<IDBDatabase | null> | null = null;
let idbDisabled = false;

export function estimateBytes(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? json.length * 2 : 128;
  } catch {
    return 512;
  }
}

function hasIndexedDb(): boolean {
  if (idbDisabled) return false;
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
  } catch {
    return false;
  }
}

function disableIndexedDb(): void {
  idbDisabled = true;
  dbPromise = null;
}

async function openDatabase(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return null;
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    const resolveSafe = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      resolve(db);
    };
    const openTimer = setTimeout(() => {
      disableIndexedDb();
      resolveSafe(null);
    }, 3000);

    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains('publicCache')) {
            const pub = db.createObjectStore('publicCache', { keyPath: 'key' });
            pub.createIndex('category', 'category', { unique: false });
          }
          if (!db.objectStoreNames.contains('userCache')) {
            const usr = db.createObjectStore('userCache', { keyPath: 'key' });
            usr.createIndex('uid', 'uid', { unique: false });
            usr.createIndex('category', 'category', { unique: false });
          }
          if (!db.objectStoreNames.contains('actionQueue')) {
            const q = db.createObjectStore('actionQueue', { keyPath: 'operationId' });
            q.createIndex('uid', 'uid', { unique: false });
            q.createIndex('status', 'status', { unique: false });
          }
          if (!db.objectStoreNames.contains('meta')) {
            db.createObjectStore('meta', { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains('diagnostics')) {
            const diag = db.createObjectStore('diagnostics', { keyPath: 'id' });
            diag.createIndex('timestampMs', 'timestampMs', { unique: false });
            diag.createIndex('type', 'type', { unique: false });
            diag.createIndex('cycleId', 'cycleId', { unique: false });
            diag.createIndex('category', 'category', { unique: false });
          }
        } catch (upgradeErr) {
          console.warn('[LocalFirstDB] Upgrade note:', upgradeErr);
        }
      };

      req.onsuccess = () => {
        clearTimeout(openTimer);
        const db = req.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // ignore
          }
          dbPromise = null;
        };
        db.onclose = () => {
          disableIndexedDb();
        };
        db.onerror = () => {
          disableIndexedDb();
        };
        db.onabort = () => {
          disableIndexedDb();
        };
        resolveSafe(db);
      };

      req.onerror = () => {
        clearTimeout(openTimer);
        disableIndexedDb();
        resolveSafe(null);
      };

      req.onblocked = () => {
        clearTimeout(openTimer);
        disableIndexedDb();
        resolveSafe(null);
      };
    } catch {
      clearTimeout(openTimer);
      disableIndexedDb();
      resolveSafe(null);
    }
  });

  return dbPromise;
}

function makeFallbackKey(store: AllStoreName, id: string): string {
  return `${FALLBACK_PREFIX}${store}_${id}`;
}

function readFallback<T>(store: AllStoreName, id: string): T | null {
  const fk = makeFallbackKey(store, id);
  if (memoryFallback.has(fk)) {
    return memoryFallback.get(fk) as T;
  }
  const disk = readSafeJson<T>(fk);
  if (disk !== null) {
    memoryFallback.set(fk, disk);
  }
  return disk;
}

function writeFallback<T>(store: AllStoreName, id: string, value: T): void {
  const fk = makeFallbackKey(store, id);
  memoryFallback.set(fk, value);
  writeSafeJson(fk, value);
}

function deleteFallback(store: AllStoreName, id: string): void {
  const fk = makeFallbackKey(store, id);
  memoryFallback.delete(fk);
  removeSafeKey(fk);
}

function listFallbackByStore<T>(store: AllStoreName): T[] {
  const prefix = `${FALLBACK_PREFIX}${store}_`;
  const map = new Map<string, T>();

  for (const [k, v] of memoryFallback.entries()) {
    if (k.startsWith(prefix) && v) {
      map.set(k, v as T);
    }
  }

  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k && k.startsWith(prefix) && !map.has(k)) {
          const parsed = readSafeJson<T>(k);
          if (parsed) {
            map.set(k, parsed);
            memoryFallback.set(k, parsed);
          }
        }
      }
    }
  } catch {
    // ignore storage access issues
  }

  return Array.from(map.values());
}

function runIdbRequest<T>(fn: (db: IDBDatabase) => IDBRequest<T>): Promise<T | null> {
  return openDatabase().then((db) => {
    if (!db) return null;
    return new Promise<T | null>((resolve) => {
      try {
        const req = fn(db);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => {
          disableIndexedDb();
          resolve(null);
        };
      } catch {
        disableIndexedDb();
        resolve(null);
      }
    });
  });
}

function runIdbTransaction(
  storeNames: AllStoreName[],
  mode: IDBTransactionMode,
  executor: (tx: IDBTransaction) => void
): Promise<boolean> {
  return openDatabase().then((db) => {
    if (!db) return false;
    return new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(storeNames, mode);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => {
          disableIndexedDb();
          resolve(false);
        };
        tx.onabort = () => {
          disableIndexedDb();
          resolve(false);
        };
        executor(tx);
      } catch {
        disableIndexedDb();
        resolve(false);
      }
    });
  });
}

export async function getStoreRecord<T>(
  store: CacheStoreName,
  key: string
): Promise<StoredCacheRecord<T> | null> {
  const db = await openDatabase();
  if (!db) {
    return readFallback<StoredCacheRecord<T>>(store, key);
  }

  const fromIdb = await runIdbRequest<StoredCacheRecord<T>>((database) =>
    database.transaction([store], 'readonly').objectStore(store).get(key)
  );
  if (fromIdb && typeof fromIdb === 'object') {
    return fromIdb;
  }
  return readFallback<StoredCacheRecord<T>>(store, key);
}

export async function putStoreRecord<T>(
  record: StoredCacheRecord<T>
): Promise<void> {
  const db = await openDatabase();
  if (!db) {
    writeFallback(record.store, record.key, record);
    await enforceStorageBudget();
    return;
  }

  const ok = await runIdbTransaction([record.store], 'readwrite', (tx) => {
    tx.objectStore(record.store).put(record);
  });
  if (!ok) {
    writeFallback(record.store, record.key, record);
  }
  await enforceStorageBudget();
}

export async function deleteStoreRecord(
  store: CacheStoreName,
  key: string
): Promise<void> {
  deleteFallback(store, key);
  await runIdbTransaction([store], 'readwrite', (tx) => {
    tx.objectStore(store).delete(key);
  });
}

export async function listStoreRecords<T = unknown>(
  store: CacheStoreName
): Promise<Array<StoredCacheRecord<T>>> {
  const db = await openDatabase();
  if (!db) {
    return listFallbackByStore<StoredCacheRecord<T>>(store);
  }
  const res = await runIdbRequest<Array<StoredCacheRecord<T>>>((database) =>
    database.transaction([store], 'readonly').objectStore(store).getAll()
  );
  if (Array.isArray(res)) return res;
  return listFallbackByStore<StoredCacheRecord<T>>(store);
}

export async function getMetaRecord<T = SyncCheckpointRecord>(key: string): Promise<T | null> {
  if (!key) return null;
  const db = await openDatabase();
  if (!db) {
    return readFallback<T>('meta', key);
  }
  const fromIdb = await runIdbRequest<T>((database) =>
    database.transaction(['meta'], 'readonly').objectStore('meta').get(key)
  );
  if (fromIdb && typeof fromIdb === 'object') {
    return fromIdb;
  }
  return readFallback<T>('meta', key);
}

export async function putMetaRecord<T extends { key: string; store: 'meta' }>(record: T): Promise<void> {
  if (!record?.key) return;
  const db = await openDatabase();
  if (!db) {
    writeFallback('meta', record.key, record);
    return;
  }
  const ok = await runIdbTransaction(['meta'], 'readwrite', (tx) => {
    tx.objectStore('meta').put(record);
  });
  if (!ok) {
    writeFallback('meta', record.key, record);
  }
}

export async function deleteMetaRecord(key: string): Promise<void> {
  if (!key) return;
  deleteFallback('meta', key);
  await runIdbTransaction(['meta'], 'readwrite', (tx) => {
    tx.objectStore('meta').delete(key);
  });
}

export async function listMetaRecords<T = SyncCheckpointRecord>(): Promise<T[]> {
  const db = await openDatabase();
  if (!db) {
    return listFallbackByStore<T>('meta');
  }
  const res = await runIdbRequest<T[]>((database) =>
    database.transaction(['meta'], 'readonly').objectStore('meta').getAll()
  );
  if (Array.isArray(res)) return res;
  return listFallbackByStore<T>('meta');
}

export async function clearUserMetaByUid(uid: string): Promise<void> {
  if (!uid) return;
  const fallbackItems = listFallbackByStore<SyncCheckpointRecord>('meta');
  fallbackItems.forEach((item) => {
    if (item?.uid === uid || item?.key?.startsWith(`sync_meta:${uid}:`)) {
      deleteFallback('meta', item.key);
    }
  });

  const db = await openDatabase();
  if (!db) return;

  const allMeta = await listMetaRecords<SyncCheckpointRecord>();
  const keysToDelete = allMeta
    .filter((item) => item?.uid === uid || item?.key?.startsWith(`sync_meta:${uid}:`))
    .map((item) => item.key);

  if (keysToDelete.length > 0) {
    await runIdbTransaction(['meta'], 'readwrite', (tx) => {
      const store = tx.objectStore('meta');
      keysToDelete.forEach((k) => store.delete(k));
    });
  }
}

export async function clearUserCacheByUid(uid: string): Promise<void> {
  if (!uid) return;
  await clearUserMetaByUid(uid).catch(() => {});
  const fallbackItems = listFallbackByStore<StoredCacheRecord>('userCache');
  fallbackItems.forEach((item) => {
    if (item?.uid === uid || item?.key?.startsWith(`${uid}:`)) {
      deleteFallback('userCache', item.key);
    }
  });

  const db = await openDatabase();
  if (!db) return;

  const allUser = await listStoreRecords('userCache');
  const keysToDelete = allUser
    .filter((item) => item?.uid === uid || item?.key?.startsWith(`${uid}:`))
    .map((item) => item.key);

  if (keysToDelete.length > 0) {
    await runIdbTransaction(['userCache'], 'readwrite', (tx) => {
      const store = tx.objectStore('userCache');
      keysToDelete.forEach((k) => store.delete(k));
    });
  }
}

export async function clearAllUserCacheStore(): Promise<void> {
  const metaFallback = listFallbackByStore<SyncCheckpointRecord>('meta');
  metaFallback.forEach((item) => {
    if (item?.uid && item?.key) deleteFallback('meta', item.key);
  });
  const allMeta = await listMetaRecords<SyncCheckpointRecord>().catch(() => []);
  const userMetaKeys = allMeta.filter((m) => Boolean(m?.uid)).map((m) => m.key);
  if (userMetaKeys.length > 0) {
    await runIdbTransaction(['meta'], 'readwrite', (tx) => {
      const store = tx.objectStore('meta');
      userMetaKeys.forEach((k) => store.delete(k));
    });
  }

  const fallbackItems = listFallbackByStore<StoredCacheRecord>('userCache');
  fallbackItems.forEach((item) => {
    if (item?.key) deleteFallback('userCache', item.key);
  });

  await runIdbTransaction(['userCache'], 'readwrite', (tx) => {
    tx.objectStore('userCache').clear();
  });
}

export async function getQueueItem(operationId: string): Promise<StoredQueueItem | null> {
  const db = await openDatabase();
  if (!db) {
    return readFallback<StoredQueueItem>('actionQueue', operationId);
  }
  const fromIdb = await runIdbRequest<StoredQueueItem>((database) =>
    database.transaction(['actionQueue'], 'readonly').objectStore('actionQueue').get(operationId)
  );
  return fromIdb || readFallback<StoredQueueItem>('actionQueue', operationId);
}

export async function putQueueItem(item: StoredQueueItem): Promise<void> {
  const db = await openDatabase();
  if (!db) {
    writeFallback('actionQueue', item.operationId, item);
    return;
  }
  const ok = await runIdbTransaction(['actionQueue'], 'readwrite', (tx) => {
    tx.objectStore('actionQueue').put(item);
  });
  if (!ok) {
    writeFallback('actionQueue', item.operationId, item);
  }
}

export async function deleteQueueItem(operationId: string): Promise<void> {
  deleteFallback('actionQueue', operationId);
  await runIdbTransaction(['actionQueue'], 'readwrite', (tx) => {
    tx.objectStore('actionQueue').delete(operationId);
  });
}

export async function listQueueItems(uid?: string): Promise<StoredQueueItem[]> {
  const db = await openDatabase();
  let all: StoredQueueItem[] | null = null;
  if (db) {
    all = await runIdbRequest<StoredQueueItem[]>((database) =>
      database.transaction(['actionQueue'], 'readonly').objectStore('actionQueue').getAll()
    );
  }
  const resolved = Array.isArray(all)
    ? all
    : listFallbackByStore<StoredQueueItem>('actionQueue');
  const filtered = uid ? resolved.filter((item) => item?.uid === uid) : resolved;
  return filtered.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export async function getEffectiveBudgetBytes(): Promise<number> {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      if (typeof est.quota === 'number' && est.quota > 0) {
        // Stay comfortably within 25% of origin quota, capped at DEFAULT_CACHE_BUDGET_BYTES
        return Math.max(
          512 * 1024,
          Math.min(DEFAULT_CACHE_BUDGET_BYTES, Math.floor(est.quota * 0.25))
        );
      }
    }
  } catch {
    // ignore browser restriction
  }
  return DEFAULT_CACHE_BUDGET_BYTES;
}

export function isBudgetProtectedRecord(rec: StoredCacheRecord<any>): boolean {
  if (!rec) return false;
  const storeName = String(rec.store);
  if (storeName === 'actionQueue' || storeName === 'meta' || storeName === 'diagnostics') {
    return true;
  }
  if (rec.category === 'profileDisplay' && rec.priority === 'critical') {
    return true;
  }
  if (rec.category === 'userProfile' && rec.priority === 'critical') {
    return true;
  }
  if (rec.category === 'systemStats') {
    return true;
  }
  return false;
}

/**
 * Enforces origin cache storage budget strictly across `publicCache` and `userCache`.
 * Unsynced `actionQueue` operations, `meta` checkpoints/bio states, and `diagnostics`
 * live in separate stores and are NEVER subject to budget eviction.
 */
export async function enforceStorageBudget(customBudgetBytes?: number): Promise<number> {
  const budget = customBudgetBytes && customBudgetBytes > 0
    ? customBudgetBytes
    : await getEffectiveBudgetBytes();
  const [pubRecords, userRecords] = await Promise.all([
    listStoreRecords('publicCache'),
    listStoreRecords('userCache'),
  ]);
  const allRecords = [...pubRecords, ...userRecords].filter(Boolean);
  let totalBytes = allRecords.reduce((sum, rec) => sum + (Number(rec.bytesEstimate) || 0), 0);
  const now = Date.now();

  // First remove strictly expired cache entries
  for (const rec of allRecords) {
    if (rec.expiresAt > 0 && rec.expiresAt <= now) {
      await deleteStoreRecord(rec.store, rec.key);
      totalBytes -= Number(rec.bytesEstimate) || 0;
    }
  }

  if (totalBytes > budget) {
    const priorityRank: Record<CachePriority, number> = {
      low: 0,
      normal: 1,
      critical: 2,
    };
    const candidates = allRecords
      .filter((rec) => rec.expiresAt > now)
      .sort((a, b) => {
        const pDiff = (priorityRank[a.priority] ?? 1) - (priorityRank[b.priority] ?? 1);
        if (pDiff !== 0) return pDiff;
        return (a.lastAccessedAt || a.savedAt || 0) - (b.lastAccessedAt || b.savedAt || 0);
      });

    for (const candidate of candidates) {
      if (totalBytes <= budget * 0.85) break;
      if (isBudgetProtectedRecord(candidate)) {
        continue;
      }
      await deleteStoreRecord(candidate.store, candidate.key);
      totalBytes -= Number(candidate.bytesEstimate) || 0;
    }
  }

  const finalBytes = Math.max(0, totalBytes);
  setStorageMetrics(finalBytes, budget);
  return finalBytes;
}

export async function putDiagnosticRecord<T extends { id: string }>(record: T): Promise<void> {
  if (!record?.id) return;
  try {
    const db = await openDatabase();
    if (!db) {
      memoryFallback.set(makeFallbackKey('diagnostics', record.id), record);
      return;
    }
    const ok = await runIdbTransaction(['diagnostics'], 'readwrite', (tx) => {
      tx.objectStore('diagnostics').put(record);
    });
    if (!ok) {
      memoryFallback.set(makeFallbackKey('diagnostics', record.id), record);
    }
  } catch {
    // Diagnostic storage must never fail or crash application flow
  }
}

export async function listDiagnosticRecords<T = unknown>(): Promise<T[]> {
  try {
    const db = await openDatabase();
    if (!db) {
      return listFallbackByStore<T>('diagnostics');
    }
    const res = await runIdbRequest<T[]>((database) =>
      database.transaction(['diagnostics'], 'readonly').objectStore('diagnostics').getAll()
    );
    if (Array.isArray(res)) return res;
    return listFallbackByStore<T>('diagnostics');
  } catch {
    return listFallbackByStore<T>('diagnostics');
  }
}

export async function deleteDiagnosticRecords(ids: string[]): Promise<void> {
  if (!Array.isArray(ids) || ids.length === 0) return;
  try {
    ids.forEach((id) => deleteFallback('diagnostics', id));
    const db = await openDatabase();
    if (!db) return;
    await runIdbTransaction(['diagnostics'], 'readwrite', (tx) => {
      const store = tx.objectStore('diagnostics');
      ids.forEach((id) => store.delete(id));
    });
  } catch {
    // ignore cleanup failures
  }
}

export async function clearDiagnosticRecords(): Promise<void> {
  try {
    const fb = listFallbackByStore<{ id?: string }>('diagnostics');
    fb.forEach((rec) => {
      if (rec?.id) deleteFallback('diagnostics', rec.id);
    });
    const db = await openDatabase();
    if (!db) return;
    await runIdbTransaction(['diagnostics'], 'readwrite', (tx) => {
      tx.objectStore('diagnostics').clear();
    });
  } catch {
    // ignore cleanup failures
  }
}

export async function resetLocalFirstDatabaseForTests(): Promise<void> {
  for (const key of Array.from(memoryFallback.keys())) {
    if (key.startsWith(FALLBACK_PREFIX)) {
      memoryFallback.delete(key);
      removeSafeKey(key);
    }
  }
  const db = await openDatabase();
  if (!db) return;
  await runIdbTransaction(['publicCache', 'userCache', 'actionQueue', 'meta', 'diagnostics'], 'readwrite', (tx) => {
    tx.objectStore('publicCache').clear();
    tx.objectStore('userCache').clear();
    tx.objectStore('actionQueue').clear();
    tx.objectStore('meta').clear();
    if (tx.objectStoreNames.contains('diagnostics')) {
      tx.objectStore('diagnostics').clear();
    }
  });
  setStorageMetrics(0);
}
