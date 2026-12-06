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

export type PushPermissionStatus = 'granted' | 'denied' | 'default' | 'unsupported';

const FCM_TOKEN_STORAGE_KEY = 'agm_fcm_token';
let messagingInstance: Messaging | null = null;
let swRegistrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
let lastFcmError: string | null = null;

export interface PushDiagnostics {
  permission: PushPermissionStatus;
  isInIframe: boolean;
  isIosNonStandalone: boolean;
  hasVapidKey: boolean;
  fcmToken: string | null;
  fcmError: string | null;
}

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

export const getPushPermissionStatus = (): PushPermissionStatus => {
  if (typeof window === 'undefined' || !('Notification' in window) || !('serviceWorker' in navigator)) {
    return 'unsupported';
  }
  return Notification.permission as PushPermissionStatus;
};

export const isEmbeddedIframe = (): boolean => {
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
};

export const isIosDeviceNonStandalone = (): boolean => {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIos = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!isIos) return false;
  const standalone =
    (window.navigator as any).standalone === true ||
    window.matchMedia?.('(display-mode: standalone)')?.matches;
  return !standalone;
};

export const getPushDiagnostics = (): PushDiagnostics => {
  const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY;
  return {
    permission: getPushPermissionStatus(),
    isInIframe: isEmbeddedIframe(),
    isIosNonStandalone: isIosDeviceNonStandalone(),
    hasVapidKey: Boolean(vapidKey && typeof vapidKey === 'string' && vapidKey.trim().length > 10),
    fcmToken: getCachedFcmToken(),
    fcmError: lastFcmError,
  };
};

export const registerMessagingServiceWorker = async (): Promise<ServiceWorkerRegistration | null> => {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  if (!swRegistrationPromise) {
    swRegistrationPromise = navigator.serviceWorker
      .register('/firebase-messaging-sw.js', { scope: '/' })
      .catch((err) => {
        console.warn('[Push] Service worker registration skipped:', err);
        return null;
      });
  }
  return swRegistrationPromise;
};

