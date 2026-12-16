import {
  getMessaging,
  getToken,
  onMessage,
  isSupported,
  deleteToken,
  Messaging,
} from 'firebase/messaging';
import { doc, setDoc, arrayUnion, arrayRemove, serverTimestamp, deleteDoc } from 'firebase/firestore';
import { app, db } from './firebaseConfig';
import { recordFirestoreWriteOrigin } from '../localFirst/observability';

export type PushPermissionStatus = 'granted' | 'denied' | 'default' | 'unsupported';

export type PushRegistrationState =
  | 'PUSH_ACTIVE'
  | 'PERMISSION_DEFAULT'
  | 'PERMISSION_DENIED'
  | 'UNSUPPORTED'
  | 'SW_FAILED'
  | 'FCM_FAILED'
  | 'SERVER_UNAVAILABLE';

const FCM_TOKEN_STORAGE_KEY = 'agm_fcm_token';
const FCM_SYNC_META_STORAGE_KEY = 'agm_fcm_synced_meta_v1';
const PUSH_SYNC_META_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SW_SCRIPT_PATH = '/firebase-messaging-sw.js';
const SW_READY_TIMEOUT_MS = 8000;

let messagingInstance: Messaging | null = null;
let swRegistrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
let permissionRequestPromise: Promise<EnablePushResult> | null = null;
const syncInFlightByUser = new Map<string, Promise<string | null>>();
const syncedTokenByUser = new Map<string, string>();

let browserPushSupported: boolean | null = null;
let swActiveReady = false;
let lastSwError: string | null = null;
let lastFcmError: string | null = null;
let serverFcmAvailable: boolean | null = null;
let serverFcmReason: string | null = null;
let permissionObserverAttached = false;

const diagnosticsListeners = new Set<() => void>();

const notifyDiagnosticsListeners = () => {
  diagnosticsListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  });
};

export type PushUnsupportedReason =
  | 'ios_non_standalone'
  | 'android_webview'
  | 'embedded_iframe'
  | 'insecure_context'
  | 'browser_unsupported'
  | null;

export interface PushDiagnostics {
  state: PushRegistrationState;
  stateLabel: string;
  detailMessage: string;
  permission: PushPermissionStatus;
  browserSupported: boolean;
  swReady: boolean;
  isInIframe: boolean;
  isIosNonStandalone: boolean;
  isAndroidWebView: boolean;
  unsupportedReason: PushUnsupportedReason;
  hasVapidKey: boolean;
  fcmToken: string | null;
  swError: string | null;
  fcmError: string | null;
  serverFcmAvailable: boolean | null;
  serverFcmReason: string | null;
}

export const sanitizePushErrorMessage = (rawError: unknown): string => {
  const raw = rawError instanceof Error ? rawError.message : String(rawError || 'Unknown push notification error');

  if (/messaging\/invalid-vapid-key|applicationServerKey/i.test(raw)) {
    return 'The configured Web Push VAPID key was rejected by Firebase Messaging.';
  }
  if (/messaging\/permission-blocked|messaging\/notifications-blocked/i.test(raw)) {
    return 'Notification permission is blocked in your browser settings.';
  }
  if (/messaging\/unsupported-browser/i.test(raw)) {
    return 'This browser context does not support Firebase Cloud Messaging push.';
  }
  if (/messaging\/failed-service-worker-registration/i.test(raw)) {
    return 'Firebase Messaging could not register or activate the messaging service worker.';
  }
  if (/messaging\/token-subscribe-failed|push service error|AbortError|Registration failed/i.test(raw)) {
    return 'The browser push service rejected the subscription request. Verify network connectivity and browser push settings.';
  }
  if (/cloudmessaging\.messages\.create|mismatched-credential|PERMISSION_DENIED/i.test(raw)) {
    return 'Server-side push delivery lacks Firebase Cloud Messaging send permission on this project.';
  }

  let sanitized = raw
    // Strip private key blocks or credentials
    .replace(/-----BEGIN[^-]*-----[\s\S]*?-----END[^-]*-----/g, '[redacted-key]')
    // Strip URL query strings that might carry tokens/keys
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]+/gi, '$1?[redacted]')
    // Strip key/token/secret assignments
    .replace(/(vapid(?:_?key)?|api(?:_?key)?|token|secret|credential|auth(?:orization)?|password)\s*[:=]\s*['"]?[A-Za-z0-9._:/+-]{8,}['"]?/gi, '$1=[redacted]')
    // Strip long base64url / JWT / Google API key strings
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[redacted-key]')
    .replace(/\bya29\.[0-9A-Za-z._-]+\b/g, '[redacted-token]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]');

  sanitized = sanitized.replace(/\s+/g, ' ').trim();
  if (!sanitized) {
    return 'Push notification registration failed.';
  }
  return sanitized.length > 220 ? `${sanitized.slice(0, 217)}...` : sanitized;
};

export const getCachedFcmToken = (): string | null => {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(FCM_TOKEN_STORAGE_KEY) : null;
  } catch {
    return null;
  }
};

