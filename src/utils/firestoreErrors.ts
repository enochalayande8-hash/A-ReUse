import { recordDiagnosticEvent } from '../services/localFirst/diagnosticsEngine';
import { tripQuotaCircuit } from '../services/localFirst/syncManager';

export type FirestoreErrorCategory =
  | 'QUOTA_EXCEEDED'
  | 'PERMISSION_DENIED'
  | 'UNAVAILABLE'
  | 'AUTH'
  | 'NOT_FOUND'
  | 'UNKNOWN';

export interface FirestoreServiceErrorState {
  category: FirestoreErrorCategory;
  isQuota: boolean;
  message: string;
  context?: string;
  code?: string;
  occurredAt: string;
}

export class FirestoreOperationError extends Error {
  public readonly category: FirestoreErrorCategory;
  public readonly code?: string;
  public readonly operation?: string;
  public readonly path?: string;

  constructor(
    message: string,
    category: FirestoreErrorCategory,
    options?: { code?: string; operation?: string; path?: string; cause?: unknown }
  ) {
    super(message);
    this.name = 'FirestoreOperationError';
    this.category = category;
    this.code = options?.code;
    this.operation = options?.operation;
    this.path = options?.path;
    if (options?.cause !== undefined) {
      (this as any).cause = options.cause;
    }
  }
}

export function classifyFirestoreError(err: unknown): FirestoreErrorCategory {
  if (!err) return 'UNKNOWN';
  if (err instanceof FirestoreOperationError) return err.category;

  const code = String((err as any)?.code || '').toLowerCase().trim();
  const message = String((err as any)?.message || err || '').toLowerCase();

  // Strictly match Firebase/Firestore error codes first so auth/permission/network
  // errors are NEVER misclassified as quota exhaustion.
  if (
    code === 'resource-exhausted' ||
    code === 'firestore/resource-exhausted' ||
    code === 'quota_exceeded'
  ) {
    return 'QUOTA_EXCEEDED';
  }
  if (code === 'permission-denied' || code === 'firestore/permission-denied') {
    return 'PERMISSION_DENIED';
  }
  if (code === 'unauthenticated' || code === 'firestore/unauthenticated' || code.startsWith('auth/')) {
    return 'AUTH';
  }
  if (
    code === 'unavailable' ||
    code === 'firestore/unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'aborted' ||
    code === 'cancelled'
  ) {
    return 'UNAVAILABLE';
  }
  if (code === 'not-found' || code === 'firestore/not-found') {
    return 'NOT_FOUND';
  }

  // Fallback string inspection only when code is absent/generic
  if (
    message.includes('resource-exhausted') ||
    message.includes('quota exceeded') ||
    message.includes('daily limit exceeded') ||
    message.includes('firestore quota')
  ) {
    return 'QUOTA_EXCEEDED';
  }
  if (message.includes('missing or insufficient permissions') || message.includes('permission-denied')) {
    return 'PERMISSION_DENIED';
  }
  if (
    message.includes('the client is offline') ||
    message.includes('could not reach cloud firestore') ||
    message.includes('network error') ||
    message.includes('failed to fetch')
  ) {
    return 'UNAVAILABLE';
  }

  return 'UNKNOWN';
}

export function isQuotaExhaustedError(err: unknown): boolean {
  return classifyFirestoreError(err) === 'QUOTA_EXCEEDED';
}

export function isTransientOrQuotaFirestoreError(err: unknown): boolean {
  const cat = classifyFirestoreError(err);
  return cat === 'QUOTA_EXCEEDED' || cat === 'UNAVAILABLE';
}

export function formatFirestoreErrorMessage(err: unknown): string {
  const category = classifyFirestoreError(err);
  switch (category) {
    case 'QUOTA_EXCEEDED':
      return 'Database capacity limit was temporarily reached. Your saved registration, membership, bio, and verified points are safe locally and will sync automatically when capacity resets.';
    case 'PERMISSION_DENIED':
      return 'Database access was denied by security permissions. Please sign out and sign back in, or contact an administrator if this persists.';
    case 'UNAVAILABLE':
      return 'Unable to reach Cloud Firestore right now. Please check your internet connection and tap Retry Connection.';
    case 'AUTH':
      return 'Your session needs to be refreshed before accessing your account. Please sign in again.';
    default:
      return (err as any)?.message || 'A temporary database error occurred. Please try again.';
  }
}

export function logStructuredFirestoreError(
  error: unknown,
  operationType: 'get' | 'list' | 'create' | 'update' | 'delete' | 'write',
  path: string,
  authUid?: string | null
): void {
  const category = classifyFirestoreError(error);
  const errInfo = {
    category,
    code: (error as any)?.code || null,
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authUid: authUid || null,
    timestamp: new Date().toISOString(),
  };
  console.warn('[Firestore Error]', JSON.stringify(errInfo));
}

type ServiceStatusListener = (state: FirestoreServiceErrorState | null) => void;
const statusListeners = new Set<ServiceStatusListener>();
let currentServiceStatus: FirestoreServiceErrorState | null = null;

export function getCurrentFirestoreServiceStatus(): FirestoreServiceErrorState | null {
  return currentServiceStatus;
}

export function reportFirestoreError(err: unknown, context?: string): FirestoreServiceErrorState {
  const category = classifyFirestoreError(err);
  const rawCode = (err as any)?.code ? String((err as any).code) : undefined;
  const state: FirestoreServiceErrorState = {
    category,
    isQuota: category === 'QUOTA_EXCEEDED',
    message: formatFirestoreErrorMessage(err),
    context,
    ...(rawCode ? { code: rawCode } : {}),
    occurredAt: new Date().toISOString(),
  };

  if (category === 'QUOTA_EXCEEDED') {
    tripQuotaCircuit();
    recordDiagnosticEvent({
      type: 'DATABASE_QUOTA_ERROR',
      status: 'error',
      origin: context || 'firestore',
      errorCode: rawCode || 'resource-exhausted',
      errorSummary: (err as any)?.message || 'Firestore quota limit reached',
    });
  } else if (category === 'UNAVAILABLE') {
    recordDiagnosticEvent({
      type: 'REMOTE_SYNC_FAILED',
      status: 'warn',
      origin: context || 'firestore',
      errorCode: rawCode || 'unavailable',
      errorSummary: (err as any)?.message || 'Firestore temporarily unavailable',
    });
  }

  if (
    category === 'QUOTA_EXCEEDED' ||
    category === 'UNAVAILABLE' ||
    category === 'PERMISSION_DENIED' ||
    category === 'AUTH'
  ) {
    currentServiceStatus = state;
    statusListeners.forEach((cb) => cb(state));
  }
  return state;
}

export function clearFirestoreServiceStatus(): void {
  if (currentServiceStatus !== null) {
    currentServiceStatus = null;
    statusListeners.forEach((cb) => cb(null));
  }
}

export function subscribeFirestoreServiceStatus(listener: ServiceStatusListener): () => void {
  statusListeners.add(listener);
  if (currentServiceStatus) {
    listener(currentServiceStatus);
  }
  return () => {
    statusListeners.delete(listener);
  };
}
