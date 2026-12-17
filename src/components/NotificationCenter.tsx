import React, { useState, useEffect, useRef, useCallback } from 'react';
import { AppNotification } from '../types';
import { api } from '../services/api';
import {
  fetchUserNotificationsFromFirestore,
  subscribeToUserNotificationsInFirestore,
  markNotificationReadInFirestore,
  markAllNotificationsReadInFirestore,
} from '../services/firebase/firestoreService';
import { mergeAndSortNotifications } from '../utils/notificationUtils';
import { useAuth } from '../services/auth/AuthContext';
import { auth } from '../services/firebase/firebaseConfig';
import {
  enqueueOfflineAction,
  getCachedCategory,
  getUserActionQueue,
  isDeviceOnline,
  setCachedCategory,
  shouldFetchCategory,
  subscribeActionQueue,
} from '../services/localFirst';
import { isOfflineOrNetworkFailure } from '../services/background/BackgroundTasksContext';
import {
  isPushTokenSyncedRecently,
  markPushTokenSynced,
  requestAndRegisterPushNotifications,
  savePushTokenRecord,
  subscribeForegroundPushMessages,
  getPushPermissionStatus,
  getPushDiagnostics,
  refreshPushDiagnosticsAsync,
  subscribePushDiagnosticsChange,
  setServerPushStatus,
  syncExistingPushRegistration,
  showLocalDeviceNotification,
  PushDiagnostics,
} from '../services/firebase/messagingService';
import { UserAvatar } from './UserAvatar';
import {
  Bell,
  X,
  CheckCheck,
  CheckCircle2,
  AlertCircle,
  Award,
  Sparkles,
  MessageSquare,
  Smartphone,
  ChevronRight,
  Volume2,
  Scale,
  RotateCcw,
  RefreshCw,
} from 'lucide-react';

interface NotificationCenterProps {
  isOpen: boolean;
  onClose: () => void;
  onNavigateTab: (tab: string) => void;
  onUnreadCountChange?: (count: number) => void;
}

const SHOWN_OS_NOTIF_KEY = 'agm_shown_os_notif_ids';