const setCachedFcmToken = (token: string | null) => {
  try {
    if (typeof localStorage === 'undefined') return;
    if (token) {
      localStorage.setItem(FCM_TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(FCM_TOKEN_STORAGE_KEY);
    }
  } catch {
    // ignore storage limits
  }
};

type PersistedPushSyncMap = Record<string, { token: string; syncedAtMs: number }>;

const readPersistedPushSyncMap = (): PersistedPushSyncMap => {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(FCM_SYNC_META_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as PersistedPushSyncMap) : {};
  } catch {
    return {};
  }
};

const writePersistedPushSyncMap = (next: PersistedPushSyncMap): void => {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(FCM_SYNC_META_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage limits
  }
};

export const isPushTokenSyncedRecently = (userId: string, token: string): boolean => {
  if (!userId || !token) return false;
  const map = readPersistedPushSyncMap();
  const entry = map[userId];
  if (!entry || entry.token !== token) return false;
  return Date.now() - Number(entry.syncedAtMs || 0) < PUSH_SYNC_META_TTL_MS;
};

export const markPushTokenSynced = (userId: string, token: string): void => {
  if (!userId || !token) return;
  syncedTokenByUser.set(userId, token);
  const map = readPersistedPushSyncMap();
  map[userId] = { token, syncedAtMs: Date.now() };
  writePersistedPushSyncMap(map);
};

export const clearPushTokenSyncMeta = (userId?: string): void => {
  if (userId) {
    syncedTokenByUser.delete(userId);
    const map = readPersistedPushSyncMap();
    if (map[userId]) {
      delete map[userId];
      writePersistedPushSyncMap(map);
    }
    return;
  }
  syncedTokenByUser.clear();
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(FCM_SYNC_META_STORAGE_KEY);
    }
  } catch {
    // ignore storage limits
  }
};

const clearStaleCachedToken = () => {
  setCachedFcmToken(null);
  syncedTokenByUser.clear();
};

export const getPushPermissionStatus = (): PushPermissionStatus => {
  try {
    if (
      typeof window === 'undefined' ||
      typeof navigator === 'undefined' ||
      !('Notification' in window) ||
      !window.Notification ||
      !('serviceWorker' in navigator) ||
      !navigator.serviceWorker
    ) {
      return 'unsupported';
    }
    return (window.Notification.permission as PushPermissionStatus) || 'unsupported';
  } catch {
    return 'unsupported';
  }
};

const hasBasicPushApis = (): boolean => {
  try {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
    return Boolean(
      'Notification' in window &&
        window.Notification &&
        'serviceWorker' in navigator &&
        navigator.serviceWorker &&
        'PushManager' in window &&
        window.PushManager
    );
  } catch {
    return false;
  }
};

export const isEmbeddedIframe = (): boolean => {
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
};

export const isAndroidWebView = (): boolean => {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (!/Android/i.test(ua)) return false;
  if (/;\s*wv\b|\bwv\)|Webintoapp|Crosswalk|\bVersion\/\d+\.\d+/i.test(ua)) {
    return true;
  }
  return !hasBasicPushApis();
};

export const isIosDeviceNonStandalone = (): boolean => {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIos = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!isIos) return false;
  const standalone =
    (window.navigator as any)?.standalone === true ||
    (navigator as any)?.standalone === true ||
    window.matchMedia?.('(display-mode: standalone)')?.matches;
  return !standalone;
};

export const setServerPushStatus = (available: boolean | null, reason?: string | null) => {
  serverFcmAvailable = available;
  serverFcmReason = reason ? sanitizePushErrorMessage(reason) : null;
  notifyDiagnosticsListeners();
};

const attachPermissionObserver = () => {
  if (permissionObserverAttached || typeof navigator === 'undefined' || !('permissions' in navigator)) {
    return;
  }
  permissionObserverAttached = true;
  navigator.permissions
    .query({ name: 'notifications' as PermissionName })
    .then((permStatus) => {
      permStatus.onchange = () => {
        const perm = getPushPermissionStatus();
        if (perm !== 'granted') {
          clearStaleCachedToken();
          lastSwError = null;
          lastFcmError = null;
        }
        notifyDiagnosticsListeners();
      };
    })
    .catch(() => {
      // permissions.query for notifications is not supported on every browser
    });
};

