import {
  clearDiagnosticRecords,
  deleteDiagnosticRecords,
  listDiagnosticRecords,
  putDiagnosticRecord,
} from './indexedDbStore';

export type DiagnosticEventType =
  | 'APP_BOOT'
  | 'CACHE_HYDRATION_STARTED'
  | 'CACHE_HYDRATED'
  | 'AUTH_RESTORED'
  | 'PROFILE_RESTORED'
  | 'PROFILE_SYNC_STARTED'
  | 'PROFILE_SYNC_COMPLETED'
  | 'PROFILE_SYNC_FAILED'
  | 'REMOTE_SYNC_STARTED'
  | 'REMOTE_SYNC_COMPLETED'
  | 'REMOTE_SYNC_FAILED'
  | 'APP_REINITIALIZED'
  | 'DUPLICATE_INITIALIZATION'
  | 'DATABASE_QUOTA_ERROR'
  | 'OFFLINE_MODE_ACTIVATED';

export type DiagnosticEventCategory =
  | 'startupEvents'
  | 'initializationCycles'
  | 'syncErrors'
  | 'performanceMetrics';

export type DiagnosticSeverity = 'info' | 'ok' | 'warn' | 'error';

export interface DiagnosticRecord {
  id: string;
  type: DiagnosticEventType;
  category: DiagnosticEventCategory;
  cycleId: string;
  timestamp: string;
  timestampMs: number;
  status: DiagnosticSeverity;
  durationMs?: number;
  origin?: string;
  errorCode?: string;
  errorSummary?: string;
  details?: Record<string, string | number | boolean>;
}

export interface InitializationCycleSummary {
  cycleId: string;
  startedAt: string;
  startedAtMs: number;
  reason: string;
  durationMs?: number;
  duplicateDetected: boolean;
  reinitialized: boolean;
  eventsCount: number;
}

export interface SanitizedAdminHealthSummary {
  overallStatus: 'HEALTHY' | 'DEGRADED' | 'LIMITED';
  isOnline: boolean;
  quotaCircuitOpen: boolean;
  hasQuotaErrorsRecently: boolean;
  offlineModeActive: boolean;
  syncErrors24h: number;
  offlineActivations24h: number;
  pendingQueueCount: number;
  lastSuccessfulSyncAt: string | null;
  lastEvaluatedAt: string;
}

export interface TopAdminFullDiagnosticsReport {
  summary: SanitizedAdminHealthSummary;
  performanceMetrics: {
    lastBootDurationMs: number | null;
    lastCacheHydrationDurationMs: number | null;
    lastAuthRestoreDurationMs: number | null;
    lastRemoteSyncDurationMs: number | null;
    averageStartupMs: number | null;
  };
  initializationCycles: InitializationCycleSummary[];
  duplicateInitializationCount: number;
  reinitializationCount: number;
  quotaErrors: DiagnosticRecord[];
  syncErrors: DiagnosticRecord[];
  startupEvents: DiagnosticRecord[];
  totalStoredEvents: number;
}

export interface DiagnosticsContextSnapshot {
  isOnline: boolean;
  quotaCircuitOpen: boolean;
  pendingQueueCount: number;
  lastSuccessfulSyncAt: string | null;
}

const MAX_STORED_RECORDS = 180;
const MAX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DUPLICATE_INIT_WINDOW_MS = 4000;

