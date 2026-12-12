import { readSafeJson, removeSafeKey, writeSafeJson } from '../firebase/safeStorage';
import { SubmissionCategory } from '../../types';
import {
  deleteQueueItem,
  estimateBytes,
  getQueueItem,
  listQueueItems,
  putQueueItem,
  QueuedActionKind,
  QueuedActionStatus,
  StoredQueueItem,
} from './indexedDbStore';
import { recordOfflineOp, setQueueMetrics } from './observability';
import { isDeviceOnline, registerReconnectHandler } from './syncManager';

export interface ProofFormDraft {
  uid: string;
  submissionCategory: SubmissionCategory;
  selectedChallengeId: string;
  actionType: string;
  description: string;
  evidenceType: 'image' | 'video';
  evidenceUrl: string;
  imageDataUrl?: string | null;
  updatedAt: string;
}

export interface ConnectPostDraft {
  uid: string;
  title: string;
  content: string;
  category: 'CAMPAIGN' | 'DISCUSSION' | 'ACHIEVEMENT' | 'INITIATIVE';
  mediaAttachmentType: 'none' | 'photo' | 'video';
  imagePreview?: string | null;
  updatedAt: string;
}

export interface ProfileEditDraft {
  uid: string;
  fullName: string;
  bio: string;
  nationality: string;
  countryOfResidence: string;
  stateRegion: string;
  cityTown: string;
  gender: string;
  ageRange: string;
  dateOfBirth: string;
  institutionName: string;
  institutionCountry: string;
  environmentalInterests: string[];
  preferredLanguage: string;
  socialLinks: {
    instagram?: string;
    facebook?: string;
    linkedin?: string;
    other?: string;
  };
  profilePrivacy: {
    showDateOfBirthPublicly?: boolean;
    showAgeRangePublicly?: boolean;
    showLocationPublicly?: boolean;
    showInstitutionPublicly?: boolean;
    showSocialLinksPublicly?: boolean;
  };
  updatedAt: string;
}

export type QueueProcessor = (item: StoredQueueItem) => Promise<{
  ok: boolean;
  needsAttention?: boolean;
  error?: string;
}>;

const PROOF_DRAFT_KEY_PREFIX = 'areuse_draft_proof_v1_';
const CONNECT_DRAFT_KEY_PREFIX = 'areuse_draft_connect_v1_';
const PROFILE_DRAFT_KEY_PREFIX = 'areuse_draft_profile_v1_';
const MAX_DRAFT_IMAGE_CHARS = 350 * 1024;
const MAX_QUEUE_IMAGE_CHARS = 1800 * 1024;

const processors = new Map<QueuedActionKind, QueueProcessor>();
const queueListeners = new Set<() => void>();
const transientVideoFilesByOp = new Map<string, File>();
const inFlightOperationIds = new Set<string>();

let flushInFlight: Promise<number> | null = null;
let reconnectRegistered = false;

export const STATUS_LABELS: Record<QueuedActionStatus, string> = {
  SAVED_LOCALLY: 'Saved locally',
  WAITING_FOR_CONNECTION: 'Waiting for connection',
  UPLOADING: 'Uploading',
  SUBMITTED: 'Submitted successfully',
  FAILED: 'Upload failed',
  NEEDS_ATTENTION: 'Requires user attention',
};

export function createOperationId(prefix = 'op'): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function notifyQueueListeners(): void {
  queueListeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  });
}

export function registerQueueProcessor(kind: QueuedActionKind, processor: QueueProcessor): void {
  processors.set(kind, processor);
  if (!reconnectRegistered) {
    reconnectRegistered = true;
    registerReconnectHandler(() => {
      void flushPendingActions();
    });
  }
}

export function attachTransientVideoFile(operationId: string, file: File): void {
  transientVideoFilesByOp.set(operationId, file);
}

export function getTransientVideoFile(operationId: string): File | undefined {
  return transientVideoFilesByOp.get(operationId);
}

export function clearTransientVideoFile(operationId: string): void {
  transientVideoFilesByOp.delete(operationId);
}

// ---------------------------------------------------------------------------
// Persistent Form Drafts (Proof & Connect)
// ---------------------------------------------------------------------------

export function saveProofDraft(draft: Omit<ProofFormDraft, 'updatedAt'>): void {
  if (!draft.uid) return;
  const safeImage =
    draft.imageDataUrl && draft.imageDataUrl.length <= MAX_DRAFT_IMAGE_CHARS
      ? draft.imageDataUrl
      : undefined;
  const record: ProofFormDraft = {
    ...draft,
    imageDataUrl: safeImage,
    updatedAt: new Date().toISOString(),
  };
  writeSafeJson(`${PROOF_DRAFT_KEY_PREFIX}${draft.uid}`, record);
}

export function readProofDraft(uid?: string | null): ProofFormDraft | null {
  if (!uid) return null;
  const draft = readSafeJson<ProofFormDraft>(`${PROOF_DRAFT_KEY_PREFIX}${uid}`);
  if (!draft || draft.uid !== uid) return null;
  return draft;
}