export const subscribePushDiagnosticsChange = (listener: () => void): (() => void) => {
  attachPermissionObserver();
  diagnosticsListeners.add(listener);
  return () => {
    diagnosticsListeners.delete(listener);
  };
};

const hasValidVapidKey = (): boolean => {
  const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY;
  return Boolean(vapidKey && typeof vapidKey === 'string' && vapidKey.trim().length > 10);
};

export const getPushDiagnostics = (): PushDiagnostics => {
  const permission = getPushPermissionStatus();
  const isInIframe = isEmbeddedIframe();
  const isIosNonStandalone = isIosDeviceNonStandalone();
  const androidWebView = isAndroidWebView();
  const hasVapidKey = hasValidVapidKey();
  const browserSupported =
    browserPushSupported !== null ? browserPushSupported : hasBasicPushApis();

  if (permission !== 'granted' && getCachedFcmToken()) {
    clearStaleCachedToken();
  }

  const fcmToken = permission === 'granted' ? getCachedFcmToken() : null;

  let state: PushRegistrationState;
  let stateLabel: string;
  let detailMessage: string;
  let unsupportedReason: PushUnsupportedReason = null;

  if (permission === 'unsupported' || !browserSupported || isIosNonStandalone) {
    state = 'UNSUPPORTED';
    stateLabel = 'Push Unsupported';
    if (isIosNonStandalone) {
      unsupportedReason = 'ios_non_standalone';
      detailMessage =
        'On iPhone/iPad, tap Share → "Add to Home Screen" first, then open A-ReUse from your Home Screen to enable push notifications.';
    } else if (androidWebView) {
      unsupportedReason = 'android_webview';
      detailMessage =
        'This Android app wrapper uses an embedded WebView that lacks browser Web Push APIs. Open A-ReUse in Google Chrome (or install it from Chrome) to enable push alerts.';
    } else if (isInIframe) {
      unsupportedReason = 'embedded_iframe';
      detailMessage =
        'Embedded preview/app frames restrict web push APIs. Open A-ReUse directly in a browser tab to enable push alerts.';
    } else if (typeof window !== 'undefined' && window.isSecureContext === false) {
      unsupportedReason = 'insecure_context';
      detailMessage = 'Web push notifications require a secure HTTPS connection.';
    } else {
      unsupportedReason = 'browser_unsupported';
      detailMessage = 'This browser or device context does not support web push notifications.';
    }
  } else if (permission === 'denied') {
    state = 'PERMISSION_DENIED';
    stateLabel = 'Permission Denied';
    detailMessage =
      'Notifications are blocked in your browser or device settings. Allow notifications for this site, then tap Recheck Status.';
  } else if (permission === 'default') {
    state = 'PERMISSION_DEFAULT';
    stateLabel = 'Permission Needed';
    detailMessage = isInIframe
      ? 'Preview frames often block notification prompts. Open A-ReUse directly in a browser tab or tap Turn On Alerts to request permission.'
      : 'Allow notifications to receive phone push alerts when new challenges start, peer reviews update, or points are awarded.';
  } else if (lastSwError && !swActiveReady) {
    state = 'SW_FAILED';
    stateLabel = 'Service Worker Failed';
    detailMessage = lastSwError;
  } else if (!fcmToken) {
    state = 'FCM_FAILED';
    stateLabel = 'FCM Registration Failed';
    if (lastFcmError) {
      detailMessage = lastFcmError;
    } else if (!hasVapidKey) {
      detailMessage =
        'Push notification VAPID configuration is missing on this build, so Firebase Cloud Messaging cannot issue a device token.';
    } else {
      detailMessage =
        'Notification permission is granted, but Firebase Cloud Messaging has not issued an active device push token yet. Tap Retry Push Setup to try again.';
    }
  } else if (serverFcmAvailable === false) {
    state = 'SERVER_UNAVAILABLE';
    stateLabel = 'Server Push Unavailable';
    detailMessage =
      serverFcmReason ||
      'Device push token is registered, but server-side Firebase Cloud Messaging delivery is currently unavailable.';
  } else {
    state = 'PUSH_ACTIVE';
    stateLabel = 'Push Active';
    detailMessage = 'Push notifications are active for this browser and ready to receive alerts.';
  }

  return {
    state,
    stateLabel,
    detailMessage,
    permission,
    browserSupported,
    swReady: swActiveReady,
    isInIframe,
    isIosNonStandalone,
    isAndroidWebView: androidWebView,
    unsupportedReason,
    hasVapidKey,
    fcmToken,
    swError: lastSwError,
    fcmError: lastFcmError,
    serverFcmAvailable,
    serverFcmReason,
  };
};

