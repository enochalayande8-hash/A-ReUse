import {
  AppNotification,
  Challenge,
  CommunityPost,
  ProofSubmission,
} from '../../types';
import {
  CACHE_POLICIES,
  CacheCategory,
  getCachedCategory,
  invalidateCachedCategory,
  patchCachedCategory,
} from './cacheManager';
import {
  recordBackgroundSync,
  recordFailedSync,
  setCategoryFreshness,
} from './observability';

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

export async function prependCommunityPostInLocalCache(post: CommunityPost): Promise<void> {
  await patchCachedCategory<{ posts: CommunityPost[]; hasMore?: boolean }>(
    'connectPostsPage1',
    (current) => {
      const existing = current?.posts || [];
      const next = [post, ...existing.filter((p) => p.id !== post.id)].slice(0, 40);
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
    invalidateCachedCategory('challenges'),
    invalidateCachedCategory('prizes'),
    invalidateCachedCategory('rankings'),
    invalidateCachedCategory('orgProfile'),
    invalidateCachedCategory('impactSettings'),
  ]);
}
