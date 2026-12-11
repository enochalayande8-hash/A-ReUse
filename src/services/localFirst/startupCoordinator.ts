export type StartupPhase =
  | 'booting'
  | 'hydrating_cache'
  | 'restoring_session'
  | 'ready';

export interface StartupStatusSnapshot {
  phase: StartupPhase;
  statusMessage: string;
  hasCachedContent: boolean;
  isOfflineOrLimited: boolean;
  cycleId: string | null;
  startedAtMs: number;
  readyAtMs: number | null;
}

const SESSION_GREETING_STORAGE_KEY = 'areuse_session_greeting_v1';

interface SessionGreetingRecord {
  uid: string;
  kind: 'returning' | 'first_time' | 'guest';
  shownAt: string;
  cycleId?: string | null;
}

let currentPhase: StartupPhase = 'booting';
let currentStatusMessage = 'Starting A-ReUse...';
let hasCachedContentFlag = false;
let isOfflineOrLimitedFlag = false;
let currentCycleId: string | null = null;
let startedAtMs = Date.now();
let readyAtMs: number | null = null;

const startupListeners = new Set<(snap: StartupStatusSnapshot) => void>();
let inMemoryGreetingRecord: SessionGreetingRecord | null = null;

const PHASE_DEFAULT_MESSAGES: Record<StartupPhase, string> = {
  booting: 'Starting A-ReUse...',
  hydrating_cache: 'Loading your saved profile and local data...',
  restoring_session: 'Restoring your member session...',
  ready: 'Ready',
};

function notifyStartupListeners(): void {
  const snap = getStartupStatusSnapshot();
  startupListeners.forEach((fn) => {
    try {
      fn(snap);
    } catch {
      // ignore subscriber failure
    }
  });
}

export function getStartupStatusSnapshot(): StartupStatusSnapshot {
  return {
    phase: currentPhase,
    statusMessage: currentStatusMessage,
    hasCachedContent: hasCachedContentFlag,
    isOfflineOrLimited: isOfflineOrLimitedFlag,
    cycleId: currentCycleId,
    startedAtMs,
    readyAtMs,
  };
}

export function subscribeStartupStatus(
  listener: (snap: StartupStatusSnapshot) => void
): () => void {
  startupListeners.add(listener);
  listener(getStartupStatusSnapshot());
  return () => {
    startupListeners.delete(listener);
  };
}

export function updateStartupPhase(
  phase: StartupPhase,
  options?: {
    message?: string;
    hasCachedContent?: boolean;
    isOfflineOrLimited?: boolean;
    cycleId?: string | null;
  }
): void {
  // Never regress backwards from ready once startup has completed unless explicitly reset
  if (currentPhase === 'ready' && phase !== 'ready') {
    return;
  }
  currentPhase = phase;
  currentStatusMessage = options?.message || PHASE_DEFAULT_MESSAGES[phase];
  if (options?.hasCachedContent !== undefined) {
    hasCachedContentFlag = options.hasCachedContent;
  }
  if (options?.isOfflineOrLimited !== undefined) {
    isOfflineOrLimitedFlag = options.isOfflineOrLimited;
  }
  if (options?.cycleId !== undefined) {
    currentCycleId = options.cycleId;
  }
  if (phase === 'ready' && readyAtMs === null) {
    readyAtMs = Date.now();
  }
  notifyStartupListeners();
}

export function markStartupReady(options?: {
  hasCachedContent?: boolean;
  isOfflineOrLimited?: boolean;
}): void {
  updateStartupPhase('ready', {
    message: 'Ready',
    hasCachedContent: options?.hasCachedContent,
    isOfflineOrLimited: options?.isOfflineOrLimited,
  });
}

// ---------------------------------------------------------------------------
// Single Welcome / Greeting Session Coordination (Parts 5 & 6)
// ---------------------------------------------------------------------------

function readStoredGreetingRecord(): SessionGreetingRecord | null {
  if (inMemoryGreetingRecord) return inMemoryGreetingRecord;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const raw = window.sessionStorage.getItem(SESSION_GREETING_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as SessionGreetingRecord;
        if (parsed && typeof parsed.uid === 'string') {
          inMemoryGreetingRecord = parsed;
          return parsed;
        }
      }
    }
  } catch {
    // ignore storage restriction
  }
  return null;
}

function writeStoredGreetingRecord(record: SessionGreetingRecord | null): void {
  inMemoryGreetingRecord = record;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      if (!record) {
        window.sessionStorage.removeItem(SESSION_GREETING_STORAGE_KEY);
      } else {
        window.sessionStorage.setItem(SESSION_GREETING_STORAGE_KEY, JSON.stringify(record));
      }
    }
  } catch {
    // ignore storage restriction
  }
}

/**
 * Resolves a stable, single-transition welcome state for the home dashboard so returning users
 * never see a flashing "Welcome to Awareness Global" banner before their personal greeting.
 */
export function resolveHomeGreetingState(params: {
  isAuthenticated: boolean;
  fullName?: string | null;
  authLoading: boolean;
  startupPhase: StartupPhase;
  hasCachedHint?: boolean;
}): {
  mode: 'member' | 'guest' | 'resolving';
  headline: string;
} {
  const cleanName = (params.fullName || '').trim();
  if (params.isAuthenticated && cleanName) {
    const firstName = cleanName.split(/\s+/)[0] || cleanName;
    return {
      mode: 'member',
      headline: `Welcome, ${firstName} 👋`,
    };
  }

  // While initial session restoration or cached hint resolution is still settling,
  // avoid showing a generic guest welcome that would immediately flip to the member's name.
  if (params.authLoading || params.hasCachedHint || params.startupPhase !== 'ready') {
    return {
      mode: 'resolving',
      headline: 'Awareness Global Movement',
    };
  }

  return {
    mode: 'guest',
    headline: 'Welcome to Awareness Global 👋',
  };
}

export function hasGreetingShownForSession(uid: string): boolean {
  if (!uid) return false;
  const rec = readStoredGreetingRecord();
  return Boolean(rec && rec.uid === uid);
}

export function recordSessionGreetingShown(
  uid: string,
  kind: 'returning' | 'first_time' | 'guest',
  cycleId?: string | null
): boolean {
  if (!uid) return false;
  const existing = readStoredGreetingRecord();
  if (existing && existing.uid === uid) {
    return false;
  }
  writeStoredGreetingRecord({
    uid,
    kind,
    shownAt: new Date().toISOString(),
    cycleId: cycleId ?? currentCycleId,
  });
  return true;
}

export function clearSessionGreetingState(uid?: string | null): void {
  const existing = readStoredGreetingRecord();
  if (!uid || !existing || existing.uid === uid) {
    writeStoredGreetingRecord(null);
  }
}

export function resetStartupCoordinatorForTests(): void {
  currentPhase = 'booting';
  currentStatusMessage = PHASE_DEFAULT_MESSAGES.booting;
  hasCachedContentFlag = false;
  isOfflineOrLimitedFlag = false;
  currentCycleId = null;
  startedAtMs = Date.now();
  readyAtMs = null;
  writeStoredGreetingRecord(null);
  notifyStartupListeners();
}
