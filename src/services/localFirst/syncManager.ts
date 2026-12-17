import {
  AppNotification,
  Challenge,
  CommunityPost,
  ConnectComment,
  Prize,
  ProofSubmission,
} from '../../types';
import {
  deleteMetaRecord,
  getMetaRecord,
  putMetaRecord,
  SyncCheckpointRecord,
} from './indexedDbStore';
import {
  CACHE_POLICIES,
  CacheCategory,
  getCachedCategory,
  markCategoryStale,
  patchCachedCategory,
  setCachedCategory,
  touchCachedCategoryFreshness,
} from './cacheManager';
import {
  DataFreshness,
  recordBackgroundSync,
  recordDeduplicatedRequest,
  recordFailedSync,
  recordIncrementalSync,
  recordStaticVersionSkip,
  recordSyncLifecycle,
  setCategoryFreshness,
} from './observability';
import { recordDiagnosticEvent } from './diagnosticsEngine';
import {
  CONNECT_CACHE_MAX_POSTS,
  CONNECT_DELTA_CHECK_COOLDOWN_MS,
  CONNECT_FEED_PAGE_SIZE,
  CONNECT_FULL_RECONCILE_INTERVAL_MS,
  computeConnectHighWaterTimestamp,
  getConnectPaginationCursorFromPosts,
  isConnectDeltaCooldownActive,
  mergeCommunityPostsPage,
  mergeConnectPage1Delta,
} from '../../utils/connectUtils';

export interface SyncStatusSnapshot {
  isOnline: boolean;
  quotaCircuitOpen: boolean;
  quotaCooldownUntil: number;
  isSyncing: boolean;
  lastSyncAt: string | null;
}

const DEFAULT_QUOTA_COOLDOWN_MS = 5 * 60 * 1000;

let quotaCooldownUntil = 0;
let activeSyncOperations = 0;
let lastSyncAt: string | null = null;
let listenersInitialized = false;

const statusListeners = new Set<(snapshot: SyncStatusSnapshot) => void>();
const reconnectCallbacks = new Set<() => void>();

export function isDeviceOnline(): boolean {
  if (typeof navigator === 'undefined') return true;
  if (typeof navigator.onLine === 'boolean') return navigator.onLine;
  return true;
}

export function isQuotaCircuitOpen(): boolean {
  return quotaCooldownUntil > Date.now();
}

export function tripQuotaCircuit(cooldownMs = DEFAULT_QUOTA_COOLDOWN_MS): void {
  quotaCooldownUntil = Math.max(quotaCooldownUntil, Date.now() + cooldownMs);
  emitSyncStatus();
}

export function resetQuotaCircuit(): void {
  if (quotaCooldownUntil !== 0) {
    quotaCooldownUntil = 0;
    emitSyncStatus();
  }
}

export function getSyncStatusSnapshot(): SyncStatusSnapshot {
  return {
    isOnline: isDeviceOnline(),
    quotaCircuitOpen: isQuotaCircuitOpen(),
    quotaCooldownUntil,
    isSyncing: activeSyncOperations > 0,
    lastSyncAt,
  };
}

function emitSyncStatus(): void {
  const snap = getSyncStatusSnapshot();
  statusListeners.forEach((fn) => {
    try {
      fn(snap);
    } catch {
      // ignore subscriber errors
    }
  });
}

export function subscribeSyncStatus(
  listener: (snapshot: SyncStatusSnapshot) => void
): () => void {
  ensureConnectivityListeners();
  statusListeners.add(listener);
  listener(getSyncStatusSnapshot());
  return () => {
    statusListeners.delete(listener);
  };
}

export function registerReconnectHandler(handler: () => void): () => void {
  ensureConnectivityListeners();
  reconnectCallbacks.add(handler);
  return () => {
    reconnectCallbacks.delete(handler);
  };
}

export function ensureConnectivityListeners(): void {
  if (listenersInitialized || typeof window === 'undefined') return;
  listenersInitialized = true;

  window.addEventListener('online', () => {
    emitSyncStatus();
    reconnectCallbacks.forEach((fn) => {
      try {
        fn();
      } catch {
        // ignore reconnect callback failure
      }
    });
  });

  window.addEventListener('offline', () => {
    recordDiagnosticEvent({
      type: 'OFFLINE_MODE_ACTIVATED',
      status: 'warn',
      origin: 'syncManager.networkListener',
      details: { navigatorOnline: false },
    });
    emitSyncStatus();
  });
}

export async function shouldFetchCategory(
  category: CacheCategory,
  options?: { uid?: string; force?: boolean }
): Promise<boolean> {
  if (!isDeviceOnline()) {
    const cached = await getCachedCategory(category, { uid: options?.uid });
    setCategoryFreshness(category, {
      freshness: cached ? 'offline' : 'unavailable',
      updatedAt: cached?.updatedAtIso,
      source: cached?.source || 'none',
    });
    return false;
  }

  if (options?.force) return true;

  if (isQuotaCircuitOpen()) {
    const cached = await getCachedCategory(category, { uid: options?.uid });
    if (cached) {
      setCategoryFreshness(category, {
        freshness: 'stale',
        updatedAt: cached.updatedAtIso,
        source: cached.source,
      });
      return false;
    }
  }

  const cached = await getCachedCategory(category, { uid: options?.uid });
  if (!cached) return true;
  return cached.freshness !== 'fresh';
}