const CATEGORY_BY_TYPE: Record<DiagnosticEventType, DiagnosticEventCategory> = {
  APP_BOOT: 'initializationCycles',
  CACHE_HYDRATION_STARTED: 'startupEvents',
  CACHE_HYDRATED: 'performanceMetrics',
  AUTH_RESTORED: 'startupEvents',
  PROFILE_RESTORED: 'startupEvents',
  PROFILE_SYNC_STARTED: 'startupEvents',
  PROFILE_SYNC_COMPLETED: 'performanceMetrics',
  PROFILE_SYNC_FAILED: 'syncErrors',
  REMOTE_SYNC_STARTED: 'startupEvents',
  REMOTE_SYNC_COMPLETED: 'performanceMetrics',
  REMOTE_SYNC_FAILED: 'syncErrors',
  APP_REINITIALIZED: 'initializationCycles',
  DUPLICATE_INITIALIZATION: 'initializationCycles',
  DATABASE_QUOTA_ERROR: 'syncErrors',
  OFFLINE_MODE_ACTIVATED: 'startupEvents',
};

const SENSITIVE_KEY_PATTERN =
  /token|password|passwd|secret|auth|cookie|credential|message|content|email|phone|ssn|address/i;

const inMemoryEvents: DiagnosticRecord[] = [];
const inMemoryCycles = new Map<string, InitializationCycleSummary>();
let activeCycleId: string | null = null;
let activeUnclosedCycleId: string | null = null;
const cleanUnmountedCycleIds = new Set<string>();
let lastCycleStartedAtMs = 0;
let totalCyclesInRuntime = 0;
let eventCounter = 0;
let lastPruneAtMs = 0;

export function sanitizeDiagnosticString(raw: unknown, maxLen = 200): string {
  if (raw === null || raw === undefined) return '';
  let text = String(raw);
  // Redact JWTs / bearer strings / emails / long base64 or hex secrets
  text = text.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [redacted]');
  text = text.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[redacted-jwt]');
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]');
  text = text.replace(/(AIza[0-9A-Za-z\-_]{16,}|sk-[A-Za-z0-9]{16,})/g, '[redacted-key]');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > maxLen) {
    return `${text.slice(0, maxLen - 3)}...`;
  }
  return text;
}

