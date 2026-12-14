import type { FirebaseApp } from 'firebase/app';
import {
  CACHE_SIZE_UNLIMITED,
  collection,
  doc,
  documentId,
  type Firestore,
  getDoc,
  getDocFromCache,
  getDocs,
  initializeFirestore,
  getFirestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
  query,
  where,
} from 'firebase/firestore';

export const FIRESTORE_IN_QUERY_MAX_IDS = 30;
export const DEFAULT_PERSISTENT_CACHE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB bounded local cache
export const DEFAULT_READ_CACHE_TTL_MS = 120_000;

export interface PersistentFirestoreClientOptions {
  /**
   * Defaults to 50 MB (`50 * 1024 * 1024`) for browser quota safety.
   * Pass `CACHE_SIZE_UNLIMITED` when unbounded IndexedDB LRU retention is desired.
   */
  cacheSizeBytes?: number;
}

/**
 * Configures Cloud Firestore with multi-tab IndexedDB persistence (`persistentLocalCache` +
 * `persistentMultipleTabManager`) and safe fallbacks (`memoryLocalCache` -> `getFirestore`)
 * for restricted webviews or SSR contexts. Always targets the explicit named database when provided.
 */
export function createPersistentFirestoreClient(
  app: FirebaseApp | null | undefined,
  databaseId?: string,
  options?: PersistentFirestoreClientOptions
): Firestore | null {
  if (!app) return null;
  const cleanDbId = databaseId && databaseId.trim() ? databaseId.trim() : undefined;
  const cacheSizeBytes =
    typeof options?.cacheSizeBytes === 'number'
      ? options.cacheSizeBytes
      : DEFAULT_PERSISTENT_CACHE_SIZE_BYTES;

  const localCache = persistentLocalCache({
    tabManager: persistentMultipleTabManager(),
    cacheSizeBytes: cacheSizeBytes === CACHE_SIZE_UNLIMITED ? CACHE_SIZE_UNLIMITED : cacheSizeBytes,
  });

  try {
    return cleanDbId
      ? initializeFirestore(app, { localCache }, cleanDbId)
      : initializeFirestore(app, { localCache });
  } catch (persistErr) {
    try {
      return cleanDbId
        ? initializeFirestore(app, { localCache: memoryLocalCache() }, cleanDbId)
        : initializeFirestore(app, { localCache: memoryLocalCache() });
    } catch {
      try {
        return cleanDbId ? getFirestore(app, cleanDbId) : getFirestore(app);
      } catch (fallbackErr) {
        console.warn('[FirestoreCache] Client initialization warning:', persistErr, fallbackErr);
        return null;
      }
    }
  }
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export interface BatchResolveOptions<T> {
  ttlMs?: number;
  bypassCache?: boolean;
  /**
   * Optional custom chunk fetcher used primarily for dependency injection in tests
   * or custom transport wrappers. Defaults to Firestore `where(documentId(), 'in', chunk)`.
   */
  fetchChunk?: (chunkIds: string[]) => Promise<Array<{ id: string; data: T | null }>>;
  onNetworkChunkFetched?: (info: { chunkSize: number; returnedDocsCount: number }) => void;
}

/**
 * Read-through L1 memory cache + in-flight deduplication + chunked `documentId() in [...]`
 * batch resolver designed to eliminate N+1 `getDoc()` cascades across community feeds,
 * peer-review queues, and delta-sync checks.
 */
export class FirestoreReadThroughCache {
  private readonly valueCache = new Map<string, CacheEntry<unknown>>();
  private readonly inFlight = new Map<string, Promise<unknown>>();

  private buildKey(collectionPath: string, docId: string): string {
    return `${collectionPath}::${docId}`;
  }

  getCached<T>(collectionPath: string, docId: string, nowMs = Date.now()): T | undefined {
    const key = this.buildKey(collectionPath, docId);
    const entry = this.valueCache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= nowMs) {
      this.valueCache.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  setCached<T>(
    collectionPath: string,
    docId: string,
    value: T,
    ttlMs = DEFAULT_READ_CACHE_TTL_MS,
    nowMs = Date.now()
  ): void {
    const key = this.buildKey(collectionPath, docId);
    this.valueCache.set(key, {
      value,
      expiresAt: nowMs + Math.max(1000, ttlMs),
    });
  }

  invalidate(collectionPath?: string, docId?: string): void {
    if (!collectionPath) {
      this.valueCache.clear();
      return;
    }
    if (docId) {
      this.valueCache.delete(this.buildKey(collectionPath, docId));
      return;
    }
    const prefix = `${collectionPath}::`;
    for (const key of Array.from(this.valueCache.keys())) {
      if (key.startsWith(prefix)) {
        this.valueCache.delete(key);
      }
    }
  }

  clear(): void {
    this.valueCache.clear();
    this.inFlight.clear();
  }

  /**
   * Reads a single document using L1 cache -> Firestore IndexedDB `getDocFromCache` (when
   * `preferLocalCache` is true) -> network `getDoc`, deduplicating concurrent requests.
   */
  async getDocumentCacheFirst<T extends Record<string, unknown>>(
    db: Firestore | null | undefined,
    collectionPath: string,
    docId: string,
    options?: {
      ttlMs?: number;
      bypassCache?: boolean;
      preferLocalCache?: boolean;
    }
  ): Promise<(T & { id: string }) | null> {
    if (!db || !docId) return null;
    const ttlMs = options?.ttlMs ?? DEFAULT_READ_CACHE_TTL_MS;
    const bypassCache = Boolean(options?.bypassCache);
    const key = this.buildKey(collectionPath, docId);

    if (!bypassCache) {
      const hit = this.getCached<(T & { id: string }) | null>(collectionPath, docId);
      if (hit !== undefined) return hit;
    } else {
      this.valueCache.delete(key);
    }

    const activeFlight = this.inFlight.get(key);
    if (activeFlight) {
      return activeFlight as Promise<(T & { id: string }) | null>;
    }

    const promise = (async () => {
      const ref = doc(db, collectionPath, docId);
      if (!bypassCache && options?.preferLocalCache !== false) {
        try {
          const cachedSnap = await getDocFromCache(ref);
          if (cachedSnap.exists()) {
            const val = { id: cachedSnap.id, ...(cachedSnap.data() as T) };
            this.setCached(collectionPath, docId, val, ttlMs);
            return val;
          }
        } catch {
          // Cache miss in IndexedDB; proceed to network/default getDoc
        }
      }

      const snap = await getDoc(ref);
      const val = snap.exists() ? ({ id: snap.id, ...(snap.data() as T) } as T & { id: string }) : null;
      if (val !== null) {
        this.setCached(collectionPath, docId, val, ttlMs);
      }
      return val;
    })().finally(() => {
      this.inFlight.delete(key);
    });

    this.inFlight.set(key, promise);
    return promise;
  }

  /**
   * Resolves up to any number of document IDs in a collection using L1 cache hits first,
   * deduplicating remaining IDs, and fetching missing documents in chunks of <= 30 via
   * `where(documentId(), 'in', chunk)` instead of N separate `getDoc()` roundtrips.
   */
  async batchResolveByIds<T extends Record<string, unknown>>(
    db: Firestore | null | undefined,
    collectionPath: string,
    ids: string[],
    options?: BatchResolveOptions<T>
  ): Promise<Map<string, (T & { id: string }) | null>> {
    const result = new Map<string, (T & { id: string }) | null>();
    const uniqueIds = Array.from(new Set(ids.map((id) => String(id || '').trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return result;

    const ttlMs = options?.ttlMs ?? DEFAULT_READ_CACHE_TTL_MS;
    const bypassCache = Boolean(options?.bypassCache);
    const missingIds: string[] = [];

    for (const id of uniqueIds) {
      if (!bypassCache) {
        const hit = this.getCached<(T & { id: string }) | null>(collectionPath, id);
        if (hit !== undefined) {
          result.set(id, hit);
          continue;
        }
      }
      missingIds.push(id);
    }

    if (missingIds.length === 0) {
      return result;
    }

    if (!db && !options?.fetchChunk) {
      return result;
    }

    const fetchChunkFn =
      options?.fetchChunk ||
      (async (chunkIds: string[]) => {
        const snap = await getDocs(
          query(collection(db!, collectionPath), where(documentId(), 'in', chunkIds))
        );
        const found = new Map<string, T>();
        snap.docs.forEach((d) => {
          found.set(d.id, d.data() as T);
        });
        return chunkIds.map((id) => ({
          id,
          data: found.has(id) ? found.get(id)! : null,
        }));
      });

    for (let i = 0; i < missingIds.length; i += FIRESTORE_IN_QUERY_MAX_IDS) {
      const chunk = missingIds.slice(i, i + FIRESTORE_IN_QUERY_MAX_IDS);
      const flightKey = `${collectionPath}::batch::${chunk.join(',')}`;
      let flight = this.inFlight.get(flightKey) as
        | Promise<Array<{ id: string; data: T | null }>>
        | undefined;
      if (!flight) {
        flight = fetchChunkFn(chunk)
          .then((rows) => {
            try {
              options?.onNetworkChunkFetched?.({
                chunkSize: chunk.length,
                returnedDocsCount: rows.filter((r) => r.data !== null).length,
              });
            } catch {
              // ignore diagnostics errors
            }
            return rows;
          })
          .finally(() => {
            this.inFlight.delete(flightKey);
          });
        this.inFlight.set(flightKey, flight);
      }

      const rows = await flight;
      for (const row of rows) {
        const value = row.data ? ({ id: row.id, ...row.data } as T & { id: string }) : null;
        result.set(row.id, value);
        // Cache resolved documents (and brief negative misses so missing IDs don't re-trigger loops)
        this.setCached(collectionPath, row.id, value, value ? ttlMs : Math.min(ttlMs, 30_000));
      }
    }

    return result;
  }
}

export const sharedFirestoreReadCache = new FirestoreReadThroughCache();
