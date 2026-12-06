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

let messagingInstance: Messaging | null = null;
let swRegistrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;

export const getPushPermissionStatus = (): PushPermissionStatus => {
  if (typeof window === 'undefined' || !('Notification' in window) || !('serviceWorker' in navigator)) {
    return 'unsupported';
  }
  return Notification.permission as PushPermissionStatus;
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
  message: string;
}

export const requestAndRegisterPushNotifications = async (
  userId: string
): Promise<EnablePushResult> => {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return {
      permission: 'unsupported',
      fcmToken: null,
      swReady: false,
      message: 'Browser push notifications are not supported on this device.',
    };
  }

  let permission: PushPermissionStatus = Notification.permission as PushPermissionStatus;
  if (permission === 'default') {
    permission = (await Notification.requestPermission()) as PushPermissionStatus;
  }

  if (permission !== 'granted') {
    return {
      permission,
      fcmToken: null,
      swReady: false,
      message:
        permission === 'denied'
          ? 'Notifications are blocked in your browser/device settings. Enable notifications for this site to receive phone alerts.'
          : 'Notification permission was dismissed.',
    };
  }

  const swReg = await registerMessagingServiceWorker();
  const messaging = await getMessagingInstance();
  let fcmToken: string | null = null;

  if (messaging && swReg) {
    try {
      const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY;
      const tokenOptions: { serviceWorkerRegistration: ServiceWorkerRegistration; vapidKey?: string } = {
        serviceWorkerRegistration: swReg,
      };
      if (vapidKey && typeof vapidKey === 'string' && vapidKey.trim().length > 10) {
        tokenOptions.vapidKey = vapidKey.trim();
      }
      fcmToken = await getToken(messaging, tokenOptions);
    } catch (err) {
      console.warn('[Push] FCM token generation fallback to local SW notifications:', err);
    }
  }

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
    message: fcmToken
      ? 'Phone & browser push notifications are active.'
      : 'Device alerts are enabled for active sessions.',
  };
};

export const disablePushNotifications = async (userId: string, token?: string): Promise<void> => {
  const messaging = await getMessagingInstance();
  if (messaging && token) {
    await deleteToken(messaging).catch(() => {});
  }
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
    new Notification(title, {
      body,
      icon: '/InShot_20260917_104142121.png',
      tag,
    });
    return true;
  } catch {
    return false;
  }
};
