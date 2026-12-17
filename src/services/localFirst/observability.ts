export type DataFreshness = 'fresh' | 'stale' | 'offline' | 'unavailable' | 'empty';

export interface CategoryFreshnessEntry {
  freshness: DataFreshness;
  updatedAt?: string;
  source: 'indexeddb' | 'memory' | 'network' | 'none';
}

export interface FirestoreReadMeta {
  category?: string;
  screen?: string;
  trigger?: string;
  realtime?: boolean;
}

export interface FirestoreReadOriginDetail {
  origin: string;
  category: string;
  requests: number;
  docs: number;
  realtimeRequests: number;
  realtimeDocs: number;
  duplicateCalls: number;
  screens: string[];
  lastTrigger?: string;
  lastAt: string;
}

export interface FirestoreReadEventEntry {
  origin: string;
  category: string;
  screen: string;
  trigger?: string;
  docsCount: number;
  realtime: boolean;
  duplicate: boolean;
  at: string;
}

export interface SyncLifecycleEvent {
  phase:
    | 'sync_start'
    | 'sync_complete'
    | 'cache_hit'
    | 'version_skip'
    | 'stale_fallback'
    | 'offline_fallback';
  category: string;
  screen: string;
  mode?: string;
  deltaCount?: number;
  itemsCount?: number;
  at: string;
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
  realtimeReadDocsEstimated: number;
  firestoreQueryCountEstimated: number;
  duplicateReadCallsEstimated: number;
  firestoreWriteDocsEstimated: number;
  offlineOps: number;
  pendingQueueCount: number;
  storageBytesUsed: number;
  storageBudgetBytes: number;
  activeScreen: string;
  firestoreRequestsBySection: Record<string, number>;
  firestoreReadsByOrigin: Record<string, { requests: number; docs: number }>;
  firestoreReadDetailsByOrigin: Record<string, FirestoreReadOriginDetail>;
  recentReadEvents: FirestoreReadEventEntry[];
  recentSyncEvents: SyncLifecycleEvent[];
  firestoreWritesByOrigin: Record<string, { requests: number; docs: number }>;
  apiRequestsBySection: Record<string, number>;
  freshnessByCategory: Record<string, CategoryFreshnessEntry>;
  lastUpdatedAt: string;
}

const DEFAULT_STORAGE_BUDGET_BYTES = 10 * 1024 * 1024;
const DUPLICATE_READ_WINDOW_MS = 3000;
const MAX_RECENT_READ_EVENTS = 60;
const MAX_RECENT_SYNC_EVENTS = 50;

const lastReadTimestampByOriginScreen = new Map<string, number>();

function inferCategoryFromOrigin(origin: string): string {
  const clean = (origin || '').trim();
  if (!clean) return 'other';
  if (clean.startsWith('challenges')) return 'challenges';
  if (clean.startsWith('prizes')) return 'prizes';
  if (clean.startsWith('registeredUsers') || clean === 'fetchLeaderboard' || clean === 'leaderboard') {
    return 'registeredUsers';
  }
  if (clean.startsWith('adminSubmissions')) return 'adminSubmissions';
  if (clean.startsWith('userSubmissions')) return 'userSubmissions';
  if (clean.startsWith('communityPosts') || clean.startsWith('postComments')) return 'connectPostsPage1';
  if (clean.startsWith('rankingsSnapshot') || clean.startsWith('computeRankings')) return 'rankings';
  if (clean.startsWith('fetchPeerReviewQueue') || clean.startsWith('peerQueue')) return 'peerQueueItems';
  if (clean.startsWith('myMasterRegs') || clean.startsWith('masterChallengeGroups')) {
    return 'masterRegistrations';
  }
  if (clean.startsWith('userNotifications') || clean.startsWith('notifications')) return 'notifications';
  if (
    clean.startsWith('orgProfile') ||
    clean.startsWith('appearance') ||
    clean.startsWith('impactSettings') ||
    clean.startsWith('catalogVersions')
  ) {
    return 'settings';
  }
  if (
    clean.startsWith('AuthContext') ||
    clean.startsWith('userDoc') ||
    clean.startsWith('resolveUser') ||
    clean.startsWith('reconcileUser') ||
    clean.startsWith('fetchAdmins') ||
    clean.startsWith('checkAdmin')
  ) {
    return 'userSession';
  }
  return 'other';
}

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
  realtimeReadDocsEstimated: 0,
  firestoreQueryCountEstimated: 0,
  duplicateReadCallsEstimated: 0,
  firestoreWriteDocsEstimated: 0,
  offlineOps: 0,
  pendingQueueCount: 0,
  storageBytesUsed: 0,
  storageBudgetBytes: DEFAULT_STORAGE_BUDGET_BYTES,
  activeScreen: 'boot',
  firestoreRequestsBySection: {},
  firestoreReadsByOrigin: {},
  firestoreReadDetailsByOrigin: {},
  recentReadEvents: [],
  recentSyncEvents: [],
  firestoreWritesByOrigin: {},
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