const getMessagingInstance = async (): Promise<Messaging | null> => {
  if (!app || typeof window === 'undefined') return null;
  try {
    const supported = await isSupported();
    if (!supported) return null;
    if (!messagingInstance) {
      messagingInstance = getMessaging(app);
    }
    return messagingInstance;
  } catch {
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
};

export const removePushTokenRecord = async (userId: string, token?: string): Promise<void> => {
  if (!db || !userId) return;
  try {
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
    } else {
      await setDoc(
        doc(db, 'users', userId),
        {
          pushNotificationsEnabled: false,
        },
        { merge: true }
      );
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
  fcmError?: string | null;
  message: string;
}

const obtainFcmToken = async (swReg: ServiceWorkerRegistration | null): Promise<{ token: string | null; error: string | null }> => {
  const messaging = await getMessagingInstance();
  if (!messaging || !swReg) {
    return { token: null, error: !swReg ? 'Service worker unavailable' : 'Firebase Messaging unsupported in this browser' };
  }

  try {
    const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY;
    const tokenOptions: { serviceWorkerRegistration: ServiceWorkerRegistration; vapidKey?: string } = {
      serviceWorkerRegistration: swReg,
    };
    if (vapidKey && typeof vapidKey === 'string' && vapidKey.trim().length > 10) {
      tokenOptions.vapidKey = vapidKey.trim();
    }
    const token = await getToken(messaging, tokenOptions);
    if (token) {
      lastFcmError = null;
      setCachedFcmToken(token);
      return { token, error: null };
    }
    lastFcmError = 'No FCM registration token returned.';
    return { token: null, error: lastFcmError };
  } catch (err: any) {
    const msg = err?.message || String(err);
    lastFcmError = msg;
    console.warn('[Push] FCM token registration note:', msg);
    return { token: null, error: msg };
  }
};

export const requestAndRegisterPushNotifications = async (
  userId: string
): Promise<EnablePushResult> => {
  const inIframe = isEmbeddedIframe();
  const iosNonStandalone = isIosDeviceNonStandalone();
  const hasVapidKey = Boolean(
    import.meta.env.VITE_FIREBASE_VAPID_KEY &&
      String(import.meta.env.VITE_FIREBASE_VAPID_KEY).trim().length > 10
  );

  if (iosNonStandalone) {
    return {
      permission: 'unsupported',
      fcmToken: null,
      swReady: false,
      hasVapidKey,
      isInIframe: inIframe,
      isIosNonStandalone: true,
      message: 'On iPhone/iPad, tap Share → "Add to Home Screen" first, then open A-ReUse from your Home Screen to turn on phone notifications.',
    };
  }

  if (typeof window === 'undefined' || !('Notification' in window)) {
    return {
      permission: 'unsupported',
      fcmToken: null,
      swReady: false,
      hasVapidKey,
      isInIframe: inIframe,
      isIosNonStandalone: false,
      message: 'Web notifications are not supported on this browser.',
    };
  }

  let permission: PushPermissionStatus = Notification.permission as PushPermissionStatus;
  if (permission === 'default') {
    try {
      permission = (await Notification.requestPermission()) as PushPermissionStatus;
    } catch {
      permission = Notification.permission as PushPermissionStatus;
    }
  }

  if (permission !== 'granted') {
    return {
      permission,
      fcmToken: null,
      swReady: false,
      hasVapidKey,
      isInIframe: inIframe,
      isIosNonStandalone: false,
      message: inIframe
        ? 'Embedded preview frames block notification prompts. Open the standalone A-ReUse web link in Chrome/Safari to allow phone alerts.'
        : permission === 'denied'
        ? 'Notifications are blocked in your browser/device settings. Allow notifications for this site to receive phone alerts.'
        : 'Notification permission was dismissed.',
    };
  }

  const swReg = await registerMessagingServiceWorker();
  const { token: fcmToken, error: fcmError } = await obtainFcmToken(swReg);

  if (fcmToken && userId) {
    await savePushTokenRecord(userId, fcmToken).catch(() => {});
  } else if (userId && db) {
    await setDoc(
      doc(db, 'users', userId),
      { pushNotificationsEnabled: true },
      { merge: true }
    ).catch(() => {});
  }

  return {
    permission: 'granted',
    fcmToken,
    swReady: !!swReg,
    hasVapidKey,
    isInIframe: inIframe,
    isIosNonStandalone: false,
    fcmError,
    message: fcmToken
      ? 'Background phone & browser push notifications are active.'
      : hasVapidKey
      ? 'Active-session device alerts are enabled. Background FCM token could not register in this browser context.'
      : 'Active-session device alerts are enabled! Note: Closed-app background push requires a Firebase Web Push VAPID key (VITE_FIREBASE_VAPID_KEY).',
  };
};

export const syncExistingPushRegistration = async (userId: string): Promise<string | null> => {
  if (!userId || getPushPermissionStatus() !== 'granted') return null;
  const swReg = await registerMessagingServiceWorker();
  const { token } = await obtainFcmToken(swReg);
  if (token) {
    await savePushTokenRecord(userId, token).catch(() => {});
    return token;
  }
  return null;
};

export const disablePushNotifications = async (userId: string, token?: string): Promise<void> => {
  const messaging = await getMessagingInstance();
  if (messaging && token) {
    await deleteToken(messaging).catch(() => {});
  }
  setCachedFcmToken(null);
  await removePushTokenRecord(userId, token);
};

export const subscribeForegroundPushMessages = (
  callback: (payload: { title: string; body: string; linkTab?: string }) => void
): (() => void) => {
  let unsubscribe = () => {};
  let active = true;

  getMessagingInstance().then((messaging) => {
    if (!active || !messaging) return;
    unsubscribe = onMessage(messaging, (payload) => {
      const title = payload?.notification?.title || payload?.data?.title || 'A-ReUse Alert';
      const body = payload?.notification?.body || payload?.data?.body || '';
      const linkTab = payload?.data?.linkTab;
      callback({ title, body, linkTab });
    });
  });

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
  if (typeof window === 'undefined' || !('Notification' in window) || Notification.permission !== 'granted') {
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
    const notif = new Notification(title, {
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