export async function runTrackedBackgroundSync<T>(fn: () => Promise<T>): Promise<T> {
  activeSyncOperations += 1;
  emitSyncStatus();
  try {
    const res = await fn();
    lastSyncAt = new Date().toISOString();
    recordBackgroundSync();
    return res;
  } catch (err) {
    recordFailedSync();
    throw err;
  } finally {
    activeSyncOperations = Math.max(0, activeSyncOperations - 1);
    emitSyncStatus();
  }
}

export async function isPublicCategoryFresh(category: CacheCategory): Promise<boolean> {
  const cached = await getCachedCategory(category);
  if (!cached) return false;
  const policy = CACHE_POLICIES[category];
  return Date.now() - cached.savedAt < policy.softTtlMs;
}

// ---------------------------------------------------------------------------
// Event-Driven Local Cache Patchers (avoid re-fetching entire collections)
// ---------------------------------------------------------------------------

export async function patchChallengeInLocalCache(challenge: Challenge): Promise<void> {
  await patchCachedCategory<Challenge[]>('challenges', (current) => {
    if (!Array.isArray(current)) return [challenge];
    const filtered = current.filter((c) => c.id !== challenge.id);
    return [challenge, ...filtered].sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );
  });
}

export async function removeChallengeFromLocalCache(challengeId: string): Promise<void> {
  await patchCachedCategory<Challenge[]>('challenges', (current) => {
    if (!Array.isArray(current)) return null;
    return current.filter((c) => c.id !== challengeId);
  });
}

export async function patchPrizeInLocalCache(prize: Prize): Promise<void> {
  await patchCachedCategory<Prize[]>('prizes', (current) => {
    if (!Array.isArray(current)) return [prize];
    const filtered = current.filter((p) => p.id !== prize.id);
    return [prize, ...filtered].sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );
  });
}

export async function removePrizeFromLocalCache(prizeId: string): Promise<void> {
  await patchCachedCategory<Prize[]>('prizes', (current) => {
    if (!Array.isArray(current)) return null;
    return current.filter((p) => p.id !== prizeId);
  });
}

export async function prependCommunityPostInLocalCache(post: CommunityPost): Promise<void> {
  await patchCachedCategory<{ posts: CommunityPost[]; hasMore?: boolean }>(
    'connectPostsPage1',
    (current) => {
      const existing = current?.posts || [];
      const next = mergeCommunityPostsPage(existing, [post]).slice(0, 60);
      return { posts: next, hasMore: current?.hasMore };
    }
  );
}

export async function patchCommunityPostReactionsInLocalCache(
  postId: string,
  reactions: Record<string, string[]>
): Promise<void> {
  const likesCount = Object.values(reactions).reduce((sum, list) => sum + list.length, 0);
  await patchCachedCategory<{ posts: CommunityPost[]; hasMore?: boolean }>(
    'connectPostsPage1',
    (current) => {
      if (!current?.posts) return null;
      return {
        ...current,
        posts: current.posts.map((p) =>
          p.id === postId ? { ...p, reactions, likesCount } : p
        ),
      };
    }
  );
}

export async function patchCommunityPostPinInLocalCache(
  postId: string,
  isPinned: boolean,
  pinnedAt?: string | null,
  pinnedBy?: string | null
): Promise<void> {
  await patchCachedCategory<{ posts: CommunityPost[]; hasMore?: boolean }>(
    'connectPostsPage1',
    (current) => {
      if (!current?.posts) return null;
      return {
        ...current,
        posts: current.posts.map((p) =>
          p.id === postId
            ? {
                ...p,
                isPinned,
                pinnedAt: pinnedAt ?? undefined,
                pinnedBy: pinnedBy ?? undefined,
              }
            : p
        ),
      };
    }
  );
}

export async function patchCommunityPostCommentCountInLocalCache(
  postId: string,
  delta: number
): Promise<void> {
  await patchCachedCategory<{ posts: CommunityPost[]; hasMore?: boolean }>(
    'connectPostsPage1',
    (current) => {
      if (!current?.posts) return null;
      return {
        ...current,
        posts: current.posts.map((p) =>
          p.id === postId
            ? { ...p, commentCount: Math.max(0, (Number(p.commentCount) || 0) + delta) }
            : p
        ),
      };
    }
  );
}