export function clearProofDraft(uid?: string | null): void {
  if (!uid) return;
  removeSafeKey(`${PROOF_DRAFT_KEY_PREFIX}${uid}`);
}

export function saveConnectDraft(draft: Omit<ConnectPostDraft, 'updatedAt'>): void {
  if (!draft.uid) return;
  const safeImage =
    draft.imagePreview && draft.imagePreview.length <= MAX_DRAFT_IMAGE_CHARS
      ? draft.imagePreview
      : undefined;
  const record: ConnectPostDraft = {
    ...draft,
    imagePreview: safeImage,
    updatedAt: new Date().toISOString(),
  };
  writeSafeJson(`${CONNECT_DRAFT_KEY_PREFIX}${draft.uid}`, record);
}

export function readConnectDraft(uid?: string | null): ConnectPostDraft | null {
  if (!uid) return null;
  const draft = readSafeJson<ConnectPostDraft>(`${CONNECT_DRAFT_KEY_PREFIX}${uid}`);
  if (!draft || draft.uid !== uid) return null;
  return draft;
}

export function clearConnectDraft(uid?: string | null): void {
  if (!uid) return;
  removeSafeKey(`${CONNECT_DRAFT_KEY_PREFIX}${uid}`);
}

export function saveProfileDraft(draft: Omit<ProfileEditDraft, 'updatedAt'>): void {
  if (!draft.uid) return;
  const record: ProfileEditDraft = {
    ...draft,
    updatedAt: new Date().toISOString(),
  };
  writeSafeJson(`${PROFILE_DRAFT_KEY_PREFIX}${draft.uid}`, record);
}

export function readProfileDraft(uid?: string | null): ProfileEditDraft | null {
  if (!uid) return null;
  const draft = readSafeJson<ProfileEditDraft>(`${PROFILE_DRAFT_KEY_PREFIX}${uid}`);
  if (!draft || draft.uid !== uid) return null;
  return draft;
}

export function clearProfileDraft(uid?: string | null): void {
  if (!uid) return;
  removeSafeKey(`${PROFILE_DRAFT_KEY_PREFIX}${uid}`);
}

export function clearUserDrafts(uid?: string | null): void {
  if (!uid) return;
  clearProofDraft(uid);
  clearConnectDraft(uid);
  clearProfileDraft(uid);
}

// ---------------------------------------------------------------------------
// Queued Action Lifecycle (Offline Queue + Auto-Retry + Idempotency)
// ---------------------------------------------------------------------------

function sanitizeQueuePayload(payload: Record<string, any>): Record<string, any> {
  const next: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'imageDataUrl' && typeof v === 'string' && v.length > MAX_QUEUE_IMAGE_CHARS) {
      continue;
    }
    if (v instanceof Blob || v instanceof File) {
      continue;
    }
    next[k] = v;
  }
  return next;
}

export async function enqueueOfflineAction(input: {
  operationId?: string;
  uid: string;
  kind: QueuedActionKind;
  title: string;
  payload: Record<string, any>;
  status?: QueuedActionStatus;
  videoFile?: File | null;
}): Promise<StoredQueueItem> {
  const operationId = input.operationId || createOperationId(input.kind);
  const now = Date.now();
  const initialStatus: QueuedActionStatus =
    input.status || (isDeviceOnline() ? 'SAVED_LOCALLY' : 'WAITING_FOR_CONNECTION');

  if (input.videoFile) {
    attachTransientVideoFile(operationId, input.videoFile);
  }

  const sanitizedPayload = sanitizeQueuePayload({
    ...input.payload,
    ...(input.videoFile
      ? {
          hasDetachedVideo: true,
          videoFileName: input.videoFile.name,
          videoSizeMb: Math.round((input.videoFile.size / (1024 * 1024)) * 10) / 10,
        }
      : {}),
  });

  const item: StoredQueueItem = {
    operationId,
    uid: input.uid,
    kind: input.kind,
    title: input.title,
    status: initialStatus,
    statusLabel: STATUS_LABELS[initialStatus],
    payload: sanitizedPayload,
    attempts: 0,
    createdAt: now,
    updatedAt: now,
    bytesEstimate: estimateBytes(sanitizedPayload),
  };

  await putQueueItem(item);
  recordOfflineOp();
  const allForUser = await listQueueItems(input.uid);
  setQueueMetrics(allForUser.filter((q) => q.status !== 'SUBMITTED').length);
  notifyQueueListeners();
  return item;
}

export async function updateQueuedActionStatus(
  operationId: string,
  status: QueuedActionStatus,
  extra?: { lastError?: string; incrementAttempt?: boolean; nextRetryAt?: number }
): Promise<StoredQueueItem | null> {
  const existing = await getQueueItem(operationId);
  if (!existing) return null;

  const updated: StoredQueueItem = {
    ...existing,
    status,
    statusLabel: STATUS_LABELS[status],
    attempts: extra?.incrementAttempt ? (existing.attempts || 0) + 1 : existing.attempts,
    ...(extra?.lastError !== undefined ? { lastError: extra.lastError } : {}),
    ...(extra?.nextRetryAt !== undefined ? { nextRetryAt: extra.nextRetryAt } : {}),
    updatedAt: Date.now(),
  };

  await putQueueItem(updated);
  const remaining = await listQueueItems(existing.uid);
  setQueueMetrics(remaining.filter((q) => q.status !== 'SUBMITTED').length);
  notifyQueueListeners();
  return updated;
}