export function setActiveDiagnosticScreen(screen: string): void {
  const normalized = (screen || 'unknown').trim() || 'unknown';
  if (state.activeScreen === normalized) return;
  state.activeScreen = normalized;
}

export function getActiveDiagnosticScreen(): string {
  return state.activeScreen;
}

function ensureOriginDetail(origin: string, meta?: FirestoreReadMeta): FirestoreReadOriginDetail {
  const existing = state.firestoreReadDetailsByOrigin[origin];
  const category = (meta?.category || existing?.category || inferCategoryFromOrigin(origin)).trim();
  if (existing) {
    if (meta?.category && existing.category === 'other') {
      existing.category = category;
    }
    return existing;
  }
  const created: FirestoreReadOriginDetail = {
    origin,
    category,
    requests: 0,
    docs: 0,
    realtimeRequests: 0,
    realtimeDocs: 0,
    duplicateCalls: 0,
    screens: [],
    lastAt: new Date().toISOString(),
  };
  state.firestoreReadDetailsByOrigin[origin] = created;
  return created;
}

function trackReadMetadata(
  origin: string,
  docsCount: number,
  incrementRequest: boolean,
  meta?: FirestoreReadMeta
): void {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const screen = (meta?.screen || state.activeScreen || 'unknown').trim() || 'unknown';
  const realtime = Boolean(meta?.realtime || origin.includes('Listener') || origin.includes('onSnapshot'));
  const detail = ensureOriginDetail(origin, meta);

  let isDuplicate = false;
  if (incrementRequest) {
    state.firestoreQueryCountEstimated += 1;
    detail.requests += 1;
    if (realtime) detail.realtimeRequests += 1;

    const dupKey = `${origin}|${screen}`;
    const prevAt = lastReadTimestampByOriginScreen.get(dupKey) || 0;
    if (prevAt > 0 && nowMs - prevAt < DUPLICATE_READ_WINDOW_MS) {
      isDuplicate = true;
      detail.duplicateCalls += 1;
      state.duplicateReadCallsEstimated += 1;
    }
    lastReadTimestampByOriginScreen.set(dupKey, nowMs);
  }

  if (docsCount > 0) {
    detail.docs += docsCount;
    if (realtime) {
      detail.realtimeDocs += docsCount;
      state.realtimeReadDocsEstimated += docsCount;
    }
  }

  if (!detail.screens.includes(screen)) {
    detail.screens = [...detail.screens, screen].slice(-8);
  }
  if (meta?.trigger) {
    detail.lastTrigger = meta.trigger;
  }
  detail.lastAt = nowIso;

  if (incrementRequest || docsCount > 0) {
    const lastEvt = state.recentReadEvents[state.recentReadEvents.length - 1];
    if (
      !incrementRequest &&
      lastEvt &&
      lastEvt.origin === origin &&
      lastEvt.screen === screen &&
      lastEvt.docsCount === 0 &&
      nowMs - Date.parse(lastEvt.at) < 2000
    ) {
      lastEvt.docsCount = docsCount;
      lastEvt.at = nowIso;
    } else {
      state.recentReadEvents.push({
        origin,
        category: detail.category,
        screen,
        ...(meta?.trigger ? { trigger: meta.trigger } : {}),
        docsCount,
        realtime,
        duplicate: isDuplicate,
        at: nowIso,
      });
      if (state.recentReadEvents.length > MAX_RECENT_READ_EVENTS) {
        state.recentReadEvents.splice(0, state.recentReadEvents.length - MAX_RECENT_READ_EVENTS);
      }
    }
  }
}