const isMessagingServiceWorkerReg = (reg: ServiceWorkerRegistration | undefined): reg is ServiceWorkerRegistration => {
  if (!reg) return false;
  const workers = [reg.active, reg.waiting, reg.installing];
  return workers.some((worker) => {
    if (!worker?.scriptURL) return false;
    try {
      return new URL(worker.scriptURL).pathname === SW_SCRIPT_PATH;
    } catch {
      return worker.scriptURL.endsWith(SW_SCRIPT_PATH);
    }
  });
};

const waitForServiceWorkerReady = async (
  reg: ServiceWorkerRegistration,
  timeoutMs = SW_READY_TIMEOUT_MS
): Promise<ServiceWorkerRegistration> => {
  if (reg.active) {
    return reg;
  }

  const readyPromise = navigator.serviceWorker.ready.then((readyReg) => {
    if (readyReg?.active) {
      return readyReg;
    }
    if (reg.active) {
      return reg;
    }
    throw new Error('Service worker became ready without an active worker.');
  });

  const workerStatePromise = new Promise<ServiceWorkerRegistration>((resolve, reject) => {
    const targetWorker = reg.installing || reg.waiting;
    if (!targetWorker) return;

    const onStateChange = () => {
      if ((targetWorker.state === 'activated' && reg.active) || reg.active) {
        targetWorker.removeEventListener('statechange', onStateChange);
        resolve(reg);
      } else if (targetWorker.state === 'redundant') {
        targetWorker.removeEventListener('statechange', onStateChange);
        reject(new Error('Messaging service worker became redundant during activation.'));
      }
    };

    targetWorker.addEventListener('statechange', onStateChange);
  });

  const timeoutPromise = new Promise<never>((_, reject) => {
    setTimeout(() => {
      reject(new Error('Timed out waiting for the messaging service worker to become active.'));
    }, timeoutMs);
  });

  return Promise.race([readyPromise, workerStatePromise, timeoutPromise]);
};

const formatServiceWorkerError = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err || 'Unknown service worker error');
  if (/SecurityError|insecure|permission|denied/i.test(raw)) {
    return isEmbeddedIframe()
      ? 'Service worker registration is blocked inside an embedded preview frame. Open A-ReUse directly in a browser tab.'
      : `Service worker registration blocked by browser security settings (${sanitizePushErrorMessage(raw)}).`;
  }
  return `Service worker registration failed: ${sanitizePushErrorMessage(raw)}`;
};

export const registerMessagingServiceWorker = async (): Promise<ServiceWorkerRegistration | null> => {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    swActiveReady = false;
    lastSwError = 'Service workers are not supported in this browser.';
    lastFcmError = null;
    clearStaleCachedToken();
    notifyDiagnosticsListeners();
    return null;
  }

  if (swRegistrationPromise) {
    const cached = await swRegistrationPromise;
    if (cached?.active && cached.active.state !== 'redundant') {
      return cached;
    }
    swRegistrationPromise = null;
  }

  if (!swRegistrationPromise) {
    swRegistrationPromise = (async () => {
      try {
        // Reuse existing registration for /firebase-messaging-sw.js to avoid duplicates
        const rootReg = await navigator.serviceWorker.getRegistration('/');
        let reg: ServiceWorkerRegistration | undefined = isMessagingServiceWorkerReg(rootReg)
          ? rootReg
          : undefined;

        if (!reg) {
          const allRegs = await navigator.serviceWorker.getRegistrations().catch(() => []);
          reg = allRegs.find((item) => isMessagingServiceWorkerReg(item));
        }

        if (!reg) {
          reg = await navigator.serviceWorker.register(SW_SCRIPT_PATH, { scope: '/' });
        }

        const activeReg = await waitForServiceWorkerReady(reg);
        if (!activeReg || !activeReg.active) {
          throw new Error('Messaging service worker did not reach an active state.');
        }

        swActiveReady = true;
        lastSwError = null;
        notifyDiagnosticsListeners();
        return activeReg;
      } catch (err) {
        const msg = formatServiceWorkerError(err);
        swActiveReady = false;
        lastSwError = msg;
        lastFcmError = null;
        clearStaleCachedToken();
        console.warn('[Push]', msg);
        // Clear cached promise so future retries can recover cleanly
        swRegistrationPromise = null;
        notifyDiagnosticsListeners();
        return null;
      }
    })();
  }

  return swRegistrationPromise;
};

export const registerAppShellServiceWorker = async (): Promise<ServiceWorkerRegistration | null> => {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  if (isEmbeddedIframe() || window.isSecureContext === false) {
    return null;
  }
  return registerMessagingServiceWorker().catch(() => null);
};