const getShownOsNotifIds = (): Set<string> => {
  try {
    if (typeof localStorage === 'undefined') return new Set();
    const raw = localStorage.getItem(SHOWN_OS_NOTIF_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
};

const markOsNotifShown = (id: string) => {
  try {
    if (typeof localStorage === 'undefined') return;
    const set = getShownOsNotifIds();
    set.add(id);
    const bounded = Array.from(set).slice(-100);
    localStorage.setItem(SHOWN_OS_NOTIF_KEY, JSON.stringify(bounded));
  } catch {
    // ignore storage errors
  }
};

export const NotificationCenter: React.FC<NotificationCenterProps> = ({
  isOpen,
  onClose,
  onNavigateTab,
  onUnreadCountChange,
}) => {
  const { user, isAuthenticated, isOptimisticSession } = useAuth();
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [filter, setFilter] = useState<'all' | 'unread'>('all');
  const [isLoading, setIsLoading] = useState(false);
  const [isCheckingPush, setIsCheckingPush] = useState(false);
  const [pushDiagnostics, setPushDiagnostics] = useState<PushDiagnostics>(() => getPushDiagnostics());
  const [phoneTestMessage, setPhoneTestMessage] = useState<string | null>(null);

  const fsListRef = useRef<AppNotification[]>([]);
  const apiListRef = useRef<AppNotification[]>([]);
  const initialSyncDoneRef = useRef<boolean>(false);
  const lastBackgroundSyncAtRef = useRef<number>(0);
  const isOpenRef = useRef<boolean>(isOpen);
  isOpenRef.current = isOpen;
  const activeUidRef = useRef<string>(user?.id || user?.firebaseUid || '');
  activeUidRef.current = isAuthenticated ? user?.id || user?.firebaseUid || '' : '';
  const pendingReadStateRef = useRef<{ markAll: boolean; ids: Set<string> }>({
    markAll: false,
    ids: new Set(),
  });

  const applyPendingReadOverlay = useCallback((items: AppNotification[]): AppNotification[] => {
    const { markAll, ids } = pendingReadStateRef.current;
    if (!markAll && ids.size === 0) return items;
    return items.map((n) => (markAll || ids.has(n.id) ? { ...n, read: true } : n));
  }, []);

  const refreshDiagnostics = useCallback(() => {
    setPushDiagnostics(getPushDiagnostics());
  }, []);

  const syncPushTokenIfNeeded = useCallback(
    async (userId: string, token: string, forceSync = false) => {
      if (!forceSync && isPushTokenSyncedRecently(userId, token)) {
        const statusRes = await api.getPushStatus(false).catch(() => null);
        if (statusRes && typeof statusRes.serverFcmReady === 'boolean') {
          setServerPushStatus(statusRes.serverFcmReady, statusRes.serverFcmReason ?? null);
        }
        return;
      }

      const regRes = await api.registerPushToken(token).catch(() => null);
      if (regRes && regRes.success) {
        markPushTokenSynced(userId, token);
        if (typeof regRes.serverFcmReady === 'boolean') {
          setServerPushStatus(regRes.serverFcmReady, regRes.serverFcmReason ?? null);
        }
        return;
      }

      const savedFallback = await savePushTokenRecord(userId, token)
        .then(() => true)
        .catch(() => false);
      if (savedFallback) {
        markPushTokenSynced(userId, token);
      }
      const statusRes = await api.getPushStatus(forceSync).catch(() => null);
      if (statusRes && typeof statusRes.serverFcmReady === 'boolean') {
        setServerPushStatus(statusRes.serverFcmReady, statusRes.serverFcmReason ?? null);
      }
    },
    []
  );

  const refreshFullPushStatus = useCallback(
    async (forceRetry = false) => {
      setIsCheckingPush(true);
      try {
        const updated = await refreshPushDiagnosticsAsync(user?.id, forceRetry);
        if (updated.fcmToken && user?.id && isAuthenticated) {
          await syncPushTokenIfNeeded(user.id, updated.fcmToken, forceRetry);
        } else if (isAuthenticated) {
          const statusRes = await api.getPushStatus(forceRetry).catch(() => null);
          if (statusRes && typeof statusRes.serverFcmReady === 'boolean') {
            setServerPushStatus(statusRes.serverFcmReady, statusRes.serverFcmReason ?? null);
          }
        }
        setPushDiagnostics(getPushDiagnostics());
      } finally {
        setIsCheckingPush(false);
      }
    },
    [user?.id, isAuthenticated, syncPushTokenIfNeeded]
  );

  const mergeAndEmitNotifications = useCallback(
    (allowOsAlert: boolean) => {
      const combined = applyPendingReadOverlay(
        mergeAndSortNotifications(fsListRef.current, apiListRef.current)
      );

      setNotifications(combined);
      const unreadCount = combined.filter((n) => !n.read).length;
      if (onUnreadCountChange) {
        onUnreadCountChange(unreadCount);
      }

      const persistUid = activeUidRef.current;
      if (persistUid && combined.length > 0) {
        void setCachedCategory('notifications', combined, { uid: persistUid }).catch(() => {});
      }

      if (!initialSyncDoneRef.current) {
        // Seed existing IDs so opening the app doesn't spam historical alerts
        combined.forEach((n) => {
          if (n.id) markOsNotifShown(n.id);
        });
        initialSyncDoneRef.current = true;
        return;
      }

      if (allowOsAlert && getPushPermissionStatus() === 'granted') {
        const shownIds = getShownOsNotifIds();
        const newlyArrivedUnread = combined.filter((n) => !n.read && n.id && !shownIds.has(n.id));
        newlyArrivedUnread.slice(0, 3).forEach((n) => {
          markOsNotifShown(n.id);
          showLocalDeviceNotification(n.title, n.message, n.linkTab || 'home', n.id);
        });
      }
    },
    [onUnreadCountChange]
  );

  const lastFocusPushCheckRef = useRef<number>(0);

  // Refresh push diagnostics reactively on open, window focus, and browser permission changes
  useEffect(() => {
    refreshDiagnostics();
    const unsubDiag = subscribePushDiagnosticsChange(refreshDiagnostics);

    const handleVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      refreshDiagnostics();
      const now = Date.now();
      if (now - lastFocusPushCheckRef.current >= 300_000) {
        lastFocusPushCheckRef.current = now;
        refreshFullPushStatus(false).catch(() => {});
      }
    };

    if (isOpen) {
      const now = Date.now();
      if (now - lastFocusPushCheckRef.current >= 15_000) {
        lastFocusPushCheckRef.current = now;
        refreshFullPushStatus(false).catch(() => {});
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleVisibilityOrFocus);
      document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    }

    return () => {
      unsubDiag();
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleVisibilityOrFocus);
        document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      }
    };
  }, [isOpen, refreshDiagnostics, refreshFullPushStatus]);

  // Fetch notifications from Express API (Firestore live updates come via onSnapshot)
  const lastApiNotifLoadAtRef = useRef<number>(0);
  const loadApiNotifications = useCallback(async (force = false) => {
    const requestUid = isAuthenticated ? user?.id || user?.firebaseUid || '' : '';
    if (!requestUid) {
      fsListRef.current = [];
      apiListRef.current = [];
      setNotifications([]);
      onUnreadCountChange?.(0);
      return;
    }

    if (!force && (!isDeviceOnline() || (lastApiNotifLoadAtRef.current > 0 && Date.now() - lastApiNotifLoadAtRef.current < 120_000))) {
      return;
    }

    try {
      const apiRes = await api.getNotifications().catch(() => ({ notifications: [] }));
      if (activeUidRef.current !== requestUid) return;
      lastApiNotifLoadAtRef.current = Date.now();
      apiListRef.current = apiRes?.notifications || [];
      mergeAndEmitNotifications(true);
    } catch (err) {
      console.warn('[NotificationCenter] Error loading API notifications:', err);
    }
  }, [isAuthenticated, user?.id, user?.firebaseUid, mergeAndEmitNotifications, onUnreadCountChange]);

  // Incremental / delta notification sync
  const loadNotifications = useCallback(async (forceSync = false) => {
    const requestUid = isAuthenticated ? user?.id || user?.firebaseUid || '' : '';
    if (!requestUid) {
      fsListRef.current = [];
      apiListRef.current = [];
      setNotifications([]);
      onUnreadCountChange?.(0);
      return;
    }

    if (!forceSync && !(await shouldFetchCategory('notifications', { uid: requestUid }))) {
      const cached = await getCachedCategory<AppNotification[]>('notifications', {
        uid: requestUid,
        allowExpired: true,
      }).catch(() => null);
      if (cached?.data && activeUidRef.current === requestUid) {
        const overlaid = applyPendingReadOverlay(cached.data);
        fsListRef.current = overlaid;
        setNotifications(overlaid);
        onUnreadCountChange?.(overlaid.filter((n) => !n.read).length);
      }
      return;
    }

    setIsLoading(true);
    try {
      const [fsNotifs, apiRes] = await Promise.all([
        fetchUserNotificationsFromFirestore(user?.id, user?.firebaseUid, forceSync).catch(() => []),
        api.getNotifications().catch(() => ({ notifications: [] })),
      ]);

      if (activeUidRef.current !== requestUid) return;
      lastApiNotifLoadAtRef.current = Date.now();
      fsListRef.current = fsNotifs;
      apiListRef.current = apiRes?.notifications || [];
      mergeAndEmitNotifications(true);
    } catch (err) {
      console.warn('[NotificationCenter] Error loading notifications:', err);
    } finally {
      setIsLoading(false);
    }
  }, [
    isAuthenticated,
    user?.id,
    user?.firebaseUid,
    mergeAndEmitNotifications,
    onUnreadCountChange,
    applyPendingReadOverlay,
  ]);

  useEffect(() => {
    initialSyncDoneRef.current = false;
    fsListRef.current = [];
    apiListRef.current = [];
    lastBackgroundSyncAtRef.current = 0;
    lastApiNotifLoadAtRef.current = 0;
    setPhoneTestMessage(null);

    pendingReadStateRef.current = { markAll: false, ids: new Set() };
    const requestUid = isAuthenticated ? user?.id || user?.firebaseUid || '' : '';
    if (!requestUid) {
      setNotifications([]);
      onUnreadCountChange?.(0);
      return;
    }

    const syncPendingReadStateFromQueue = async () => {
      const qItems = await getUserActionQueue(requestUid).catch(() => []);
      const ids = new Set<string>();
      let markAll = false;
      for (const item of qItems) {
        if (item.kind !== 'mark_notification_read' || item.status === 'SUBMITTED') continue;
        if (item.payload?.markAll) markAll = true;
        if (item.payload?.notificationId) ids.add(String(item.payload.notificationId));
      }
      pendingReadStateRef.current = { markAll, ids };
    };

    let cancelled = false;
    const unsubQueue = subscribeActionQueue(() => {
      void syncPendingReadStateFromQueue();
    });

    void (async () => {
      await syncPendingReadStateFromQueue();
      const cachedNotifs = await getCachedCategory<AppNotification[]>('notifications', {
        uid: requestUid,
        allowExpired: true,
      }).catch(() => null);

      if (cancelled || activeUidRef.current !== requestUid) return;

      if (cachedNotifs?.data && cachedNotifs.data.length > 0) {
        const overlaid = applyPendingReadOverlay(cachedNotifs.data);
        fsListRef.current = overlaid;
        setNotifications(overlaid);
        onUnreadCountChange?.(overlaid.filter((n) => !n.read).length);
        overlaid.forEach((n) => {
          if (n.id) markOsNotifShown(n.id);
        });
        initialSyncDoneRef.current = true;
      } else {
        setNotifications([]);
        onUnreadCountChange?.(0);
      }

      if (await shouldFetchCategory('notifications', { uid: requestUid })) {
        lastBackgroundSyncAtRef.current = Date.now();
        void loadNotifications(false);
      }
    })();

    if (user?.id && isDeviceOnline()) {
      syncExistingPushRegistration(user.id, { skipClientWrite: true })
        .then(async (token) => {
          if (token) {
            await syncPushTokenIfNeeded(user.id, token, false);
          } else {
            const statusRes = await api.getPushStatus().catch(() => null);
            if (statusRes && typeof statusRes.serverFcmReady === 'boolean') {
              setServerPushStatus(statusRes.serverFcmReady, statusRes.serverFcmReason ?? null);
            }
          }
          refreshDiagnostics();
        })
        .catch(() => {});
    }

    // Subscribe to foreground FCM push messages to surface alert and delta-sync notifications
    const unsubscribePush = subscribeForegroundPushMessages((payload) => {
      const now = Date.now();
      if (now - lastBackgroundSyncAtRef.current >= 10_000) {
        lastBackgroundSyncAtRef.current = now;
        void loadNotifications(true);
      }
      if (getPushPermissionStatus() === 'granted') {
        showLocalDeviceNotification(payload.title, payload.body, payload.linkTab || 'home');
      }
    });

    const handleLocalNotificationMutation = (event?: Event) => {
      const kind = (event as CustomEvent<{ kind?: 'created' | 'read' }> | undefined)?.detail?.kind;
      if (kind === 'read') {
        void (async () => {
          await syncPendingReadStateFromQueue();
          const cached = await getCachedCategory<AppNotification[]>('notifications', {
            uid: requestUid,
            allowExpired: true,
          }).catch(() => null);
          if (cancelled || activeUidRef.current !== requestUid || !cached?.data) return;
          const overlaid = applyPendingReadOverlay(cached.data);
          const readById = new Map(overlaid.map((item) => [item.id, item.read]));
          fsListRef.current = overlaid;
          if (apiListRef.current.length > 0) {
            apiListRef.current = apiListRef.current.map((item) =>
              readById.get(item.id) ? { ...item, read: true } : item
            );
          }
          const combined = applyPendingReadOverlay(
            mergeAndSortNotifications(fsListRef.current, apiListRef.current)
          );
          setNotifications(combined);
          onUnreadCountChange?.(combined.filter((n) => !n.read).length);
        })();
        return;
      }

      const now = Date.now();
      if (now - lastBackgroundSyncAtRef.current < 10_000) {
        return;
      }
      lastBackgroundSyncAtRef.current = now;
      void loadNotifications(true);
    };

    const handleForegroundFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (isOpenRef.current || !isDeviceOnline()) return;
      const now = Date.now();
      if (now - lastBackgroundSyncAtRef.current < 300_000) return;
      lastBackgroundSyncAtRef.current = now;
      void (async () => {
        if (await shouldFetchCategory('notifications', { uid: requestUid })) {
          await loadNotifications(false);
        }
      })();
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('areuse:notifications-changed', handleLocalNotificationMutation);
      window.addEventListener('focus', handleForegroundFocus);
      document.addEventListener('visibilitychange', handleForegroundFocus);
    }

    return () => {
      cancelled = true;
      unsubQueue();
      unsubscribePush();
      if (typeof window !== 'undefined') {
        window.removeEventListener('areuse:notifications-changed', handleLocalNotificationMutation);
        window.removeEventListener('focus', handleForegroundFocus);
        document.removeEventListener('visibilitychange', handleForegroundFocus);
      }
    };
  }, [user?.id, user?.firebaseUid, isAuthenticated, loadNotifications, onUnreadCountChange, refreshDiagnostics, applyPendingReadOverlay]);

  // Attach live Firestore notification listeners ONLY while the notification drawer is open
  // and Firebase Auth is active (non-optimistic)
  useEffect(() => {
    const requestUid = isAuthenticated ? user?.id || user?.firebaseUid || '' : '';
    if (!requestUid || !isOpen) {
      return;
    }

    void loadApiNotifications(false);
    if (isOptimisticSession || !auth?.currentUser?.uid) {
      return;
    }

    let cancelled = false;
    let unsubscribeFirestore: (() => void) | null = null;
    const attachTimer = setTimeout(() => {
      if (cancelled || !auth?.currentUser?.uid) return;
      const userIds = [user?.id, user?.firebaseUid].filter((v): v is string => Boolean(v && v.trim()));
      unsubscribeFirestore = subscribeToUserNotificationsInFirestore(userIds, (fsNotifs) => {
        if (cancelled || activeUidRef.current !== requestUid) return;
        fsListRef.current = fsNotifs;
        mergeAndEmitNotifications(true);
      });
    }, 150);

    return () => {
      cancelled = true;
      clearTimeout(attachTimer);
      if (unsubscribeFirestore) {
        unsubscribeFirestore();
      }
    };
  }, [user?.id, user?.firebaseUid, isAuthenticated, isOptimisticSession, isOpen, loadApiNotifications, mergeAndEmitNotifications]);

  // Request browser / phone notifications permission and register FCM push token
  const handleRequestPhonePermission = async () => {
    setPhoneTestMessage(null);
    setIsCheckingPush(true);
    try {
      const res = await requestAndRegisterPushNotifications(user?.id || '', { skipClientWrite: true });
      if (res.fcmToken && user?.id && isAuthenticated) {
        await syncPushTokenIfNeeded(user.id, res.fcmToken, false);
      } else if (isAuthenticated) {
        const statusRes = await api.getPushStatus(true).catch(() => null);
        if (statusRes && typeof statusRes.serverFcmReady === 'boolean') {
          setServerPushStatus(statusRes.serverFcmReady, statusRes.serverFcmReason ?? null);
        }
      }

      const latest = getPushDiagnostics();
      setPushDiagnostics(latest);

      if (res.permission === 'granted' && res.fcmToken && latest.state === 'PUSH_ACTIVE') {
        setPhoneTestMessage('Push notifications are activated on this device.');
        await showLocalDeviceNotification(
          'A-ReUse Push Alerts Active',
          'You will receive notifications for challenges, peer reviews, points, and community activity.',
          'home'
        );
      } else {
        setPhoneTestMessage(latest.detailMessage);
      }
    } catch (err) {
      console.warn('[NotificationCenter] Notification request error:', err);
      refreshDiagnostics();
    } finally {
      setIsCheckingPush(false);
    }
  };

  const handleRetryPushSetup = async () => {
    setPhoneTestMessage(null);
    await refreshFullPushStatus(true);
    const latest = getPushDiagnostics();
    setPhoneTestMessage(latest.detailMessage);
  };

  const handleTestNotification = async () => {
    const ok = await showLocalDeviceNotification(
      'Movement Action Update',
      'This is a sample notification from A-ReUse. Browser alerts are working.',
      'challenge'
    );
    setPhoneTestMessage(
      ok
        ? 'Sample browser alert dispatched! Check your device notification tray.'
        : 'Unable to display alert — check browser notification settings.'
    );
    setTimeout(() => setPhoneTestMessage(null), 5000);
  };

  // Mark single notification read
  const handleMarkAsRead = async (id: string, linkTab?: string) => {
    const targetNotif = notifications.find((n) => n.id === id);
    const updatedList = notifications.map((n) => (n.id === id ? { ...n, read: true } : n));
    pendingReadStateRef.current.ids.add(id);
    fsListRef.current = fsListRef.current.map((n) => (n.id === id ? { ...n, read: true } : n));
    apiListRef.current = apiListRef.current.map((n) => (n.id === id ? { ...n, read: true } : n));
    setNotifications(updatedList);
    if (activeUidRef.current) {
      void setCachedCategory('notifications', updatedList, { uid: activeUidRef.current }).catch(() => {});
    }

    const readerId = user?.id || user?.firebaseUid;
    if (readerId) {
      if (!isDeviceOnline()) {
        void enqueueOfflineAction({
          operationId: `notif_read_${readerId}_${id}`,
          uid: readerId,
          kind: 'mark_notification_read',
          title: 'Mark Notification Read',
          status: 'WAITING_FOR_CONNECTION',
          payload: {
            notificationId: id,
            userId: readerId,
            isBroadcast: targetNotif?.userId === 'ALL',
          },
        }).catch(() => {});
      } else {
        try {
          await markNotificationReadInFirestore(id, readerId, targetNotif?.userId === 'ALL', true);
          api.markNotificationRead(id).catch(() => {});
        } catch (err) {
          if (isOfflineOrNetworkFailure(err)) {
            void enqueueOfflineAction({
              operationId: `notif_read_${readerId}_${id}`,
              uid: readerId,
              kind: 'mark_notification_read',
              title: 'Mark Notification Read',
              status: 'WAITING_FOR_CONNECTION',
              payload: {
                notificationId: id,
                userId: readerId,
                isBroadcast: targetNotif?.userId === 'ALL',
              },
            }).catch(() => {});
          }
        }
      }
    }

    const newUnread = updatedList.filter((n) => !n.read).length;
    if (onUnreadCountChange) onUnreadCountChange(newUnread);

    if (linkTab) {
      onNavigateTab(linkTab);
      onClose();
    }
  };

  // Mark all as read
  const handleMarkAllAsRead = async () => {
    const updatedList = notifications.map((n) => ({ ...n, read: true }));
    pendingReadStateRef.current.markAll = true;
    fsListRef.current = fsListRef.current.map((n) => ({ ...n, read: true }));
    apiListRef.current = apiListRef.current.map((n) => ({ ...n, read: true }));
    setNotifications(updatedList);
    if (onUnreadCountChange) onUnreadCountChange(0);
    if (activeUidRef.current) {
      void setCachedCategory('notifications', updatedList, { uid: activeUidRef.current }).catch(() => {});
    }

    if (user?.id) {
      if (!isDeviceOnline()) {
        void enqueueOfflineAction({
          operationId: `notif_read_all_${user.id}`,
          uid: user.id,
          kind: 'mark_notification_read',
          title: 'Mark All Notifications Read',
          status: 'WAITING_FOR_CONNECTION',
          payload: {
            markAll: true,
            userId: user.id,
            firebaseUid: user.firebaseUid,
          },
        }).catch(() => {});
      } else {
        try {
          await markAllNotificationsReadInFirestore(user.id, user.firebaseUid, true);
          await api.markAllNotificationsRead().catch(() => {});
        } catch (err) {
          if (isOfflineOrNetworkFailure(err)) {
            void enqueueOfflineAction({
              operationId: `notif_read_all_${user.id}`,
              uid: user.id,
              kind: 'mark_notification_read',
              title: 'Mark All Notifications Read',
              status: 'WAITING_FOR_CONNECTION',
              payload: {
                markAll: true,
                userId: user.id,
                firebaseUid: user.firebaseUid,
              },
            }).catch(() => {});
          }
        }
      }
    }
  };

  const filteredNotifications = notifications.filter((n) => {
    if (filter === 'unread') return !n.read;
    return true;
  });

  const unreadCount = notifications.filter((n) => !n.read).length;

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 overflow-hidden bg-black/60 backdrop-blur-xs flex justify-end animate-fadeIn">
      <div
        className="w-full max-w-md bg-[#fffdf8] h-full shadow-2xl flex flex-col border-l border-[#eadfce] animate-slideInRight"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-[#eadfce] bg-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-2xl bg-[#40281d] text-[#e2a72e] flex items-center justify-center shadow-xs">
              <Bell className="w-4 h-4" />
            </div>
            <div>
              <h2 className="font-serif-heading text-lg font-bold text-[#40281d] flex items-center gap-2">
                <span>Notifications & Activity</span>
                {unreadCount > 0 && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-[#e2a72e] text-[#40281d]">
                    {unreadCount} new
                  </span>
                )}
              </h2>
              <p className="text-[11px] text-[#78675e]">Movement updates, verification, and badges</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-xl text-[#78675e] hover:text-[#40281d] hover:bg-[#40281d]/5 transition-colors cursor-pointer"
            aria-label="Close notifications"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Mobile / Phone Notification Permissions Banner */}
        <div className="px-4 py-3 bg-[#fbf7ed] border-b border-[#eadfce]">
          <div className="flex items-start gap-2.5">
            <Smartphone className="w-4 h-4 text-[#46705b] mt-0.5 shrink-0" />
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-[#40281d]">Phone Alerts & Updates</span>
                {pushDiagnostics.state === 'PUSH_ACTIVE' ? (
                  <span className="text-[10px] font-bold text-[#46705b] bg-[#eaf2ec] px-2 py-0.5 rounded-full border border-[#d2e4d7] flex items-center gap-1">
                    <CheckCircle2 className="w-3 h-3" />
                    <span>{pushDiagnostics.stateLabel}</span>
                  </span>
                ) : pushDiagnostics.state === 'PERMISSION_DEFAULT' ? (
                  <button
                    onClick={handleRequestPhonePermission}
                    disabled={isCheckingPush}
                    className="text-[11px] font-extrabold text-[#40281d] bg-[#e2a72e] hover:bg-[#d49924] disabled:opacity-60 px-2.5 py-1 rounded-lg transition-all cursor-pointer shadow-2xs"
                  >
                    {isCheckingPush ? 'Checking...' : 'Turn On Alerts'}
                  </button>
                ) : pushDiagnostics.state === 'SERVER_UNAVAILABLE' ? (
                  <span className="text-[10px] font-bold text-[#8b6508] bg-[#f4df9e]/60 px-2 py-0.5 rounded-full border border-[#e2a72e]/40 flex items-center gap-1">
                    <AlertCircle className="w-3 h-3" />
                    <span>{pushDiagnostics.stateLabel}</span>
                  </span>
                ) : pushDiagnostics.state === 'UNSUPPORTED' ? (
                  <span className="text-[10px] font-bold text-[#78675e] bg-white px-2 py-0.5 rounded-full border border-[#eadfce] flex items-center gap-1">
                    <AlertCircle className="w-3 h-3" />
                    <span>{pushDiagnostics.stateLabel}</span>
                  </span>
                ) : (
                  <span className="text-[10px] font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded-full border border-rose-200 flex items-center gap-1">
                    <AlertCircle className="w-3 h-3" />
                    <span>{pushDiagnostics.stateLabel}</span>
                  </span>
                )}
              </div>

              <p className="text-[11px] text-[#78675e] mt-1 leading-snug">
                {pushDiagnostics.detailMessage}
              </p>

              {pushDiagnostics.state !== 'PUSH_ACTIVE' && (
                <p className="text-[10px] text-[#46705b] font-medium mt-1">
                  In-app notifications below continue working normally.
                </p>
              )}

              <div className="mt-2 flex flex-wrap items-center gap-2">
                {pushDiagnostics.state === 'PUSH_ACTIVE' && (
                  <button
                    onClick={handleTestNotification}
                    className="text-[10px] font-bold text-[#5c463b] hover:text-[#40281d] bg-white px-2 py-1 rounded-md border border-[#eadfce] flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    <Volume2 className="w-3 h-3 text-[#e2a72e]" />
                    <span>Send Test Phone Alert</span>
                  </button>
                )}

                {pushDiagnostics.state === 'UNSUPPORTED' &&
                  (pushDiagnostics.unsupportedReason === 'android_webview' ||
                    pushDiagnostics.unsupportedReason === 'embedded_iframe') && (() => {
                    const fallbackProdUrl = 'https://a-re-use-v2.vercel.app/';
                    const isWebOrigin =
                      typeof window !== 'undefined' &&
                      window.location.protocol === 'https:' &&
                      !/appassets\.androidplatform\.net/i.test(window.location.host);
                    const directUrl = isWebOrigin ? window.location.href : fallbackProdUrl;
                    const chromeHref =
                      pushDiagnostics.unsupportedReason === 'android_webview'
                        ? `intent://${directUrl.replace(/^https?:\/\//i, '')}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(directUrl)};end`
                        : directUrl;
                    return (
                      <a
                        href={chromeHref}
                        target={pushDiagnostics.unsupportedReason === 'embedded_iframe' ? '_blank' : undefined}
                        rel={pushDiagnostics.unsupportedReason === 'embedded_iframe' ? 'noopener noreferrer' : undefined}
                        className="text-[10px] font-extrabold text-[#40281d] bg-[#e2a72e] hover:bg-[#d49924] px-2.5 py-1 rounded-md flex items-center gap-1 transition-colors shadow-2xs"
                      >
                        <span>
                          {pushDiagnostics.unsupportedReason === 'android_webview'
                            ? 'Open in Chrome'
                            : 'Open in Browser Tab'}
                        </span>
                        <ChevronRight className="w-3 h-3" />
                      </a>
                    );
                  })()}

                {pushDiagnostics.state !== 'PERMISSION_DEFAULT' &&
                  pushDiagnostics.unsupportedReason !== 'android_webview' && (
                  <button
                    onClick={handleRetryPushSetup}
                    disabled={isCheckingPush}
                    className="text-[10px] font-bold text-[#5c463b] hover:text-[#40281d] disabled:opacity-60 bg-white px-2 py-1 rounded-md border border-[#eadfce] flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    <RefreshCw className={`w-3 h-3 text-[#46705b] ${isCheckingPush ? 'animate-spin' : ''}`} />
                    <span>
                      {pushDiagnostics.state === 'SW_FAILED' || pushDiagnostics.state === 'FCM_FAILED'
                        ? 'Retry Push Setup'
                        : 'Recheck Status'}
                    </span>
                  </button>
                )}
              </div>

              {phoneTestMessage && (
                <p
                  className={`text-[10px] font-semibold mt-1.5 animate-fadeIn ${
                    pushDiagnostics.state === 'PUSH_ACTIVE' ? 'text-[#46705b]' : 'text-[#8b6508]'
                  }`}
                >
                  {phoneTestMessage}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Filter & Actions Bar */}
        <div className="px-4 py-2.5 border-b border-[#eadfce] bg-white flex items-center justify-between">
          <div className="flex items-center gap-1 bg-[#fbf7ed] p-0.5 rounded-xl border border-[#eadfce]">
            <button
              onClick={() => setFilter('all')}
              className={`px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                filter === 'all'
                  ? 'bg-[#40281d] text-[#fffdf8] shadow-2xs'
                  : 'text-[#78675e] hover:text-[#40281d]'
              }`}
            >
              All ({notifications.length})
            </button>
            <button
              onClick={() => setFilter('unread')}
              className={`px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                filter === 'unread'
                  ? 'bg-[#40281d] text-[#fffdf8] shadow-2xs'
                  : 'text-[#78675e] hover:text-[#40281d]'
              }`}
            >
              Unread ({unreadCount})
            </button>
          </div>

          {unreadCount > 0 && (
            <button
              onClick={handleMarkAllAsRead}
              className="text-[11px] font-bold text-[#46705b] hover:text-[#365646] flex items-center gap-1 cursor-pointer transition-colors"
            >
              <CheckCheck className="w-3.5 h-3.5" />
              <span>Mark all read</span>
            </button>
          )}
        </div>

        {/* Notification List */}
        <div className="flex-1 overflow-y-auto divide-y divide-[#eadfce]/60 p-2 space-y-1">
          {isLoading && notifications.length === 0 ? (
            <div className="p-8 text-center text-xs text-[#78675e]">Loading notifications...</div>
          ) : filteredNotifications.length === 0 ? (
            <div className="p-10 text-center space-y-2">
              <div className="w-12 h-12 rounded-full bg-[#fbf7ed] border border-[#eadfce] text-[#78675e] flex items-center justify-center mx-auto">
                <Bell className="w-6 h-6 stroke-[1.5]" />
              </div>
              <h3 className="text-sm font-bold text-[#40281d]">
                {filter === 'unread' ? 'No unread notifications' : 'No notifications yet'}
              </h3>
              <p className="text-xs text-[#78675e] max-w-xs mx-auto">
                {filter === 'unread'
                  ? 'You are all caught up! Switch to All to see past movement alerts.'
                  : 'New activities, verified submissions, and community discussions will be reported here.'}
              </p>
            </div>
          ) : (
            filteredNotifications.map((n) => {
              const isUnread = !n.read;
              let Icon = Bell;
              let iconColor = 'text-[#e2a72e] bg-[#e2a72e]/10';

              if (
                n.type === 'ACTION_APPROVED' ||
                n.type === 'POINTS_AWARDED' ||
                n.type === 'POINTS_RESTORED' ||
                n.type === 'BADGE_UNLOCKED' ||
                n.type === 'CHALLENGE_COMPLETED' ||
                n.type === 'ACHIEVEMENT_SHARED'
              ) {
                Icon = Award;
                iconColor = 'text-[#46705b] bg-[#eaf2ec]';
              } else if (n.type === 'ACTION_REJECTED' || n.type === 'POINTS_DEDUCTED') {
                Icon = n.type === 'POINTS_DEDUCTED' ? RotateCcw : AlertCircle;
                iconColor = 'text-rose-600 bg-rose-50';
              } else if (
                n.type === 'COMMUNITY_POST' ||
                n.type === 'COMMUNITY_COMMENT' ||
                n.type === 'COMMUNITY_REPLY' ||
                n.type === 'COMMUNITY_REACTION'
              ) {
                Icon = MessageSquare;
                iconColor = 'text-sky-700 bg-sky-50';
              } else if (
                n.type === 'PEER_REVIEW_ASSIGNED' ||
                n.type === 'PEER_REVIEW_OBLIGATION' ||
                n.type === 'PEER_REVIEW_REMINDER' ||
                n.type === ('REVIEW_OBLIGATION' as any) ||
                n.type === 'ADMIN_OVERRIDE'
              ) {
                Icon = Scale;
                iconColor = 'text-[#8b6508] bg-[#f4df9e]/50';
              } else if (n.type === 'CHALLENGE_RENEWED') {
                Icon = RefreshCw;
                iconColor = 'text-[#46705b] bg-[#dce8d8]';
              } else if (
                n.type === 'NEW_CHALLENGE' ||
                n.type === 'CHALLENGE_EXPIRING_SOON' ||
                n.type === 'CHALLENGE_EXPIRED' ||
                n.type === 'CHALLENGE_MILESTONE'
              ) {
                Icon = Sparkles;
                iconColor = 'text-[#e2a72e] bg-[#fbf7ed] border border-[#e2a72e]/30';
              }

              // Relative time formatting
              const formattedTime = (() => {
                try {
                  const ms = Date.now() - new Date(n.createdAt).getTime();
                  const mins = Math.floor(ms / 60000);
                  if (mins < 1) return 'Just now';
                  if (mins < 60) return `${mins}m ago`;
                  const hrs = Math.floor(mins / 60);
                  if (hrs < 24) return `${hrs}h ago`;
                  const days = Math.floor(hrs / 24);
                  return `${days}d ago`;
                } catch {
                  return 'Recently';
                }
              })();

              const metaReviewers: Array<{
                id?: string;
                name?: string;
                profileImageUrl?: string;
                decision?: string;
              }> = Array.isArray(n.metadata?.reviewers) && n.metadata.reviewers.length > 0
                ? n.metadata.reviewers
                : n.metadata?.reviewerName
                ? [
                    {
                      id: n.metadata.reviewerId,
                      name: n.metadata.reviewerName,
                      profileImageUrl: n.metadata.reviewerProfileImageUrl,
                    },
                  ]
                : [];

              return (
                <div
                  key={n.id}
                  onClick={() => handleMarkAsRead(n.id, n.linkTab)}
                  className={`p-3.5 rounded-2xl transition-all cursor-pointer border ${
                    isUnread
                      ? 'bg-white border-[#e2a72e]/40 shadow-xs'
                      : 'bg-[#fffdf8]/60 border-transparent hover:bg-white hover:border-[#eadfce]'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    {metaReviewers.length > 0 ? (
                      <div className="relative shrink-0 flex items-center">
                        <div className="flex -space-x-2">
                          {metaReviewers.slice(0, 3).map((rev, idx) => (
                            <UserAvatar
                              key={rev.id || `${n.id}_rev_${idx}`}
                              src={rev.profileImageUrl}
                              alt={rev.name || 'Reviewer'}
                              fallbackText={rev.name || 'R'}
                              imgClassName="w-8 h-8 rounded-full object-cover ring-2 ring-white border border-[#e2a72e]/50"
                              fallbackClassName="w-8 h-8 rounded-full bg-[#40281d] text-[#e2a72e] text-[11px] font-bold flex items-center justify-center ring-2 ring-white"
                            />
                          ))}
                        </div>
                        <span
                          className={`-ml-2 mt-5 w-4 h-4 rounded-full flex items-center justify-center ring-2 ring-white ${iconColor}`}
                        >
                          <Icon className="w-2.5 h-2.5" />
                        </span>
                      </div>
                    ) : (
                      <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${iconColor}`}>
                        <Icon className="w-4 h-4" />
                      </div>
                    )}

                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-1">
                        <h4 className={`text-xs ${isUnread ? 'font-bold text-[#40281d]' : 'font-semibold text-[#5c463b]'}`}>
                          {n.title}
                        </h4>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="text-[10px] text-[#78675e]">{formattedTime}</span>
                          {isUnread && <span className="w-2 h-2 rounded-full bg-[#e2a72e]" />}
                        </div>
                      </div>

                      <p className="text-[11px] text-[#5c463b] mt-1 leading-relaxed">
                        {n.message}
                      </p>

                      {metaReviewers.length > 0 && (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          <span className="text-[10px] font-semibold text-[#78675e]">
                            Reviewed by{' '}
                            <strong className="text-[#40281d]">
                              {metaReviewers.map((r) => r.name || 'Member').join(', ')}
                            </strong>
                          </span>
                        </div>
                      )}

                      {n.linkTab && (
                        <div className="mt-2 flex items-center gap-1 text-[11px] font-bold text-[#46705b] hover:text-[#365646]">
                          <span>{n.actionLabel || `Go to ${n.linkTab}`}</span>
                          <ChevronRight className="w-3 h-3" />
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="p-3 bg-white border-t border-[#eadfce] text-center">
          <p className="text-[10px] text-[#78675e]">
            Awareness Global Movement • Verified Environmental Actions
          </p>
        </div>
      </div>
    </div>
  );
};
