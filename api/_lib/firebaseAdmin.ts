import process from 'node:process';
import {
  type App as AdminApp,
  cert,
  getApp,
  getApps,
  initializeApp,
  type ServiceAccount,
} from 'firebase-admin/app';
import { type Auth, getAuth } from 'firebase-admin/auth';
import { type Firestore, getFirestore, initializeFirestore } from 'firebase-admin/firestore';
import { getMessaging, type Messaging } from 'firebase-admin/messaging';

export const DEFAULT_FIREBASE_PROJECT_ID = 'a-reuse';
export const DEFAULT_FIRESTORE_DATABASE_ID =
  'ai-studio-awarenessglobalm-7a8f1a0a-dbac-4c91-b480-ddd0bbba435f';

const SERVER_FCM_CACHE_MS = 5 * 60 * 1000;

export const FIREBASE_PROJECT_ID =
  (process.env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim() ||
  DEFAULT_FIREBASE_PROJECT_ID;

export const FIRESTORE_DATABASE_ID =
  (process.env.FIREBASE_DATABASE_ID || DEFAULT_FIRESTORE_DATABASE_ID).trim() ||
  DEFAULT_FIRESTORE_DATABASE_ID;

let cachedAdminApp: AdminApp | null = null;
let cachedAdminAuth: Auth | null = null;
let cachedAdminDb: Firestore | null = null;
let cachedAdminMessaging: Messaging | null = null;
let cachedInitError: string | null = null;

let cachedServerFcmAvailable: boolean | null = null;
let cachedServerFcmReason: string | null = null;
let cachedServerFcmCheckedAt = 0;

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function normalizePrivateKey(raw?: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const normalized = stripWrappingQuotes(raw).replace(/\\n/g, '\n').trim();
  if (!normalized || !normalized.includes('BEGIN') || !normalized.includes('PRIVATE KEY')) {
    return null;
  }
  return normalized;
}

function getServiceAccountFromEnv(): ServiceAccount | null {
  const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const privateKey = normalizePrivateKey(process.env.FIREBASE_PRIVATE_KEY);

  if (!clientEmail || !privateKey) {
    return null;
  }

  return {
    projectId: FIREBASE_PROJECT_ID,
    clientEmail,
    privateKey,
  };
}

export function hasServiceAccountCredentials(): boolean {
  return getServiceAccountFromEnv() !== null;
}

export function sanitizeServerErrorReason(rawError: unknown): string {
  const raw =
    rawError instanceof Error ? rawError.message : String(rawError || 'Server error');

  return raw
    .replace(/-----BEGIN[^-]*-----[\s\S]*?-----END[^-]*-----/g, '[redacted-key]')
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]+/gi, '$1?[redacted]')
    .replace(
      /(api(?:_?key)?|private_?key|client_?email|token|secret|credential|auth(?:orization)?|password)\s*[:=]\s*['"]?[A-Za-z0-9._:/+@-]{6,}['"]?/gi,
      '$1=[redacted]'
    )
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[redacted-key]')
    .replace(/\bya29\.[0-9A-Za-z._-]+\b/g, '[redacted-token]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
}

export function classifyServerFcmError(err: unknown): {
  isPermissionError: boolean;
  isCredentialError: boolean;
  safeReason: string;
} {
  const code = String((err as any)?.code || '');
  const msg = String((err as any)?.message || err || '');

  if (!hasServiceAccountCredentials() && /credential|default credentials|metadata/i.test(msg)) {
    return {
      isPermissionError: true,
      isCredentialError: true,
      safeReason:
        'Firebase Admin service account credentials are not configured on the server.',
    };
  }

  if (
    code === 'messaging/mismatched-credential' ||
    code === 'messaging/authentication-error' ||
    code === 'messaging/third-party-auth-error' ||
    /PERMISSION_DENIED|cloudmessaging\.messages\.create|credential|Could not load the default credentials/i.test(
      msg
    )
  ) {
    return {
      isPermissionError: true,
      isCredentialError: /Could not load the default credentials|credential/i.test(msg),
      safeReason:
        'Server-side push delivery lacks Firebase Cloud Messaging send permission on this project.',
    };
  }

  return {
    isPermissionError: false,
    isCredentialError: false,
    safeReason: 'Server-side push delivery is temporarily unavailable.',
  };
}

function getOrInitializeAdminApp(): AdminApp | null {
  if (cachedAdminApp) {
    return cachedAdminApp;
  }

  try {
    if (getApps().length > 0) {
      cachedAdminApp = getApp();
      return cachedAdminApp;
    }

    const serviceAccount = getServiceAccountFromEnv();
    if (serviceAccount) {
      cachedAdminApp = initializeApp({
        credential: cert(serviceAccount),
        projectId: FIREBASE_PROJECT_ID,
      });
    } else {
      // Allows ID token verification (which requires no IAM) and ADC in managed runtimes.
      cachedAdminApp = initializeApp({
        projectId: FIREBASE_PROJECT_ID,
      });
    }

    cachedInitError = null;
    return cachedAdminApp;
  } catch (err) {
    cachedInitError =
      'Firebase Admin SDK failed to initialize with the configured environment settings.';
    console.warn('[FirebaseAdmin] Initialization note:', sanitizeServerErrorReason(err));
    return null;
  }
}

export function getAdminAuth(): Auth | null {
  if (cachedAdminAuth) return cachedAdminAuth;
  const app = getOrInitializeAdminApp();
  if (!app) return null;
  try {
    cachedAdminAuth = getAuth(app);
    return cachedAdminAuth;
  } catch (err) {
    console.warn('[FirebaseAdmin] Auth init note:', sanitizeServerErrorReason(err));
    return null;
  }
}

export function getAdminFirestore(): Firestore | null {
  if (cachedAdminDb) return cachedAdminDb;
  const app = getOrInitializeAdminApp();
  if (!app) return null;

  // Guard explicitly against connecting to "(default)" when the named database ID is required.
  const databaseId = FIRESTORE_DATABASE_ID;
  if (!databaseId || databaseId === '(default)') {
    console.warn('[FirebaseAdmin] Invalid or missing named Firestore database ID.');
    return null;
  }

  try {
    try {
      cachedAdminDb = initializeFirestore(app, { preferRest: true }, databaseId);
    } catch {
      cachedAdminDb = getFirestore(app, databaseId);
    }
    return cachedAdminDb;
  } catch (err) {
    console.warn('[FirebaseAdmin] Firestore init note:', sanitizeServerErrorReason(err));
    return null;
  }
}

export function getAdminMessaging(): Messaging | null {
  if (cachedAdminMessaging) return cachedAdminMessaging;
  const app = getOrInitializeAdminApp();
  if (!app) return null;
  try {
    cachedAdminMessaging = getMessaging(app);
    return cachedAdminMessaging;
  } catch (err) {
    console.warn('[FirebaseAdmin] Messaging init note:', sanitizeServerErrorReason(err));
    return null;
  }
}

export function updateCachedServerFcmStatus(available: boolean, reason: string | null = null): void {
  cachedServerFcmAvailable = available;
  cachedServerFcmReason = available ? null : reason || 'Server-side push delivery is unavailable.';
  cachedServerFcmCheckedAt = Date.now();
}

export async function checkServerFcmPermissionAsync(forceRefresh = false): Promise<{
  available: boolean;
  reason: string | null;
}> {
  if (cachedInitError) {
    return { available: false, reason: cachedInitError };
  }

  if (!hasServiceAccountCredentials()) {
    const reason =
      'Server-side push delivery credentials (FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY) are not configured on the server.';
    updateCachedServerFcmStatus(false, reason);
    return { available: false, reason };
  }

  const messaging = getAdminMessaging();
  if (!messaging) {
    return {
      available: false,
      reason: 'Server messaging client is not initialized.',
    };
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedServerFcmAvailable !== null &&
    now - cachedServerFcmCheckedAt < SERVER_FCM_CACHE_MS
  ) {
    return {
      available: cachedServerFcmAvailable,
      reason: cachedServerFcmReason,
    };
  }

  try {
    await messaging.send(
      {
        token: 'probe-invalid-token-format',
        notification: { title: 'probe', body: 'probe' },
      },
      true
    );
    updateCachedServerFcmStatus(true, null);
  } catch (err: any) {
    const code = String(err?.code || '');
    if (
      code === 'messaging/invalid-argument' ||
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token'
    ) {
      updateCachedServerFcmStatus(true, null);
    } else {
      const classified = classifyServerFcmError(err);
      updateCachedServerFcmStatus(false, classified.safeReason);
    }
  }

  return {
    available: Boolean(cachedServerFcmAvailable),
    reason: cachedServerFcmReason,
  };
}

export function getAdminRuntimeSummary(): {
  projectId: string;
  databaseId: string;
  credentialsConfigured: boolean;
  authReady: boolean;
  firestoreReady: boolean;
  messagingReady: boolean;
} {
  return {
    projectId: FIREBASE_PROJECT_ID,
    databaseId: FIRESTORE_DATABASE_ID,
    credentialsConfigured: hasServiceAccountCredentials(),
    authReady: getAdminAuth() !== null,
    firestoreReady: hasServiceAccountCredentials() && getAdminFirestore() !== null,
    messagingReady: hasServiceAccountCredentials() && getAdminMessaging() !== null,
  };
}