let messagingIndexedDbHealthy: boolean | null = null;

const canOpenIndexedDbForMessaging = async (): Promise<boolean> => {
  if (messagingIndexedDbHealthy === false) return false;
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined' || !indexedDB) {
    messagingIndexedDbHealthy = false;
    return false;
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (!ok) messagingIndexedDbHealthy = false;
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 1200);
    try {
      const req = indexedDB.open('agm_push_idb_check', 1);
      req.onerror = () => {
        clearTimeout(timer);
        finish(false);
      };
      req.onblocked = () => {
        clearTimeout(timer);
        finish(false);
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        try {
          req.result.close();
        } catch {
          // ignore close errors
        }
        finish(true);
      };
    } catch {
      clearTimeout(timer);
      finish(false);
    }
  });
};

const getMessagingInstance = async (): Promise<Messaging | null> => {
  if (!app || typeof window === 'undefined') return null;
  if (isEmbeddedIframe() || !hasBasicPushApis() || isIosDeviceNonStandalone()) {
    browserPushSupported = false;
    return null;
  }
  try {
    const idbOk = await canOpenIndexedDbForMessaging();
    if (!idbOk) {
      browserPushSupported = false;
      lastFcmError = 'Browser local storage for push notifications is unavailable.';
      notifyDiagnosticsListeners();
      return null;
    }
    const supported = await isSupported().catch(() => false);
    browserPushSupported = supported && hasBasicPushApis();
    if (!supported) {
      lastFcmError = 'Firebase Cloud Messaging is not supported in this browser.';
      notifyDiagnosticsListeners();
      return null;
    }
    if (!messagingInstance) {
      messagingInstance = getMessaging(app);
    }
    return messagingInstance;
  } catch (err: any) {
    lastFcmError = sanitizePushErrorMessage(err?.message || 'Unable to initialize Firebase Messaging.');
    notifyDiagnosticsListeners();
    return null;
  }
};

export const savePushTokenRecord = async (userId: string, token: string): Promise<void> => {
  if (!db || !userId || !token) return;
  const safeTokenId = `${userId}_${token.slice(-24).replace(/[^a-zA-Z0-9_-]/g, '')}`;
  await Promise.all([
    setDoc(
      doc(db, 'pushTokens', safeTokenId),
      {
        id: safeTokenId,
        userId,
        token,
        platform: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 120) : 'web',
        updatedAt: new Date().toISOString(),
        serverUpdatedAt: serverTimestamp(),
      },
      { merge: true }
    ),
    setDoc(
      doc(db, 'users', userId),
      {
        fcmTokens: arrayUnion(token),
        pushNotificationsEnabled: true,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    ),
  ]);
  recordFirestoreWriteOrigin('pushTokenSave', 2);
};

export const removePushTokenRecord = async (userId: string, token?: string): Promise<void> => {
  if (!db || !userId) return;
  try {
    clearPushTokenSyncMeta(userId);
    if (token) {
      const safeTokenId = `${userId}_${token.slice(-24).replace(/[^a-zA-Z0-9_-]/g, '')}`;
      await Promise.all([
        deleteDoc(doc(db, 'pushTokens', safeTokenId)).catch(() => {}),
        setDoc(
          doc(db, 'users', userId),
          {
            fcmTokens: arrayRemove(token),
            pushNotificationsEnabled: false,
          },
          { merge: true }
        ),
      ]);
      recordFirestoreWriteOrigin('pushTokenRemove', 2);
    } else {
      await setDoc(
        doc(db, 'users', userId),
        {
          pushNotificationsEnabled: false,
        },
        { merge: true }
      );
      recordFirestoreWriteOrigin('pushTokenRemove', 1);
    }
  } catch (err) {
    console.warn('[Push] Failed removing token record:', err);
  }
};

export interface EnablePushResult {
  permission: PushPermissionStatus;
  fcmToken: string | null;
  swReady: boolean;
  hasVapidKey: boolean;
  isInIframe: boolean;
  isIosNonStandalone: boolean;
  swError?: string | null;
  fcmError?: string | null;
  diagnostics: PushDiagnostics;
  message: string;
}

