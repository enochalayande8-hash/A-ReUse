export type ListenerUnsubscribe = () => void;

const activeFirestoreListeners = new Set<ListenerUnsubscribe>();
let currentSessionEpoch = 1;
let activeSessionUid: string | null = null;
let transitionTailPromise: Promise<void> = Promise.resolve();
let inFlightTransitionTargetUid: string | null = null;
let inFlightTransitionPromise: Promise<void> | null = null;

export function getSessionEpoch(): number {
  return currentSessionEpoch;
}

export function advanceSessionEpoch(): number {
  currentSessionEpoch += 1;
  return currentSessionEpoch;
}

export function getActiveSessionUid(): string | null {
  return activeSessionUid;
}

export function setActiveSessionUid(uid: string | null): void {
  activeSessionUid = uid && uid.trim() ? uid.trim() : null;
}

export function isSessionCurrent(epoch: number, expectedUid?: string | null): boolean {
  if (epoch !== currentSessionEpoch) return false;
  if (expectedUid !== undefined && expectedUid !== null && activeSessionUid !== expectedUid) {
    return false;
  }
  return true;
}

/**
 * Registers an active Firestore onSnapshot listener so it can be deterministically
 * unsubscribed before account transitions or persistence teardown.
 */
export function registerActiveFirestoreListener(unsub: ListenerUnsubscribe): ListenerUnsubscribe {
  if (typeof unsub !== 'function') {
    return () => {};
  }
  let cleaned = false;
  const wrapped: ListenerUnsubscribe = () => {
    if (cleaned) return;
    cleaned = true;
    activeFirestoreListeners.delete(wrapped);
    try {
      unsub();
    } catch {
      // Ignore unsubscribe errors if Firestore instance was already terminated
    }
  };
  activeFirestoreListeners.add(wrapped);
  return wrapped;
}

/**
 * Synchronously unsubscribes all registered Firestore listeners.
 * Returns the number of listeners that were cleaned up.
 */
export function cleanupAllActiveFirestoreListeners(): number {
  if (activeFirestoreListeners.size === 0) return 0;
  const listeners = Array.from(activeFirestoreListeners);
  activeFirestoreListeners.clear();
  for (const unsub of listeners) {
    try {
      unsub();
    } catch {
      // Ignore cleanup errors during teardown
    }
  }
  return listeners.length;
}

export function getActiveFirestoreListenerCount(): number {
  return activeFirestoreListeners.size;
}

export interface AccountTransitionOptions {
  previousUid?: string | null;
  nextUid?: string | null;
  forceTeardown?: boolean;
  clearSnapshots: (prevUid?: string | null) => void;
  invalidateCaches: () => void;
  resetUiState: () => void;
  resetLocalPushCache?: (prevUid?: string | null) => void;
  clearPersistence: () => Promise<void>;
}

/**
 * Coordinates deterministic teardown when switching directly from Account A to Account B
 * or signing out, ensuring listeners are unsubscribed before persistence teardown and
 * concurrent callers for the same target UID share the same transition barrier.
 */
export async function coordinateAccountTransition(
  options: AccountTransitionOptions
): Promise<{ epoch: number; transitioned: boolean }> {
  const cleanPrev = options.previousUid?.trim() || null;
  const cleanNext = options.nextUid?.trim() || null;

  // If a transition to this exact nextUid is already running, wait for it cleanly
  if (cleanNext && inFlightTransitionTargetUid === cleanNext && inFlightTransitionPromise) {
    await inFlightTransitionPromise;
    return { epoch: currentSessionEpoch, transitioned: false };
  }

  // Same active UID (or another caller just completed the transition to cleanNext)
  if (!options.forceTeardown && cleanNext && activeSessionUid === cleanNext) {
    await transitionTailPromise.catch(() => {});
    return { epoch: currentSessionEpoch, transitioned: false };
  }

  // Nothing signed in and signing out without force
  if (!options.forceTeardown && !cleanPrev && !cleanNext) {
    await transitionTailPromise.catch(() => {});
    return { epoch: currentSessionEpoch, transitioned: false };
  }

  // Initial login from signed-out state: wait for any prior logout teardown, advance epoch,
  // and isolate without unnecessarily terminating a fresh Firestore client instance.
  if (!options.forceTeardown && !cleanPrev && cleanNext) {
    const bindInitial = transitionTailPromise.then(
      () => {
        if (activeSessionUid !== cleanNext) {
          advanceSessionEpoch();
          activeSessionUid = cleanNext;
        }
      },
      () => {
        if (activeSessionUid !== cleanNext) {
          advanceSessionEpoch();
          activeSessionUid = cleanNext;
        }
      }
    );
    transitionTailPromise = bindInitial;
    await bindInitial;
    return { epoch: currentSessionEpoch, transitioned: false };
  }

  const runTransition = async () => {
    advanceSessionEpoch();
    activeSessionUid = cleanNext;

    // 1. Unsubscribe all active Firestore listeners synchronously before DB teardown
    cleanupAllActiveFirestoreListeners();

    // 2. Purge previous user's local caches & onboarding/snapshot state
    options.resetUiState();
    options.clearSnapshots(cleanPrev);
    options.invalidateCaches();
    options.resetLocalPushCache?.(cleanPrev);

    // 3. Yield one microtask so React unmounts any listeners triggered by resetUiState()
    await Promise.resolve();
    cleanupAllActiveFirestoreListeners();

    // 4. Clear IndexedDB persistence safely and reinitialize Firestore client
    await options.clearPersistence().catch(() => {});
  };

  const chained = transitionTailPromise.then(runTransition, runTransition);
  inFlightTransitionTargetUid = cleanNext;
  inFlightTransitionPromise = chained;
  transitionTailPromise = chained.finally(() => {
    if (inFlightTransitionPromise === chained) {
      inFlightTransitionPromise = null;
      inFlightTransitionTargetUid = null;
    }
  });

  await chained;
  return { epoch: currentSessionEpoch, transitioned: true };
}

export function resetSessionIsolationForTests(): void {
  cleanupAllActiveFirestoreListeners();
  currentSessionEpoch = 1;
  activeSessionUid = null;
  transitionTailPromise = Promise.resolve();
  inFlightTransitionTargetUid = null;
  inFlightTransitionPromise = null;
}