export function recordSyncLifecycle(
  phase: SyncLifecycleEvent['phase'],
  category: string,
  details?: { mode?: string; deltaCount?: number; itemsCount?: number }
): void {
  state.recentSyncEvents.push({
    phase,
    category,
    screen: state.activeScreen || 'unknown',
    ...(details?.mode ? { mode: details.mode } : {}),
    ...(typeof details?.deltaCount === 'number' ? { deltaCount: details.deltaCount } : {}),
    ...(typeof details?.itemsCount === 'number' ? { itemsCount: details.itemsCount } : {}),
    at: new Date().toISOString(),
  });
  if (state.recentSyncEvents.length > MAX_RECENT_SYNC_EVENTS) {
    state.recentSyncEvents.splice(0, state.recentSyncEvents.length - MAX_RECENT_SYNC_EVENTS);
  }
  emit();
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

export function recordFirestoreRequest(section: string, meta?: FirestoreReadMeta): void {
  const key = (section || 'unknown').trim() || 'unknown';
  state.firestoreRequestsBySection[key] = (state.firestoreRequestsBySection[key] || 0) + 1;
  const current = state.firestoreReadsByOrigin[key] || { requests: 0, docs: 0 };
  state.firestoreReadsByOrigin[key] = {
    requests: current.requests + 1,
    docs: current.docs,
  };
  trackReadMetadata(key, 0, true, meta);
  emit();
}

export function recordFirestoreReadDocs(
  count: number,
  origin?: string,
  meta?: FirestoreReadMeta
): void {
  if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
    const whole = Math.floor(count);
    state.firestoreReadDocsEstimated += whole;
    if (origin && origin.trim()) {
      const key = origin.trim();
      const current = state.firestoreReadsByOrigin[key] || { requests: 0, docs: 0 };
      state.firestoreReadsByOrigin[key] = {
        requests: current.requests,
        docs: current.docs + whole,
      };
      trackReadMetadata(key, whole, false, meta);
    }
    emit();
  }
}

export function recordFirestoreReadOrigin(
  origin: string,
  docsCount: number,
  incrementRequest = true,
  meta?: FirestoreReadMeta
): void {
  const key = (origin || 'unknown').trim() || 'unknown';
  const current = state.firestoreReadsByOrigin[key] || { requests: 0, docs: 0 };
  const whole =
    typeof docsCount === 'number' && Number.isFinite(docsCount) && docsCount > 0
      ? Math.floor(docsCount)
      : 0;
  state.firestoreReadsByOrigin[key] = {
    requests: current.requests + (incrementRequest ? 1 : 0),
    docs: current.docs + whole,
  };
  if (incrementRequest) {
    state.firestoreRequestsBySection[key] = (state.firestoreRequestsBySection[key] || 0) + 1;
  }
  if (whole > 0) {
    state.firestoreReadDocsEstimated += whole;
  }
  trackReadMetadata(key, whole, incrementRequest, meta);
  emit();
}

export function recordFirestoreWriteOrigin(origin: string, docsCount = 1, incrementRequest = true): void {
  const key = (origin || 'unknown').trim() || 'unknown';
  const current = state.firestoreWritesByOrigin[key] || { requests: 0, docs: 0 };
  const whole =
    typeof docsCount === 'number' && Number.isFinite(docsCount) && docsCount > 0
      ? Math.floor(docsCount)
      : 0;
  state.firestoreWritesByOrigin[key] = {
    requests: current.requests + (incrementRequest ? 1 : 0),
    docs: current.docs + whole,
  };
  if (whole > 0) {
    state.firestoreWriteDocsEstimated += whole;
  }
  emit();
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
    firestoreReadsByOrigin: Object.fromEntries(
      Object.entries(state.firestoreReadsByOrigin).map(([k, v]) => [k, { ...v }])
    ),
    firestoreReadDetailsByOrigin: Object.fromEntries(
      Object.entries(state.firestoreReadDetailsByOrigin).map(([k, v]) => [
        k,
        { ...v, screens: [...v.screens] },
      ])
    ),
    recentReadEvents: state.recentReadEvents.map((e) => ({ ...e })),
    recentSyncEvents: state.recentSyncEvents.map((e) => ({ ...e })),
    firestoreWritesByOrigin: Object.fromEntries(
      Object.entries(state.firestoreWritesByOrigin).map(([k, v]) => [k, { ...v }])
    ),
    apiRequestsBySection: { ...state.apiRequestsBySection },
    freshnessByCategory: Object.fromEntries(
      Object.entries(state.freshnessByCategory).map(([k, v]) => [k, { ...v }])
    ),
  };
}

export function resetLocalFirstDiagnostics(): void {
  lastReadTimestampByOriginScreen.clear();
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
  state.realtimeReadDocsEstimated = 0;
  state.firestoreQueryCountEstimated = 0;
  state.duplicateReadCallsEstimated = 0;
  state.firestoreWriteDocsEstimated = 0;
  state.offlineOps = 0;
  state.pendingQueueCount = 0;
  state.storageBytesUsed = 0;
  state.activeScreen = 'boot';
  state.firestoreRequestsBySection = {};
  state.firestoreReadsByOrigin = {};
  state.firestoreReadDetailsByOrigin = {};
  state.recentReadEvents = [];
  state.recentSyncEvents = [];
  state.firestoreWritesByOrigin = {};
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