const obtainFcmToken = async (
  swReg: ServiceWorkerRegistration | null
): Promise<{ token: string | null; error: string | null }> => {
  const messaging = await getMessagingInstance();
  if (!messaging) {
    clearStaleCachedToken();
    const err = lastFcmError || 'Firebase Messaging is unsupported in this browser context.';
    lastFcmError = err;
    notifyDiagnosticsListeners();
    return {
      token: null,
      error: err,
    };
  }
  if (!swReg) {
    clearStaleCachedToken();
    const err = lastSwError || lastFcmError || 'Messaging service worker registration is unavailable.';
    if (!lastSwError) {
      lastFcmError = err;
    }
    notifyDiagnosticsListeners();
    return {
      token: null,
      error: err,
    };
  }

  let activeSwReg: ServiceWorkerRegistration = swReg;
  if (!activeSwReg.active) {
    try {
      activeSwReg = await waitForServiceWorkerReady(swReg);
    } catch (err) {
      const msg = formatServiceWorkerError(err);
      swActiveReady = false;
      lastSwError = msg;
      lastFcmError = null;
      clearStaleCachedToken();
      notifyDiagnosticsListeners();
      return { token: null, error: msg };
    }
  }

  if (!activeSwReg.active) {
    const msg = 'Messaging service worker did not become active before requesting an FCM token.';
    swActiveReady = false;
    lastSwError = msg;
    lastFcmError = null;
    clearStaleCachedToken();
    notifyDiagnosticsListeners();
    return { token: null, error: msg };
  }

  swActiveReady = true;
  lastSwError = null;

  if (!hasValidVapidKey()) {
    const msg =
      'Push notification VAPID configuration is missing, so Firebase Cloud Messaging cannot generate a token.';
    clearStaleCachedToken();
    lastFcmError = msg;
    notifyDiagnosticsListeners();
    return { token: null, error: msg };
  }

  try {
    const vapidKey = String(import.meta.env.VITE_FIREBASE_VAPID_KEY).trim();
    const token = await getToken(messaging, {
      serviceWorkerRegistration: activeSwReg,
      vapidKey,
    });
    if (token) {
      lastFcmError = null;
      setCachedFcmToken(token);
      notifyDiagnosticsListeners();
      return { token, error: null };
    }
    const msg = 'No FCM registration token was returned by Firebase Messaging.';
    clearStaleCachedToken();
    lastFcmError = msg;
    notifyDiagnosticsListeners();
    return { token: null, error: msg };
  } catch (err: any) {
    const code = err?.code ? `[${err.code}] ` : '';
    const msg = sanitizePushErrorMessage(`${code}${err?.message || String(err)}`);
    clearStaleCachedToken();
    lastFcmError = msg;
    console.warn('[Push] FCM token registration note:', msg);
    notifyDiagnosticsListeners();
    return { token: null, error: msg };
  }
};