export async function removeQueuedAction(operationId: string): Promise<void> {
  const existing = await getQueueItem(operationId);
  clearTransientVideoFile(operationId);
  await deleteQueueItem(operationId);
  if (existing?.uid) {
    const remaining = await listQueueItems(existing.uid);
    setQueueMetrics(remaining.filter((q) => q.status !== 'SUBMITTED').length);
  }
  notifyQueueListeners();
}

export async function getUserActionQueue(uid?: string | null): Promise<StoredQueueItem[]> {
  if (!uid) return [];
  const items = await listQueueItems(uid);
  setQueueMetrics(items.filter((q) => q.status !== 'SUBMITTED').length);
  return items;
}

export async function getActionQueueCount(uid?: string | null): Promise<number> {
  if (!uid) return 0;
  const items = await getUserActionQueue(uid);
  return items.filter((q) => q.status !== 'SUBMITTED').length;
}

export async function getPendingQueuedProfileUpdate(
  uid?: string | null
): Promise<Record<string, any> | null> {
  if (!uid) return null;
  const items = await listQueueItems(uid).catch(() => []);
  const pending = items
    .filter((item) => item.kind === 'profile_update' && item.status !== 'SUBMITTED')
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  const updates = pending?.payload?.updates;
  return updates && typeof updates === 'object' ? (updates as Record<string, any>) : null;
}

export function subscribeActionQueue(listener: () => void): () => void {
  queueListeners.add(listener);
  return () => {
    queueListeners.delete(listener);
  };
}

export async function processSingleQueuedAction(item: StoredQueueItem): Promise<boolean> {
  if (item.status === 'SUBMITTED') return true;
  if (inFlightOperationIds.has(item.operationId)) return false;

  const processor = processors.get(item.kind);
  if (!processor) return false;

  // Guard: If offline video file was detached by a full browser restart, prompt user cleanly
  if (
    item.payload?.hasDetachedVideo &&
    !item.payload?.videoUrl &&
    !item.payload?.evidenceUrl &&
    !getTransientVideoFile(item.operationId)
  ) {
    await updateQueuedActionStatus(item.operationId, 'NEEDS_ATTENTION', {
      lastError:
        'Video clip needs to be re-attached after restarting the browser. Your description and details are safely saved.',
    });
    return false;
  }

  inFlightOperationIds.add(item.operationId);
  await updateQueuedActionStatus(item.operationId, 'UPLOADING', {
    incrementAttempt: true,
    lastError: '',
  });

  try {
    const result = await processor(item);
    if (result.ok) {
      clearTransientVideoFile(item.operationId);
      await updateQueuedActionStatus(item.operationId, 'SUBMITTED', { lastError: '' });
      return true;
    }

    if (result.needsAttention) {
      await updateQueuedActionStatus(item.operationId, 'NEEDS_ATTENTION', {
        lastError: result.error || 'Action requires your attention before submitting.',
      });
      return false;
    }

    const nextStatus: QueuedActionStatus = isDeviceOnline() ? 'FAILED' : 'WAITING_FOR_CONNECTION';
    const backoffMs = Math.min(10 * 60 * 1000, 15_000 * Math.pow(2, Math.min(item.attempts, 5)));
    await updateQueuedActionStatus(item.operationId, nextStatus, {
      lastError: result.error || 'Upload interrupted. Will retry when connected.',
      nextRetryAt: Date.now() + backoffMs,
    });
    return false;
  } catch (err: any) {
    const nextStatus: QueuedActionStatus = isDeviceOnline() ? 'FAILED' : 'WAITING_FOR_CONNECTION';
    const backoffMs = Math.min(10 * 60 * 1000, 15_000 * Math.pow(2, Math.min(item.attempts, 5)));
    await updateQueuedActionStatus(item.operationId, nextStatus, {
      lastError: err?.message || 'Unable to sync queued item right now.',
      nextRetryAt: Date.now() + backoffMs,
    });
    return false;
  } finally {
    inFlightOperationIds.delete(item.operationId);
  }
}

export async function flushPendingActions(uid?: string | null, force = false): Promise<number> {
  if (!isDeviceOnline()) return 0;
  if (flushInFlight) return flushInFlight;

  flushInFlight = (async () => {
    let completed = 0;
    try {
      const items = await listQueueItems(uid || undefined);
      const now = Date.now();
      for (const item of items) {
        if (item.status === 'SUBMITTED' || item.status === 'NEEDS_ATTENTION' || item.status === 'UPLOADING') {
          continue;
        }
        if (!force && item.nextRetryAt && item.nextRetryAt > now) {
          continue;
        }
        const ok = await processSingleQueuedAction(item);
        if (ok) completed += 1;
      }
    } finally {
      flushInFlight = null;
    }
    return completed;
  })();

  return flushInFlight;
}