export function sanitizeDiagnosticDetails(
  details?: Record<string, unknown>
): Record<string, string | number | boolean> | undefined {
  if (!details || typeof details !== 'object') return undefined;
  const clean: Record<string, string | number | boolean> = {};
  for (const [key, val] of Object.entries(details)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      continue;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      clean[key] = val;
    } else if (typeof val === 'boolean') {
      clean[key] = val;
    } else if (typeof val === 'string') {
      clean[key] = sanitizeDiagnosticString(val, 140);
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function getOrCreateCurrentCycleId(): string {
  if (!activeCycleId) {
    activeCycleId = `cyc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    lastCycleStartedAtMs = Date.now();
  }
  return activeCycleId;
}

export function getActiveDiagnosticCycleId(): string {
  return getOrCreateCurrentCycleId();
}

async function pruneOldDiagnosticsIfNeeded(): Promise<void> {
  const now = Date.now();
  if (now - lastPruneAtMs < 30_000 && inMemoryEvents.length < MAX_STORED_RECORDS) {
    return;
  }
  lastPruneAtMs = now;

  try {
    const all = await listDiagnosticRecords<DiagnosticRecord>();
    const cutoff = now - MAX_RETENTION_MS;
    const sorted = [...all]
      .filter((r) => r && typeof r.id === 'string')
      .sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0));

    const toDelete: string[] = [];
    sorted.forEach((rec, index) => {
      if ((rec.timestampMs || 0) < cutoff || index >= MAX_STORED_RECORDS) {
        toDelete.push(rec.id);
      }
    });

    if (toDelete.length > 0) {
      await deleteDiagnosticRecords(toDelete);
    }
  } catch {
    // Non-blocking cleanup
  }
}

export function recordDiagnosticEvent(input: {
  type: DiagnosticEventType;
  status?: DiagnosticSeverity;
  cycleId?: string;
  durationMs?: number;
  origin?: string;
  errorCode?: string;
  errorSummary?: unknown;
  details?: Record<string, unknown>;
}): DiagnosticRecord | null {
  try {
    const nowMs = Date.now();
    const cycleId = input.cycleId || getOrCreateCurrentCycleId();
    eventCounter += 1;

    const record: DiagnosticRecord = {
      id: `diag_${nowMs.toString(36)}_${eventCounter}_${Math.random().toString(36).slice(2, 5)}`,
      type: input.type,
      category: CATEGORY_BY_TYPE[input.type] || 'startupEvents',
      cycleId,
      timestamp: new Date(nowMs).toISOString(),
      timestampMs: nowMs,
      status:
        input.status ||
        (input.type.endsWith('_FAILED') || input.type === 'DATABASE_QUOTA_ERROR'
          ? 'error'
          : input.type === 'DUPLICATE_INITIALIZATION' || input.type === 'OFFLINE_MODE_ACTIVATED'
          ? 'warn'
          : input.type.endsWith('_COMPLETED') || input.type.endsWith('_RESTORED') || input.type === 'CACHE_HYDRATED'
          ? 'ok'
          : 'info'),
      ...(typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
        ? { durationMs: Math.max(0, Math.round(input.durationMs)) }
        : {}),
      ...(input.origin ? { origin: sanitizeDiagnosticString(input.origin, 100) } : {}),
      ...(input.errorCode ? { errorCode: sanitizeDiagnosticString(input.errorCode, 64) } : {}),
      ...(input.errorSummary
        ? { errorSummary: sanitizeDiagnosticString(input.errorSummary, 200) }
        : {}),
      ...(input.details ? { details: sanitizeDiagnosticDetails(input.details) } : {}),
    };

    inMemoryEvents.unshift(record);
    if (inMemoryEvents.length > MAX_STORED_RECORDS) {
      inMemoryEvents.length = MAX_STORED_RECORDS;
    }

    const cycle = inMemoryCycles.get(cycleId);
    if (cycle) {
      cycle.eventsCount += 1;
      if (typeof record.durationMs === 'number') {
        cycle.durationMs = Math.max(cycle.durationMs || 0, record.durationMs);
      }
    }

    void putDiagnosticRecord(record)
      .then(() => pruneOldDiagnosticsIfNeeded())
      .catch(() => {});

    return record;
  } catch {
    return null;
  }
}

export function markInitializationCycleCleanUnmount(cycleId?: string | null): void {
  if (!cycleId) return;
  cleanUnmountedCycleIds.add(cycleId);
  if (activeUnclosedCycleId === cycleId) {
    activeUnclosedCycleId = null;
  }
}

export function startInitializationCycle(reason = 'boot'): {
  cycleId: string;
  isReinitialization: boolean;
  isDuplicate: boolean;
} {
  try {
    const nowMs = Date.now();
    const priorWasCleanlyUnmounted =
      Boolean(activeCycleId && cleanUnmountedCycleIds.has(activeCycleId)) &&
      activeUnclosedCycleId === null;
    const hasActiveUnclosedCycle = activeUnclosedCycleId !== null;
    const isReinitialization =
      totalCyclesInRuntime > 0 && (hasActiveUnclosedCycle || !priorWasCleanlyUnmounted);
    const isDuplicate =
      isReinitialization &&
      hasActiveUnclosedCycle &&
      lastCycleStartedAtMs > 0 &&
      nowMs - lastCycleStartedAtMs <= DUPLICATE_INIT_WINDOW_MS;

    totalCyclesInRuntime += 1;
    lastCycleStartedAtMs = nowMs;
    const cycleId = `cyc_${nowMs.toString(36)}_${totalCyclesInRuntime}_${Math.random().toString(36).slice(2, 5)}`;
    activeCycleId = cycleId;
    activeUnclosedCycleId = cycleId;

    inMemoryCycles.set(cycleId, {
      cycleId,
      startedAt: new Date(nowMs).toISOString(),
      startedAtMs: nowMs,
      reason: sanitizeDiagnosticString(reason, 80) || 'boot',
      duplicateDetected: isDuplicate,
      reinitialized: isReinitialization,
      eventsCount: 0,
    });

    if (!isReinitialization) {
      recordDiagnosticEvent({
        type: 'APP_BOOT',
        status: 'info',
        cycleId,
        origin: reason,
        details: {
          cycleNumber: totalCyclesInRuntime,
          strictRemount: priorWasCleanlyUnmounted,
        },
      });
    } else {
      recordDiagnosticEvent({
        type: 'APP_REINITIALIZED',
        status: 'warn',
        cycleId,
        origin: reason,
        details: { cycleNumber: totalCyclesInRuntime },
      });
      if (isDuplicate) {
        recordDiagnosticEvent({
          type: 'DUPLICATE_INITIALIZATION',
          status: 'warn',
          cycleId,
          origin: reason,
          details: { cycleNumber: totalCyclesInRuntime, windowMs: DUPLICATE_INIT_WINDOW_MS },
        });
      }
    }

    return { cycleId, isReinitialization, isDuplicate };
  } catch {
    return {
      cycleId: `cyc_fallback_${Date.now()}`,
      isReinitialization: false,
      isDuplicate: false,
    };
  }
}

export async function getAllDiagnosticRecords(): Promise<DiagnosticRecord[]> {
  try {
    const persisted = await listDiagnosticRecords<DiagnosticRecord>();
    const byId = new Map<string, DiagnosticRecord>();
    for (const r of persisted) {
      if (r && r.id) byId.set(r.id, r);
    }
    for (const r of inMemoryEvents) {
      if (r && r.id && !byId.has(r.id)) byId.set(r.id, r);
    }
    return Array.from(byId.values()).sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0));
  } catch {
    return [...inMemoryEvents];
  }
}

function buildInitializationCyclesFromEvents(events: DiagnosticRecord[]): InitializationCycleSummary[] {
  const cycles = new Map<string, InitializationCycleSummary>();
  for (const [id, summary] of inMemoryCycles.entries()) {
    cycles.set(id, { ...summary });
  }

  const ordered = [...events].sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));
  for (const ev of ordered) {
    if (!ev.cycleId) continue;
    let entry = cycles.get(ev.cycleId);
    if (!entry) {
      entry = {
        cycleId: ev.cycleId,
        startedAt: ev.timestamp,
        startedAtMs: ev.timestampMs,
        reason: ev.origin || 'session',
        duplicateDetected: ev.type === 'DUPLICATE_INITIALIZATION',
        reinitialized: ev.type === 'APP_REINITIALIZED',
        eventsCount: 0,
      };
      cycles.set(ev.cycleId, entry);
    }
    entry.eventsCount += 1;
    if (ev.type === 'DUPLICATE_INITIALIZATION') entry.duplicateDetected = true;
    if (ev.type === 'APP_REINITIALIZED') entry.reinitialized = true;
    if (ev.timestampMs >= entry.startedAtMs) {
      entry.durationMs = Math.max(entry.durationMs || 0, ev.timestampMs - entry.startedAtMs);
    }
  }

  return Array.from(cycles.values())
    .sort((a, b) => b.startedAtMs - a.startedAtMs)
    .slice(0, 25);
}

/**
 * Returns strictly high-level, sanitized application health status for standard ADMINs.
 * Excludes startup traces, initialization cycle details, auth transitions, and duplicate-init alerts.
 */
export async function getSanitizedAdminHealthSummary(
  context: DiagnosticsContextSnapshot
): Promise<SanitizedAdminHealthSummary> {
  const events = await getAllDiagnosticRecords();
  const cutoff24h = Date.now() - 24 * 60 * 60 * 1000;
  const recent = events.filter((e) => (e.timestampMs || 0) >= cutoff24h);

  const hasQuotaErrorsRecently =
    context.quotaCircuitOpen || recent.some((e) => e.type === 'DATABASE_QUOTA_ERROR');
  const syncErrors24h = recent.filter(
    (e) =>
      e.type === 'PROFILE_SYNC_FAILED' ||
      e.type === 'REMOTE_SYNC_FAILED' ||
      e.type === 'DATABASE_QUOTA_ERROR'
  ).length;
  const offlineActivations24h = recent.filter((e) => e.type === 'OFFLINE_MODE_ACTIVATED').length;
  const offlineModeActive = !context.isOnline;

  let overallStatus: SanitizedAdminHealthSummary['overallStatus'] = 'HEALTHY';
  if (hasQuotaErrorsRecently || offlineModeActive) {
    overallStatus = 'LIMITED';
  } else if (syncErrors24h > 0 || context.pendingQueueCount > 0) {
    overallStatus = 'DEGRADED';
  }

  return {
    overallStatus,
    isOnline: context.isOnline,
    quotaCircuitOpen: context.quotaCircuitOpen,
    hasQuotaErrorsRecently,
    offlineModeActive,
    syncErrors24h,
    offlineActivations24h,
    pendingQueueCount: context.pendingQueueCount,
    lastSuccessfulSyncAt: context.lastSuccessfulSyncAt,
    lastEvaluatedAt: new Date().toISOString(),
  };
}

/**
 * Returns full client diagnostic telemetry restricted exclusively to TOP_ADMIN.
 */
export async function getFullTopAdminDiagnosticsReport(
  context: DiagnosticsContextSnapshot
): Promise<TopAdminFullDiagnosticsReport> {
  const events = await getAllDiagnosticRecords();
  const summary = await getSanitizedAdminHealthSummary(context);
  const cycles = buildInitializationCyclesFromEvents(events);

  const findLatestDuration = (type: DiagnosticEventType): number | null => {
    const found = events.find((e) => e.type === type && typeof e.durationMs === 'number');
    return found && typeof found.durationMs === 'number' ? found.durationMs : null;
  };

  const cycleDurations = cycles
    .map((c) => c.durationMs)
    .filter((d): d is number => typeof d === 'number' && d >= 0 && d < 60_000);
  const averageStartupMs =
    cycleDurations.length > 0
      ? Math.round(cycleDurations.reduce((acc, v) => acc + v, 0) / cycleDurations.length)
      : null;

  return {
    summary,
    performanceMetrics: {
      lastBootDurationMs: findLatestDuration('AUTH_RESTORED') ?? findLatestDuration('CACHE_HYDRATED'),
      lastCacheHydrationDurationMs: findLatestDuration('CACHE_HYDRATED'),
      lastAuthRestoreDurationMs: findLatestDuration('AUTH_RESTORED'),
      lastRemoteSyncDurationMs: findLatestDuration('REMOTE_SYNC_COMPLETED'),
      averageStartupMs,
    },
    initializationCycles: cycles,
    duplicateInitializationCount: events.filter((e) => e.type === 'DUPLICATE_INITIALIZATION').length,
    reinitializationCount: events.filter((e) => e.type === 'APP_REINITIALIZED').length,
    quotaErrors: events.filter((e) => e.type === 'DATABASE_QUOTA_ERROR').slice(0, 40),
    syncErrors: events
      .filter((e) => e.type === 'PROFILE_SYNC_FAILED' || e.type === 'REMOTE_SYNC_FAILED')
      .slice(0, 50),
    startupEvents: events.slice(0, 100),
    totalStoredEvents: events.length,
  };
}

export async function resetDiagnosticsForTests(): Promise<void> {
  inMemoryEvents.length = 0;
  inMemoryCycles.clear();
  activeCycleId = null;
  activeUnclosedCycleId = null;
  cleanUnmountedCycleIds.clear();
  lastCycleStartedAtMs = 0;
  totalCyclesInRuntime = 0;
  eventCounter = 0;
  lastPruneAtMs = 0;
  await clearDiagnosticRecords();
}