export const requestAndRegisterPushNotifications = async (
  userId: string,
  options?: { skipClientWrite?: boolean }
): Promise<EnablePushResult> => {
  if (permissionRequestPromise) {
    return permissionRequestPromise;
  }

  permissionRequestPromise = (async () => {
    const inIframe = isEmbeddedIframe();
    const iosNonStandalone = isIosDeviceNonStandalone();
    const hasVapidKey = hasValidVapidKey();

    if (iosNonStandalone) {
      clearStaleCachedToken();
      notifyDiagnosticsListeners();
      const diagnostics = getPushDiagnostics();
      return {
        permission: 'unsupported' as PushPermissionStatus,
        fcmToken: null,
        swReady: false,
        hasVapidKey,
        isInIframe: inIframe,
        isIosNonStandalone: true,
        diagnostics,
        message: diagnostics.detailMessage,
      };
    }

    if (
      typeof window === 'undefined' ||
      !('Notification' in window) ||
      !('serviceWorker' in navigator) ||
      !hasBasicPushApis() ||
      inIframe
    ) {
      browserPushSupported = false;
      clearStaleCachedToken();
      notifyDiagnosticsListeners();
      const diagnostics = getPushDiagnostics();
      return {
        permission: 'unsupported' as PushPermissionStatus,
        fcmToken: null,
        swReady: false,
        hasVapidKey,
        isInIframe: inIframe,
        isIosNonStandalone: false,
        diagnostics,
        message: diagnostics.detailMessage,
      };
    }

    // Check messaging support before requesting permission if PushManager is missing
    const idbOk = await canOpenIndexedDbForMessaging();
    const fcmSupported = idbOk ? await isSupported().catch(() => false) : false;
    browserPushSupported = idbOk && fcmSupported && hasBasicPushApis();
    if (!browserPushSupported) {
      clearStaleCachedToken();
      notifyDiagnosticsListeners();
      const diagnostics = getPushDiagnostics();
      return {
        permission: 'unsupported' as PushPermissionStatus,
        fcmToken: null,
        swReady: false,
        hasVapidKey,
        isInIframe: inIframe,
        isIosNonStandalone: false,
        diagnostics,
        message: diagnostics.detailMessage,
      };
    }

    let permission: PushPermissionStatus = window.Notification.permission as PushPermissionStatus;
    if (permission === 'default') {
      try {
        permission = (await window.Notification.requestPermission()) as PushPermissionStatus;
      } catch {
        permission = window.Notification.permission as PushPermissionStatus;
      }
    }

    if (permission !== 'granted') {
      clearStaleCachedToken();
      if (userId) clearPushTokenSyncMeta(userId);
      lastSwError = null;
      lastFcmError = null;
      notifyDiagnosticsListeners();
      const diagnostics = getPushDiagnostics();
      return {
        permission,
        fcmToken: null,
        swReady: false,
        hasVapidKey,
        isInIframe: inIframe,
        isIosNonStandalone: false,
        diagnostics,
        message: diagnostics.detailMessage,
      };
    }

    // Reset cached SW failure on explicit retry/enable attempt
    swRegistrationPromise = null;
    lastSwError = null;
    lastFcmError = null;

    const priorCachedToken = getCachedFcmToken();
    const hadSyncedMeta = Boolean(userId && readPersistedPushSyncMap()[userId]?.token);

    const swReg = await registerMessagingServiceWorker();
    const swReady = Boolean(swReg?.active);
    const { token: fcmToken, error: fcmError } = await obtainFcmToken(swReg);

    if (fcmToken && userId) {
      if (!options?.skipClientWrite && !isPushTokenSyncedRecently(userId, fcmToken)) {
        await savePushTokenRecord(userId, fcmToken).catch(() => {});
        markPushTokenSynced(userId, fcmToken);
      }
    } else if (!fcmToken && userId && db && (priorCachedToken || hadSyncedMeta)) {
      // Do not falsely advertise push enabled when a previously enabled token can no longer be obtained
      clearPushTokenSyncMeta(userId);
      await setDoc(
        doc(db, 'users', userId),
        { pushNotificationsEnabled: false },
        { merge: true }
      )
        .then(() => {
          recordFirestoreWriteOrigin('pushTokenClear', 1);
        })
        .catch(() => {});
    }

    const diagnostics = getPushDiagnostics();
    return {
      permission: 'granted' as PushPermissionStatus,
      fcmToken,
      swReady,
      hasVapidKey,
      isInIframe: inIframe,
      isIosNonStandalone: false,
      swError: lastSwError,
      fcmError,
      diagnostics,
      message: diagnostics.detailMessage,
    };
  })();

  try {
    return await permissionRequestPromise;
  } finally {
    permissionRequestPromise = null;
  }
};