export async function patchPostCommentInLocalCache(
  postId: string,
  comment: ConnectComment
): Promise<void> {
  if (!postId || !comment?.id) return;
  await patchCachedCategory<ConnectComment[]>(
    'postComments',
    (current) => {
      const list = Array.isArray(current) ? current : [];
      return [...list.filter((c) => c.id !== comment.id), comment].sort(
        (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
      );
    },
    { subKey: postId }
  );
  await patchCommunityPostCommentCountInLocalCache(postId, 1);
}

export async function removePostCommentFromLocalCache(
  postId: string,
  commentId: string
): Promise<void> {
  if (!postId || !commentId) return;
  await patchCachedCategory<ConnectComment[]>(
    'postComments',
    (current) => {
      if (!Array.isArray(current)) return null;
      return current.filter((c) => c.id !== commentId);
    },
    { subKey: postId }
  );
  await patchCommunityPostCommentCountInLocalCache(postId, -1);
}

export async function removeCommunityPostFromLocalCache(postId: string): Promise<void> {
  await patchCachedCategory<{ posts: CommunityPost[]; hasMore?: boolean }>(
    'connectPostsPage1',
    (current) => {
      if (!current?.posts) return null;
      return {
        ...current,
        posts: current.posts.filter((p) => p.id !== postId),
      };
    }
  );
}

export async function patchUserSubmissionInLocalCache(
  uid: string,
  submission: ProofSubmission
): Promise<void> {
  if (!uid || !submission?.id) return;
  await patchCachedCategory<ProofSubmission[]>(
    'userSubmissions',
    (current) => {
      const list = Array.isArray(current) ? current : [];
      return [submission, ...list.filter((s) => s.id !== submission.id)].sort(
        (a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime()
      );
    },
    { uid }
  );
}

export async function patchAdminSubmissionInLocalCache(
  uid: string,
  submission: ProofSubmission
): Promise<void> {
  if (!uid || !submission?.id) return;
  await patchCachedCategory<ProofSubmission[]>(
    'adminSubmissions',
    (current) => {
      if (!Array.isArray(current)) return null;
      return [submission, ...current.filter((s) => s.id !== submission.id)].sort(
        (a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime()
      );
    },
    { uid }
  );
}

export async function patchNotificationReadInLocalCache(
  uid: string,
  notificationId?: string
): Promise<void> {
  if (!uid) return;
  await patchCachedCategory<AppNotification[]>(
    'notifications',
    (current) => {
      if (!Array.isArray(current)) return null;
      return current.map((n) =>
        !notificationId || n.id === notificationId ? { ...n, read: true } : n
      );
    },
    { uid }
  );
}

export async function invalidatePublicDataForAdminMutation(): Promise<void> {
  await Promise.all([
    markCategoryStale('challenges'),
    markCategoryStale('prizes'),
    markCategoryStale('rankings'),
    markCategoryStale('orgProfile'),
    markCategoryStale('impactSettings'),
  ]);
}

// ---------------------------------------------------------------------------
// Persistent Meta-Store Sync Checkpoint Registry & Incremental Sync Engine
// ---------------------------------------------------------------------------

const inFlightIncrementalSyncs = new Map<string, Promise<any>>();

export function buildCheckpointKey(
  category: CacheCategory,
  options?: { uid?: string; subKey?: string }
): string {
  const policy = CACHE_POLICIES[category];
  if (policy.store === 'userCache') {
    const cleanUid = (options?.uid || '').trim();
    return options?.subKey
      ? `sync_meta:${cleanUid}:${category}:${options.subKey}`
      : `sync_meta:${cleanUid}:${category}`;
  }
  return options?.subKey ? `sync_meta:${category}:${options.subKey}` : `sync_meta:${category}`;
}

export async function getSyncCheckpoint(
  category: CacheCategory,
  options?: { uid?: string; subKey?: string }
): Promise<SyncCheckpointRecord | null> {
  const policy = CACHE_POLICIES[category];
  if (policy.store === 'userCache' && !options?.uid) return null;
  const key = buildCheckpointKey(category, options);
  return getMetaRecord<SyncCheckpointRecord>(key);
}

export async function commitSyncCheckpoint(
  category: CacheCategory,
  update: {
    highWaterTimestamp?: string;
    versionTag?: string;
    lastFullReconcileAt?: string;
    itemCount?: number;
    compositeIndexUnsupported?: boolean;
    syncedAt?: string;
  },
  options?: { uid?: string; subKey?: string }
): Promise<SyncCheckpointRecord | null> {
  const policy = CACHE_POLICIES[category];
  if (policy.store === 'userCache' && !options?.uid) return null;
  const key = buildCheckpointKey(category, options);
  const existing = await getMetaRecord<SyncCheckpointRecord>(key);
  const nowIso = update.syncedAt || new Date().toISOString();
  const next: SyncCheckpointRecord = {
    key,
    store: 'meta',
    category,
    ...(policy.store === 'userCache' && options?.uid ? { uid: options.uid } : {}),
    ...(options?.subKey ? { subKey: options.subKey } : {}),
    lastSyncedAt: nowIso,
    highWaterTimestamp:
      update.highWaterTimestamp !== undefined
        ? update.highWaterTimestamp
        : existing?.highWaterTimestamp || '',
    ...(update.versionTag !== undefined
      ? { versionTag: update.versionTag }
      : existing?.versionTag
      ? { versionTag: existing.versionTag }
      : {}),
    ...(update.lastFullReconcileAt !== undefined
      ? { lastFullReconcileAt: update.lastFullReconcileAt }
      : existing?.lastFullReconcileAt
      ? { lastFullReconcileAt: existing.lastFullReconcileAt }
      : {}),
    ...(update.itemCount !== undefined
      ? { itemCount: update.itemCount }
      : existing?.itemCount !== undefined
      ? { itemCount: existing.itemCount }
      : {}),
    ...(update.compositeIndexUnsupported !== undefined
      ? { compositeIndexUnsupported: update.compositeIndexUnsupported }
      : existing?.compositeIndexUnsupported
      ? { compositeIndexUnsupported: existing.compositeIndexUnsupported }
      : {}),
    updatedAt: Date.now(),
  };
  await putMetaRecord(next);
  return next;
}

export async function clearSyncCheckpoint(
  category: CacheCategory,
  options?: { uid?: string; subKey?: string }
): Promise<void> {
  const key = buildCheckpointKey(category, options);
  await deleteMetaRecord(key);
}

export function computeMaxIsoTimestamp<T>(
  items: T[],
  extractor: (item: T) => Array<string | undefined | null>
): string {
  let maxMs = 0;
  let maxIso = '';
  for (const item of items) {
    const candidates = extractor(item);
    for (const raw of candidates) {
      if (!raw || typeof raw !== 'string') continue;
      const ms = Date.parse(raw);
      if (Number.isFinite(ms) && ms > maxMs) {
        maxMs = ms;
        maxIso = raw;
      }
    }
  }
  return maxIso;
}

export function mergeRecordsById<T extends { id: string }>(
  existing: T[],
  deltas: T[],
  options?: {
    deletedIds?: Iterable<string>;
    sortBy?: (a: T, b: T) => number;
    maxItems?: number;
  }
): T[] {
  const map = new Map<string, T>();
  for (const item of existing) {
    if (item && item.id) map.set(item.id, item);
  }
  for (const delta of deltas) {
    if (delta && delta.id) {
      const prev = map.get(delta.id);
      map.set(delta.id, prev ? { ...prev, ...delta } : delta);
    }
  }
  if (options?.deletedIds) {
    for (const delId of options.deletedIds) {
      if (delId) map.delete(delId);
    }
  }
  let merged = Array.from(map.values());
  if (options?.sortBy) {
    merged = merged.sort(options.sortBy);
  }
  if (typeof options?.maxItems === 'number' && options.maxItems > 0 && merged.length > options.maxItems) {
    merged = merged.slice(0, options.maxItems);
  }
  return merged;
}

export interface IncrementalDeltaResult<T> {
  items: T[];
  deletedIds?: string[];
  highWaterTimestamp?: string;
  compositeIndexUnsupported?: boolean;
  /** Optional escape hatch when delta mode discovered full fetch was necessary */
  replacedAll?: boolean;
}

export interface IncrementalSyncOptions<T extends { id: string }> {
  category: CacheCategory;
  uid?: string;
  subKey?: string;
  force?: boolean;
  forceFullReconcile?: boolean;
  reconcileIntervalMs?: number;
  maxItems?: number;
  sortBy?: (a: T, b: T) => number;
  extractTimestamps: (item: T) => Array<string | undefined | null>;
  fetchFull: (checkpoint: SyncCheckpointRecord | null) => Promise<{
    items: T[];
    highWaterTimestamp?: string;
    versionTag?: string;
  }>;
  fetchDelta: (
    highWaterTimestamp: string,
    existingItems: T[],
    checkpoint: SyncCheckpointRecord
  ) => Promise<IncrementalDeltaResult<T>>;
  /** Optional version check before hitting delta/full queries (returns true/'unchanged' -> 0 reads, 'unavailable' -> run delta) */
  checkVersionUnchanged?: (
    checkpoint: SyncCheckpointRecord
  ) => Promise<boolean | 'unchanged' | 'changed' | 'unavailable'>;
  /** When true, a version change triggers fetchFull so server deletions are reconciled too */
  reconcileFullOnVersionChange?: boolean;
  /** When false (default true), empty [] responses will not satisfy cache-hit/version-skip or overwrite non-empty cached collections */
  emptyIsValid?: boolean;
}

export interface IncrementalSyncOutcome<T> {
  data: T[];
  fromCache: boolean;
  freshness: DataFreshness;
  mode: 'cache-hit' | 'version-skip' | 'delta' | 'full' | 'stale-fallback' | 'offline-fallback';
  deltaCount: number;
  tombstonesCount: number;
}

export async function runIncrementalSync<T extends { id: string }>(
  options: IncrementalSyncOptions<T>
): Promise<IncrementalSyncOutcome<T>> {
  const {
    category,
    uid,
    subKey,
    force = false,
    forceFullReconcile = false,
    reconcileIntervalMs = 6 * 60 * 60 * 1000,
    maxItems,
    sortBy,
    extractTimestamps,
    fetchFull,
    fetchDelta,
    checkVersionUnchanged,
    reconcileFullOnVersionChange = false,
    emptyIsValid = true,
  } = options;

  const flightKey = `${buildCheckpointKey(category, { uid, subKey })}:${force ? 'f' : 'n'}:${forceFullReconcile ? 'r' : 'd'}`;
  const existingFlight = inFlightIncrementalSyncs.get(flightKey);
  if (existingFlight) {
    recordDeduplicatedRequest();
    return existingFlight as Promise<IncrementalSyncOutcome<T>>;
  }

  const execute = async (): Promise<IncrementalSyncOutcome<T>> => {
    const cached = await getCachedCategory<T[]>(category, {
      uid,
      subKey,
      allowExpired: true,
    });
    const checkpoint = await getSyncCheckpoint(category, { uid, subKey });
    const cachedItems = Array.isArray(cached?.data) ? cached.data : null;
    const cachedHasItems = Boolean(cachedItems && cachedItems.length > 0);
    const cachedIsSuspiciouslyEmpty = Boolean(
      cachedItems &&
        cachedItems.length === 0 &&
        (!emptyIsValid || (checkpoint?.itemCount ?? 0) > 0)
    );

    if (!isDeviceOnline()) {
      if (cachedItems) {
        setCategoryFreshness(category, {
          freshness: 'offline',
          updatedAt: cached?.updatedAtIso,
          source: cached?.source || 'indexeddb',
        });
        recordSyncLifecycle('offline_fallback', category, {
          mode: 'offline-fallback',
          itemsCount: cachedItems.length,
        });
        return {
          data: cachedItems,
          fromCache: true,
          freshness: 'offline',
          mode: 'offline-fallback',
          deltaCount: 0,
          tombstonesCount: 0,
        };
      }
      recordSyncLifecycle('offline_fallback', category, {
        mode: 'offline-fallback',
        itemsCount: 0,
      });
      return {
        data: [],
        fromCache: false,
        freshness: 'offline',
        mode: 'offline-fallback',
        deltaCount: 0,
        tombstonesCount: 0,
      };
    }

    if (
      cached &&
      cached.freshness === 'fresh' &&
      cachedItems &&
      !cachedIsSuspiciouslyEmpty &&
      !force &&
      !forceFullReconcile
    ) {
      recordSyncLifecycle('cache_hit', category, {
        mode: 'cache-hit',
        itemsCount: cachedItems.length,
      });
      return {
        data: cachedItems,
        fromCache: true,
        freshness: 'fresh',
        mode: 'cache-hit',
        deltaCount: 0,
        tombstonesCount: 0,
      };
    }

    if (isQuotaCircuitOpen() && cachedItems && !cachedIsSuspiciouslyEmpty) {
      setCategoryFreshness(category, {
        freshness: 'stale',
        updatedAt: cached?.updatedAtIso,
        source: cached?.source || 'indexeddb',
      });
      recordSyncLifecycle('stale_fallback', category, {
        mode: 'stale-fallback',
        itemsCount: cachedItems.length,
      });
      return {
        data: cachedItems,
        fromCache: true,
        freshness: 'stale',
        mode: 'stale-fallback',
        deltaCount: 0,
        tombstonesCount: 0,
      };
    }

    try {
      // Optional lightweight static/manifest version check (never skip when cache is suspiciously empty)
      let versionChanged = false;
      if (
        cachedItems &&
        !cachedIsSuspiciouslyEmpty &&
        checkpoint &&
        !forceFullReconcile &&
        checkVersionUnchanged
      ) {
        const versionStatus = await checkVersionUnchanged(checkpoint);
        if (versionStatus === true || versionStatus === 'unchanged') {
          await touchCachedCategoryFreshness(category, { uid, subKey });
          await commitSyncCheckpoint(category, { itemCount: cachedItems.length }, { uid, subKey });
          recordStaticVersionSkip();
          recordSyncLifecycle('version_skip', category, {
            mode: 'version-skip',
            itemsCount: cachedItems.length,
          });
          return {
            data: cachedItems,
            fromCache: true,
            freshness: 'fresh',
            mode: 'version-skip',
            deltaCount: 0,
            tombstonesCount: 0,
          };
        }
        if (versionStatus === false || versionStatus === 'changed') {
          versionChanged = true;
        }
        // When 'unavailable', keep versionChanged = false so fetchDelta runs cleanly rather than forcing a full scan
      }

      const lastReconcileMs = checkpoint?.lastFullReconcileAt
        ? Date.parse(checkpoint.lastFullReconcileAt)
        : 0;
      const needsReconcile =
        forceFullReconcile ||
        (reconcileFullOnVersionChange && versionChanged) ||
        !cachedItems ||
        cachedIsSuspiciouslyEmpty ||
        !checkpoint ||
        !checkpoint.highWaterTimestamp ||
        (reconcileIntervalMs > 0 &&
          (!Number.isFinite(lastReconcileMs) || Date.now() - lastReconcileMs >= reconcileIntervalMs));

      if (!needsReconcile && cachedItems && checkpoint?.highWaterTimestamp) {
        recordSyncLifecycle('sync_start', category, {
          mode: 'delta',
          itemsCount: cachedItems.length,
        });
        const deltaRes = await fetchDelta(
          checkpoint.highWaterTimestamp,
          cachedItems,
          checkpoint
        );

        let merged: T[];
        let tombstonesCount = 0;

        if (deltaRes.replacedAll) {
          // Authoritative replacement (e.g. index fallback full read) safely reconciles deletions
          merged = mergeRecordsById([], deltaRes.items, { sortBy, maxItems });
          if (merged.length === 0 && cachedHasItems && !emptyIsValid) {
            setCategoryFreshness(category, {
              freshness: 'stale',
              updatedAt: cached?.updatedAtIso,
              source: cached?.source || 'indexeddb',
            });
            return {
              data: cachedItems,
              fromCache: true,
              freshness: 'stale',
              mode: 'stale-fallback',
              deltaCount: 0,
              tombstonesCount: 0,
            };
          }
          const nextIds = new Set(merged.map((i) => i.id));
          tombstonesCount = cachedItems.filter((old) => old?.id && !nextIds.has(old.id)).length;
        } else {
          const deletedSet = new Set(deltaRes.deletedIds || []);
          tombstonesCount = deletedSet.size;
          merged = mergeRecordsById(cachedItems, deltaRes.items, {
            deletedIds: deletedSet,
            sortBy,
            maxItems,
          });
        }

        if (merged.length === 0 && !emptyIsValid && !cachedHasItems) {
          return {
            data: [],
            fromCache: false,
            freshness: 'stale',
            mode: 'stale-fallback',
            deltaCount: 0,
            tombstonesCount: 0,
          };
        }

        const nextHw =
          deltaRes.highWaterTimestamp ||
          computeMaxIsoTimestamp(merged, extractTimestamps) ||
          checkpoint.highWaterTimestamp;

        // Commit to L1/IndexedDB BEFORE advancing checkpoint
        await setCachedCategory(category, merged, { uid, subKey });
        await commitSyncCheckpoint(
          category,
          {
            highWaterTimestamp: nextHw,
            itemCount: merged.length,
            ...(deltaRes.replacedAll ? { lastFullReconcileAt: new Date().toISOString() } : {}),
            ...(deltaRes.compositeIndexUnsupported !== undefined
              ? { compositeIndexUnsupported: deltaRes.compositeIndexUnsupported }
              : {}),
          },
          { uid, subKey }
        );

        recordIncrementalSync({
          deltaCount: deltaRes.items.length,
          tombstones: tombstonesCount,
          fullReconcile: Boolean(deltaRes.replacedAll),
        });
        recordSyncLifecycle('sync_complete', category, {
          mode: deltaRes.replacedAll ? 'full' : 'delta',
          deltaCount: deltaRes.items.length,
          itemsCount: merged.length,
        });

        return {
          data: merged,
          fromCache: false,
          freshness: 'fresh',
          mode: deltaRes.replacedAll ? 'full' : 'delta',
          deltaCount: deltaRes.items.length,
          tombstonesCount,
        };
      }

      // Cold start or periodic reconciliation
      recordSyncLifecycle('sync_start', category, {
        mode: 'full',
        itemsCount: cachedItems?.length || 0,
      });
      const fullRes = await fetchFull(checkpoint);
      const sorted = mergeRecordsById([], fullRes.items, { sortBy, maxItems });

      // CRITICAL GUARD: Never overwrite a populated catalog cache or lock a version-skip
      // checkpoint with an empty array when !emptyIsValid (e.g. cold offline Firestore cache or transient failure).
      if (sorted.length === 0 && (cachedHasItems || !emptyIsValid)) {
        if (cachedHasItems && cachedItems) {
          setCategoryFreshness(category, {
            freshness: 'stale',
            updatedAt: cached?.updatedAtIso,
            source: cached?.source || 'indexeddb',
          });
          return {
            data: cachedItems,
            fromCache: true,
            freshness: 'stale',
            mode: 'stale-fallback',
            deltaCount: 0,
            tombstonesCount: 0,
          };
        }
        return {
          data: [],
          fromCache: false,
          freshness: 'stale',
          mode: 'stale-fallback',
          deltaCount: 0,
          tombstonesCount: 0,
        };
      }

      const prevIds = new Set((cachedItems || []).map((i) => i.id));
      const nextIds = new Set(sorted.map((i) => i.id));
      let tombstonesCount = 0;
      if (prevIds.size > 0) {
        prevIds.forEach((id) => {
          if (!nextIds.has(id)) tombstonesCount += 1;
        });
      }

      const nextHw =
        fullRes.highWaterTimestamp ||
        computeMaxIsoTimestamp(sorted, extractTimestamps) ||
        new Date().toISOString();

      await setCachedCategory(category, sorted, { uid, subKey });
      await commitSyncCheckpoint(
        category,
        {
          highWaterTimestamp: nextHw,
          lastFullReconcileAt: new Date().toISOString(),
          itemCount: sorted.length,
          ...(fullRes.versionTag !== undefined ? { versionTag: fullRes.versionTag } : {}),
        },
        { uid, subKey }
      );

      recordIncrementalSync({
        deltaCount: sorted.length,
        tombstones: tombstonesCount,
        fullReconcile: true,
      });
      recordSyncLifecycle('sync_complete', category, {
        mode: 'full',
        deltaCount: sorted.length,
        itemsCount: sorted.length,
      });

      return {
        data: sorted,
        fromCache: false,
        freshness: 'fresh',
        mode: 'full',
        deltaCount: sorted.length,
        tombstonesCount,
      };
    } catch (err) {
      // CRITICAL FAILURE SAFETY: preserve existing cached data and DO NOT advance checkpoint or delete records
      if (cachedItems && !cachedIsSuspiciouslyEmpty) {
        setCategoryFreshness(category, {
          freshness: 'stale',
          updatedAt: cached?.updatedAtIso,
          source: cached?.source || 'indexeddb',
        });
        return {
          data: cachedItems,
          fromCache: true,
          freshness: 'stale',
          mode: 'stale-fallback',
          deltaCount: 0,
          tombstonesCount: 0,
        };
      }
      throw err;
    }
  };

  const promise = execute().finally(() => {
    inFlightIncrementalSyncs.delete(flightKey);
  });
  inFlightIncrementalSyncs.set(flightKey, promise);
  return promise;
}

export interface SyncConnectPage1Options {
  pageSize?: number;
  bypassCache?: boolean;
  checkForUpdates?: boolean;
  nowMs?: number;
  cooldownMs?: number;
  reconcileIntervalMs?: number;
  isMissingIndexError?: (err: unknown) => boolean;
  fetchFullPage1: () => Promise<{ posts: CommunityPost[]; lastCursor: any | null; hasMore: boolean }>;
  fetchDeltaSince: (cursorTimestamp: string) => Promise<{ posts: CommunityPost[] }>;
  getMemoryCursor?: () => any | null;
  setMemoryCursor?: (cursor: any | null) => void;
  clearMemoryCache?: () => void;
}

export interface SyncConnectPage1Outcome {
  posts: CommunityPost[];
  lastCursor: any | null;
  hasMore: boolean;
  mode: 'cache-hit' | 'delta' | 'full' | 'stale-fallback' | 'offline-fallback';
}

const inFlightConnectPage1Syncs = new Map<string, Promise<SyncConnectPage1Outcome>>();

export async function syncConnectPostsPage1(
  options: SyncConnectPage1Options
): Promise<SyncConnectPage1Outcome> {
  const pageSize = Math.max(1, options.pageSize ?? CONNECT_FEED_PAGE_SIZE);
  const bypassCache = Boolean(options.bypassCache);
  const checkForUpdates = Boolean(options.checkForUpdates);
  const cooldownMs = options.cooldownMs ?? CONNECT_DELTA_CHECK_COOLDOWN_MS;
  const reconcileIntervalMs = options.reconcileIntervalMs ?? CONNECT_FULL_RECONCILE_INTERVAL_MS;

  const flightKey = `connect_p1:${pageSize}:${bypassCache ? 'b' : 'n'}:${checkForUpdates ? 'u' : 'c'}`;
  const existingFlight = inFlightConnectPage1Syncs.get(flightKey);
  if (existingFlight) {
    recordDeduplicatedRequest();
    return existingFlight;
  }

  const execute = async (): Promise<SyncConnectPage1Outcome> => {
    const nowMs = options.nowMs ?? Date.now();
    const l2Cached = await getCachedCategory<{ posts: CommunityPost[]; hasMore?: boolean }>(
      'connectPostsPage1',
      { allowExpired: true }
    );
    const checkpoint = await getSyncCheckpoint('connectPostsPage1');
    const cachedPosts = Array.isArray(l2Cached?.data?.posts) ? l2Cached.data.posts : null;
    const cachedHasMore = Boolean(l2Cached?.data?.hasMore);

    const resolveCursor = (posts: CommunityPost[], hasMore: boolean): any | null => {
      if (!hasMore) return null;
      return options.getMemoryCursor?.() || getConnectPaginationCursorFromPosts(posts);
    };

    if (!isDeviceOnline() || isQuotaCircuitOpen()) {
      if (cachedPosts && cachedPosts.length > 0) {
        setCategoryFreshness('connectPostsPage1', {
          freshness: isDeviceOnline() ? 'stale' : 'offline',
          updatedAt: l2Cached?.updatedAtIso,
          source: l2Cached?.source || 'indexeddb',
        });
        return {
          posts: cachedPosts,
          lastCursor: resolveCursor(cachedPosts, cachedHasMore),
          hasMore: cachedHasMore,
          mode: isDeviceOnline() ? 'stale-fallback' : 'offline-fallback',
        };
      }
      if (!isDeviceOnline()) {
        return {
          posts: [],
          lastCursor: null,
          hasMore: false,
          mode: 'offline-fallback',
        };
      }
    }

    if (!bypassCache && cachedPosts && cachedPosts.length > 0) {
      if (!checkForUpdates && l2Cached?.freshness === 'fresh') {
        return {
          posts: cachedPosts,
          lastCursor: resolveCursor(cachedPosts, cachedHasMore),
          hasMore: cachedHasMore,
          mode: 'cache-hit',
        };
      }
      if (
        checkForUpdates &&
        l2Cached?.freshness !== 'stale' &&
        checkpoint?.highWaterTimestamp &&
        isConnectDeltaCooldownActive(checkpoint, nowMs, cooldownMs)
      ) {
        return {
          posts: cachedPosts,
          lastCursor: resolveCursor(cachedPosts, cachedHasMore),
          hasMore: cachedHasMore,
          mode: 'cache-hit',
        };
      }
    }

    if (bypassCache) {
      options.clearMemoryCache?.();
    }

    try {
      const lastReconcileMs = checkpoint?.lastFullReconcileAt
        ? Date.parse(checkpoint.lastFullReconcileAt)
        : 0;
      const deltaIndexDisabled =
        Boolean(checkpoint?.compositeIndexUnsupported) &&
        Number.isFinite(lastReconcileMs) &&
        nowMs - lastReconcileMs < 6 * 60 * 60 * 1000;
      const canDeltaSyncPosts =
        !bypassCache &&
        !deltaIndexDisabled &&
        Boolean(cachedPosts?.length) &&
        Boolean(checkpoint?.highWaterTimestamp) &&
        Number.isFinite(lastReconcileMs) &&
        nowMs - lastReconcileMs < reconcileIntervalMs;

      if (canDeltaSyncPosts && checkpoint?.highWaterTimestamp && cachedPosts) {
        try {
          const deltaRes = await options.fetchDeltaSince(checkpoint.highWaterTimestamp);
          const rawDeltas = Array.isArray(deltaRes.posts) ? deltaRes.posts : [];

          // If delta hit page ceiling, run full page-1 reconcile so no middle posts are skipped
          if (rawDeltas.length < pageSize) {
            const {
              posts: mergedPosts,
              hasMore: nextHasMore,
              trimmedCount,
            } = mergeConnectPage1Delta(cachedPosts, rawDeltas, {
              existingHasMore: cachedHasMore,
              maxPosts: CONNECT_CACHE_MAX_POSTS,
            });
            const nextHw = computeConnectHighWaterTimestamp(
              mergedPosts,
              checkpoint.highWaterTimestamp,
              nowMs
            );

            if (trimmedCount > 0) {
              options.setMemoryCursor?.(null);
            }

            // Persist merged cache BEFORE advancing checkpoint
            await setCachedCategory('connectPostsPage1', {
              posts: mergedPosts,
              hasMore: nextHasMore,
            }).catch(() => {});
            await commitSyncCheckpoint('connectPostsPage1', {
              highWaterTimestamp: nextHw,
              itemCount: mergedPosts.length,
              compositeIndexUnsupported: false,
              syncedAt: new Date(nowMs).toISOString(),
            });

            if (rawDeltas.length > 0) {
              recordIncrementalSync({
                deltaCount: rawDeltas.length,
                tombstones: 0,
                fullReconcile: false,
              });
            }

            return {
              posts: mergedPosts,
              lastCursor: resolveCursor(mergedPosts, nextHasMore),
              hasMore: nextHasMore,
              mode: 'delta',
            };
          }
        } catch (deltaErr) {
          if (!options.isMissingIndexError?.(deltaErr)) {
            throw deltaErr;
          }
          await commitSyncCheckpoint('connectPostsPage1', {
            compositeIndexUnsupported: true,
            lastFullReconcileAt: new Date(nowMs).toISOString(),
          }).catch(() => {});
        }
      }

      // Full page-1 reconcile (cold start, periodic 20m reconcile, bypassCache, or burst overflow)
      options.clearMemoryCache?.();
      const pageResult = await options.fetchFullPage1();
      options.setMemoryCursor?.(pageResult.lastCursor || null);

      const normalizedFull = mergeCommunityPostsPage([], pageResult.posts || []);
      const topPosts = normalizedFull.slice(0, CONNECT_CACHE_MAX_POSTS);
      const nextHasMore =
        Boolean(pageResult.hasMore) || normalizedFull.length > topPosts.length;
      const nextHw = computeConnectHighWaterTimestamp(
        topPosts,
        checkpoint?.highWaterTimestamp,
        nowMs
      );

      await setCachedCategory('connectPostsPage1', {
        posts: topPosts,
        hasMore: nextHasMore,
      }).catch(() => {});
      await commitSyncCheckpoint('connectPostsPage1', {
        highWaterTimestamp: nextHw,
        lastFullReconcileAt: new Date(nowMs).toISOString(),
        itemCount: topPosts.length,
        compositeIndexUnsupported: false,
        syncedAt: new Date(nowMs).toISOString(),
      });

      recordIncrementalSync({
        deltaCount: topPosts.length,
        tombstones: 0,
        fullReconcile: true,
      });

      return {
        posts: normalizedFull,
        lastCursor: resolveCursor(normalizedFull, nextHasMore),
        hasMore: nextHasMore,
        mode: 'full',
      };
    } catch (fetchErr) {
      // CRITICAL FAILURE SAFETY: preserve existing cached posts and do NOT advance checkpoints
      if (cachedPosts && cachedPosts.length > 0) {
        setCategoryFreshness('connectPostsPage1', {
          freshness: 'stale',
          updatedAt: l2Cached?.updatedAtIso,
          source: l2Cached?.source || 'indexeddb',
        });
        return {
          posts: cachedPosts,
          lastCursor: resolveCursor(cachedPosts, cachedHasMore),
          hasMore: cachedHasMore,
          mode: 'stale-fallback',
        };
      }
      throw fetchErr;
    }
  };

  const promise = execute().finally(() => {
    inFlightConnectPage1Syncs.delete(flightKey);
  });
  inFlightConnectPage1Syncs.set(flightKey, promise);
  return promise;
}
