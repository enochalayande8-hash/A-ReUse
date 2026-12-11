export type DataFreshness = 'fresh' | 'stale' | 'offline' | 'unavailable' | 'empty';

export interface CategoryFreshnessEntry {
  freshness: DataFreshness;
  updatedAt?: string;
  source: 'indexeddb' | 'memory' | 'network' | 'none';
}

export interface LocalFirstDiagnosticsSnapshot {
  cacheHits: number;
  cacheMisses: number;
  expirations: number;
  deduplicatedRequests: number;
  backgroundSyncs: number;
  failedSyncs: number;
  incrementalSyncs: number;
  fullReconciles: number;
  deltaRecordsApplied: number;
  tombstonesRemoved: number;
  staticVersionSkips: number;
  firestoreReadDocsEstimated: number;
  offlineOps: number;
  pendingQueueCount: number;
  storageBytesUsed: number;
  storageBudgetBytes: number;
  firestoreRequestsBySection: Record<string, number>;
  apiRequestsBySection: Record<string, number>;
  freshnessByCategory: Record<string, CategoryFreshnessEntry>;
  lastUpdatedAt: string;
}

const DEFAULT_STORAGE_BUDGET_BYTES = 10 * 1024 * 1024;

const state: LocalFirstDiagnosticsSnapshot = {
  cacheHits: 0,
  cacheMisses: 0,
  expirations: 0,
  deduplicatedRequests: 0,
  backgroundSyncs: 0,
  failedSyncs: 0,
  incrementalSyncs: 0,
  fullReconciles: 0,
  deltaRecordsApplied: 0,
  tombstonesRemoved: 0,
  staticVersionSkips: 0,
  firestoreReadDocsEstimated: 0,
  offlineOps: 0,
  pendingQueueCount: 0,
  storageBytesUsed: 0,
  storageBudgetBytes: DEFAULT_STORAGE_BUDGET_BYTES,
  firestoreRequestsBySection: {},
  apiRequestsBySection: {},
  freshnessByCategory: {},
  lastUpdatedAt: new Date().toISOString(),
};

const listeners = new Set<() => void>();

function emit(): void {
  state.lastUpdatedAt = new Date().toISOString();
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  });
}

export function recordCacheHit(category?: string): void {
  state.cacheHits += 1;
  if (category && !state.freshnessByCategory[category]) {
    state.freshnessByCategory[category] = {
      freshness: 'fresh',
      source: 'indexeddb',
      updatedAt: new Date().toISOString(),
    };
  }
  emit();
}

export function recordCacheMiss(_category?: string): void {
  state.cacheMisses += 1;
  emit();
}

export function recordCacheExpiration(_category?: string): void {
  state.expirations += 1;
  emit();
}

export function recordDeduplicatedRequest(): void {
  state.deduplicatedRequests += 1;
  emit();
}

export function recordFirestoreRequest(section: string): void {
  const key = (section || 'unknown').trim() || 'unknown';
  state.firestoreRequestsBySection[key] = (state.firestoreRequestsBySection[key] || 0) + 1;
  emit();
}

export function recordFirestoreReadDocs(count: number): void {
  if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
    state.firestoreReadDocsEstimated += Math.floor(count);
    emit();
  }
}

export function recordIncrementalSync(stats: {
  deltaCount?: number;
  tombstones?: number;
  fullReconcile?: boolean;
}): void {
  if (stats.fullReconcile) {
    state.fullReconciles += 1;
  } else {
    state.incrementalSyncs += 1;
  }
  if (typeof stats.deltaCount === 'number' && stats.deltaCount > 0) {
    state.deltaRecordsApplied += Math.floor(stats.deltaCount);
  }
  if (typeof stats.tombstones === 'number' && stats.tombstones > 0) {
    state.tombstonesRemoved += Math.floor(stats.tombstones);
  }
  emit();
}

export function recordStaticVersionSkip(): void {
  state.staticVersionSkips += 1;
  emit();
}

export function recordApiRequest(section: string): void {
  const key = (section || 'unknown').trim() || 'unknown';
  state.apiRequestsBySection[key] = (state.apiRequestsBySection[key] || 0) + 1;
  emit();
}

export function recordBackgroundSync(): void {
  state.backgroundSyncs += 1;
  emit();
}

export function recordFailedSync(): void {
  state.failedSyncs += 1;
  emit();
}

export function recordOfflineOp(): void {
  state.offlineOps += 1;
  emit();
}

export function setCategoryFreshness(
  category: string,
  entry: CategoryFreshnessEntry
): void {
  state.freshnessByCategory[category] = { ...entry };
  emit();
}

export function setQueueMetrics(pendingQueueCount: number): void {
  state.pendingQueueCount = Math.max(0, Math.floor(pendingQueueCount));
  emit();
}

export function setStorageMetrics(storageBytesUsed: number, storageBudgetBytes?: number): void {
  state.storageBytesUsed = Math.max(0, Math.floor(storageBytesUsed));
  if (typeof storageBudgetBytes === 'number' && storageBudgetBytes > 0) {
    state.storageBudgetBytes = Math.floor(storageBudgetBytes);
  }
  emit();
}

export function getLocalFirstDiagnostics(): LocalFirstDiagnosticsSnapshot {
  return {
    ...state,
    firestoreRequestsBySection: { ...state.firestoreRequestsBySection },
    apiRequestsBySection: { ...state.apiRequestsBySection },
    freshnessByCategory: Object.fromEntries(
      Object.entries(state.freshnessByCategory).map(([k, v]) => [k, { ...v }])
    ),
  };
}

export function resetLocalFirstDiagnostics(): void {
  state.cacheHits = 0;
  state.cacheMisses = 0;
  state.expirations = 0;
  state.deduplicatedRequests = 0;
  state.backgroundSyncs = 0;
  state.failedSyncs = 0;
  state.incrementalSyncs = 0;
  state.fullReconciles = 0;
  state.deltaRecordsApplied = 0;
  state.tombstonesRemoved = 0;
  state.staticVersionSkips = 0;
  state.firestoreReadDocsEstimated = 0;
  state.offlineOps = 0;
  state.pendingQueueCount = 0;
  state.storageBytesUsed = 0;
  state.firestoreRequestsBySection = {};
  state.apiRequestsBySection = {};
  state.freshnessByCategory = {};
  emit();
}

export function subscribeLocalFirstDiagnostics(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