export const syncExistingPushRegistration = async (
  userId: string,
  options?: { skipClientWrite?: boolean }
): Promise<string | null> => {
  const permission = getPushPermissionStatus();
  if (permission !== 'granted') {
    clearStaleCachedToken();
    if (userId) clearPushTokenSyncMeta(userId);
    notifyDiagnosticsListeners();
    return null;
  }

  const syncKey = `${userId || '__anonymous__'}_${options?.skipClientWrite ? 'skip' : 'write'}`;
  const existingInFlight = syncInFlightByUser.get(syncKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const syncPromise = (async () => {
    if (isEmbeddedIframe() || !hasBasicPushApis() || isIosDeviceNonStandalone()) {
      browserPushSupported = false;
      clearStaleCachedToken();
      notifyDiagnosticsListeners();
      return null;
    }
    const idbOk = await canOpenIndexedDbForMessaging();
    const fcmSupported = idbOk ? await isSupported().catch(() => false) : false;
    browserPushSupported = idbOk && fcmSupported && hasBasicPushApis();
    if (!browserPushSupported || isIosDeviceNonStandalone()) {
      clearStaleCachedToken();
      notifyDiagnosticsListeners();
      return null;
    }

    const swReg = await registerMessagingServiceWorker();
    if (!swReg || !swReg.active) {
      return null;
    }

    const { token } = await obtainFcmToken(swReg);
    if (token) {
      if (
        !options?.skipClientWrite &&
        userId &&
        syncedTokenByUser.get(userId) !== token &&
        !isPushTokenSyncedRecently(userId, token)
      ) {
        await savePushTokenRecord(userId, token).catch(() => {});
        markPushTokenSynced(userId, token);
      }
      return token;
    }
    return null;
  })();

  syncInFlightByUser.set(syncKey, syncPromise);
  try {
    return await syncPromise;
  } finally {
    syncInFlightByUser.delete(syncKey);
  }
};

export const refreshPushDiagnosticsAsync = async (
  userId?: string,
  forceRetry = false
): Promise<PushDiagnostics> => {
  if (typeof window === 'undefined') {
    return getPushDiagnostics();
  }

  if (isEmbeddedIframe() || !hasBasicPushApis() || isIosDeviceNonStandalone()) {
    browserPushSupported = false;
    clearStaleCachedToken();
    notifyDiagnosticsListeners();
    return getPushDiagnostics();
  }

  const idbOk = await canOpenIndexedDbForMessaging();
  const fcmSupported = idbOk ? await isSupported().catch(() => false) : false;
  browserPushSupported = idbOk && fcmSupported && hasBasicPushApis();

  const permission = getPushPermissionStatus();
  if (permission !== 'granted' || !browserPushSupported || isIosDeviceNonStandalone()) {
    clearStaleCachedToken();
    lastSwError = null;
    lastFcmError = null;
    notifyDiagnosticsListeners();
    return getPushDiagnostics();
  }

  if (forceRetry) {
    swRegistrationPromise = null;
    lastSwError = null;
    lastFcmError = null;
  }

  await syncExistingPushRegistration(userId || '', { skipClientWrite: true });
  return getPushDiagnostics();
};

export const disablePushNotifications = async (userId: string, token?: string): Promise<void> => {
  const targetToken = token || getCachedFcmToken() || undefined;
  const messaging = await getMessagingInstance();
  if (messaging && targetToken) {
    await deleteToken(messaging).catch(() => {});
  }
  clearStaleCachedToken();
  clearPushTokenSyncMeta(userId);
  notifyDiagnosticsListeners();
  await Promise.allSettled([
    import('../api')
      .then(({ api }) => api.unregisterPushToken(targetToken))
      .catch(() => {}),
    removePushTokenRecord(userId, targetToken),
  ]);
};

export const resetLocalPushSessionCache = (prevUserId?: string | null): void => {
  if (prevUserId) {
    syncedTokenByUser.delete(prevUserId);
  } else {
    syncedTokenByUser.clear();
  }
  clearStaleCachedToken();
  notifyDiagnosticsListeners();
};

export const unregisterDevicePushOnLogout = async (userId?: string): Promise<void> => {
  const cachedToken = getCachedFcmToken();
  if (!cachedToken) return;
  clearStaleCachedToken();
  if (userId) clearPushTokenSyncMeta(userId);
  notifyDiagnosticsListeners();

  const tasks: Array<Promise<unknown>> = [
    import('../api')
      .then(({ api }) => api.unregisterPushToken(cachedToken))
      .catch(() => {}),
  ];
  if (userId) {
    tasks.push(removePushTokenRecord(userId, cachedToken).catch(() => {}));
  }

  await Promise.race([
    Promise.allSettled(tasks),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]).catch(() => {});
};

export const subscribeForegroundPushMessages = (
  callback: (payload: { title: string; body: string; linkTab?: string }) => void
): (() => void) => {
  // Never initialize Firebase Messaging on boot inside iframes or when permission is not granted;
  // getMessaging() triggers an unawaited isWindowSupported() promise that rejects on unsupported/full-disk browsers.
  if (isEmbeddedIframe() || !hasBasicPushApis() || getPushPermissionStatus() !== 'granted') {
    return () => {};
  }

  let unsubscribe = () => {};
  let active = true;

  getMessagingInstance()
    .then((messaging) => {
      if (!active || !messaging) return;
      unsubscribe = onMessage(messaging, (payload) => {
        const title = payload?.notification?.title || payload?.data?.title || 'A-ReUse Alert';
        const body = payload?.notification?.body || payload?.data?.body || '';
        const linkTab = payload?.data?.linkTab;
        callback({ title, body, linkTab });
      });
    })
    .catch(() => {});

  return () => {
    active = false;
    unsubscribe();
  };
};

export const showLocalDeviceNotification = async (
  title: string,
  body: string,
  linkTab = 'home',
  tag = 'a-reuse-local'
): Promise<boolean> => {
  if (typeof window === 'undefined' || !('Notification' in window) || window.Notification.permission !== 'granted') {
    return false;
  }
  try {
    const swReg = await registerMessagingServiceWorker();
    if (swReg && typeof swReg.showNotification === 'function') {
      await swReg.showNotification(title, {
        body,
        icon: '/InShot_20260917_104142121.png',
        badge: '/InShot_20260917_104142121.png',
        tag,
        data: { linkTab, url: `/?tab=${encodeURIComponent(linkTab)}` },
      });
      return true;
    }
    const notif = new window.Notification(title, {
      body,
      icon: '/InShot_20260917_104142121.png',
      tag,
    });
    notif.onclick = () => {
      window.focus();
      notif.close();
    };
    return true;
  } catch {
    return false;
  }
};
