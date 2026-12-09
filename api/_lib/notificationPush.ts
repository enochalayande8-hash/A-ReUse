import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import type { BatchResponse } from 'firebase-admin/messaging';
import {
  getAdminMessaging,
  hasServiceAccountCredentials,
  updateCachedServerFcmStatus,
} from './firebaseAdmin.js';
import {
  buildPushTokenDocId,
  isValidDocId,
  isValidFcmToken,
  type VerifiedDispatchNotification,
} from './notificationAuth.js';

const MAX_FCM_BATCH_SIZE = 500;
const IN_PROGRESS_LOCK_TTL_MS = 2 * 60 * 1000;

export interface TokenTargetRegistry {
  tokens: string[];
  tokenToUsers: Map<string, Set<string>>;
  tokenToDocIds: Map<string, Set<string>>;
}

function recordTokenTarget(
  registry: TokenTargetRegistry,
  token: string,
  userId?: string,
  docId?: string
): void {
  if (!isValidFcmToken(token)) return;
  const cleanToken = token.trim();

  if (!registry.tokenToUsers.has(cleanToken)) {
    registry.tokenToUsers.set(cleanToken, new Set());
    registry.tokenToDocIds.set(cleanToken, new Set());
    registry.tokens.push(cleanToken);
  }

  if (userId && isValidDocId(userId)) {
    registry.tokenToUsers.get(cleanToken)!.add(userId);
    registry.tokenToDocIds.get(cleanToken)!.add(buildPushTokenDocId(userId, cleanToken));
  }
  if (docId && isValidDocId(docId)) {
    registry.tokenToDocIds.get(cleanToken)!.add(docId);
  }
}

export async function collectTargetTokens(
  adminDb: Firestore,
  targetUserId: string,
  excludeUserId?: string
): Promise<TokenTargetRegistry> {
  const registry: TokenTargetRegistry = {
    tokens: [],
    tokenToUsers: new Map(),
    tokenToDocIds: new Map(),
  };

  if (targetUserId === 'ALL') {
    const [pushTokensSnap, enabledUsersSnap, suspendedUsersSnap] = await Promise.all([
      adminDb.collection('pushTokens').get(),
      adminDb.collection('users').where('pushNotificationsEnabled', '==', true).get(),
      adminDb.collection('users').where('accountStatus', '==', 'SUSPENDED').select().get(),
    ]);

    const excludedIds = new Set<string>(suspendedUsersSnap.docs.map((d) => d.id));
    if (excludeUserId && isValidDocId(excludeUserId)) {
      excludedIds.add(excludeUserId);
    }

    enabledUsersSnap.docs.forEach((docSnap) => {
      const data = docSnap.data() as Record<string, any>;
      if (
        String(data?.accountStatus || '').toUpperCase() === 'SUSPENDED' ||
        excludedIds.has(docSnap.id)
      ) {
        excludedIds.add(docSnap.id);
        return;
      }
      if (Array.isArray(data?.fcmTokens)) {
        data.fcmTokens.forEach((t: unknown) => {
          if (typeof t === 'string') {
            recordTokenTarget(registry, t, docSnap.id);
          }
        });
      }
    });

    pushTokensSnap.docs.forEach((docSnap) => {
      const data = docSnap.data() as Record<string, any>;
      const ownerId = typeof data?.userId === 'string' ? data.userId.trim() : '';
      if (ownerId && excludedIds.has(ownerId)) {
        return;
      }
      if (typeof data?.token === 'string') {
        recordTokenTarget(registry, data.token, ownerId || undefined, docSnap.id);
      }
    });

    return registry;
  }

  if (excludeUserId && targetUserId === excludeUserId) {
    return registry;
  }

  const [pushTokensSnap, userSnap] = await Promise.all([
    adminDb.collection('pushTokens').where('userId', '==', targetUserId).get(),
    adminDb.collection('users').doc(targetUserId).get(),
  ]);

  if (userSnap.exists) {
    const u = userSnap.data() as Record<string, any>;
    if (String(u?.accountStatus || '').toUpperCase() === 'SUSPENDED') {
      return registry;
    }
    if (Array.isArray(u?.fcmTokens)) {
      u.fcmTokens.forEach((t: unknown) => {
        if (typeof t === 'string') {
          recordTokenTarget(registry, t, targetUserId);
        }
      });
    }
  }

  pushTokensSnap.docs.forEach((docSnap) => {
    const data = docSnap.data() as Record<string, any>;
    if (data?.userId === targetUserId && typeof data?.token === 'string') {
      recordTokenTarget(registry, data.token, targetUserId, docSnap.id);
    }
  });

  return registry;
}

export async function claimDispatchLock(
  adminDb: Firestore,
  notificationId: string,
  callerUid: string
): Promise<'CLAIMED' | 'DUPLICATE'> {
  const notifRef = adminDb.collection('notifications').doc(notificationId);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(notifRef);
    if (!snap.exists) {
      throw new Error('Referenced notification record was not found.');
    }

    const data = snap.data() as Record<string, any>;
    if (data?.pushDispatchedAt) {
      return 'DUPLICATE';
    }

    if (data?.pushDispatchState === 'IN_PROGRESS' && typeof data?.pushDispatchClaimedAt === 'string') {
      const claimedMs = Date.parse(data.pushDispatchClaimedAt);
      if (!Number.isNaN(claimedMs) && nowMs - claimedMs < IN_PROGRESS_LOCK_TTL_MS) {
        return 'DUPLICATE';
      }
    }

    tx.update(notifRef, {
      pushDispatchState: 'IN_PROGRESS',
      pushDispatchClaimedAt: nowIso,
      pushDispatchClaimedBy: callerUid,
    });

    return 'CLAIMED';
  });
}

async function cleanupInvalidTokens(
  adminDb: Firestore,
  invalidTokens: Set<string>,
  registry: TokenTargetRegistry
): Promise<void> {
  if (invalidTokens.size === 0) return;

  const docIdsToDelete = new Set<string>();
  const tokensByUser = new Map<string, string[]>();

  invalidTokens.forEach((badToken) => {
    const owners = registry.tokenToUsers.get(badToken);
    if (owners) {
      owners.forEach((uid) => {
        const list = tokensByUser.get(uid) || [];
        list.push(badToken);
        tokensByUser.set(uid, list);
      });
    }

    const docIds = registry.tokenToDocIds.get(badToken);
    if (docIds) {
      docIds.forEach((id) => docIdsToDelete.add(id));
    }
  });

  const deleteTasks: Array<Promise<unknown>> = [];
  docIdsToDelete.forEach((docId) => {
    if (!isValidDocId(docId)) return;
    const ref = adminDb.collection('pushTokens').doc(docId);
    deleteTasks.push(
      ref
        .get()
        .then((snap) => {
          if (snap.exists && invalidTokens.has(String(snap.data()?.token || '').trim())) {
            return ref.delete();
          }
          return undefined;
        })
        .catch(() => {})
    );
  });

  tokensByUser.forEach((badUserTokens, uid) => {
    if (!isValidDocId(uid) || badUserTokens.length === 0) return;
    deleteTasks.push(
      adminDb
        .collection('users')
        .doc(uid)
        .update({
          fcmTokens: FieldValue.arrayRemove(...badUserTokens),
          updatedAt: new Date().toISOString(),
        })
        .catch(() => {})
    );
  });

  await Promise.all(deleteTasks);
}

function buildMulticastPayload(tokens: string[], notif: VerifiedDispatchNotification) {
  const linkTab = notif.linkTab || 'home';
  const tag = notif.eventKey || notif.id;
  return {
    tokens,
    notification: {
      title: notif.title,
      body: notif.message,
    },
    data: {
      title: notif.title,
      body: notif.message,
      linkTab,
      notificationId: notif.id,
      eventKey: tag,
      type: notif.type,
    },
    webpush: {
      notification: {
        title: notif.title,
        body: notif.message,
        icon: '/InShot_20260917_104142121.png',
        badge: '/InShot_20260917_104142121.png',
        tag,
      },
      fcmOptions: {
        link: `/?tab=${encodeURIComponent(linkTab)}`,
      },
    },
  };
}

export async function dispatchVerifiedNotificationPush(
  adminDb: Firestore,
  notif: VerifiedDispatchNotification,
  callerUid: string,
  options?: { excludeActorUid?: string }
): Promise<{ sentCount: number; failureCount: number; deduplicated?: boolean; serverFcmReady: boolean }> {
  if (!hasServiceAccountCredentials()) {
    return { sentCount: 0, failureCount: 0, serverFcmReady: false };
  }
  const messaging = getAdminMessaging();
  if (!messaging) {
    return { sentCount: 0, failureCount: 0, serverFcmReady: false };
  }

  const lockResult = await claimDispatchLock(adminDb, notif.id, callerUid);
  if (lockResult === 'DUPLICATE') {
    return { sentCount: 0, failureCount: 0, deduplicated: true, serverFcmReady: true };
  }

  const registry = await collectTargetTokens(adminDb, notif.userId, options?.excludeActorUid);
  const notifRef = adminDb.collection('notifications').doc(notif.id);

  if (registry.tokens.length === 0) {
    await notifRef
      .update({
        pushDispatchState: 'NO_TOKENS',
        pushDispatchedAt: new Date().toISOString(),
      })
      .catch(() => {});
    return { sentCount: 0, failureCount: 0, serverFcmReady: true };
  }

  let sentCount = 0;
  let failureCount = 0;
  const invalidTokens = new Set<string>();

  for (let i = 0; i < registry.tokens.length; i += MAX_FCM_BATCH_SIZE) {
    const batchTokens = registry.tokens.slice(i, i + MAX_FCM_BATCH_SIZE);
    const batchRes: BatchResponse = await messaging.sendEachForMulticast(
      buildMulticastPayload(batchTokens, notif)
    );

    sentCount += batchRes.successCount;
    failureCount += batchRes.failureCount;

    if (batchRes.failureCount > 0) {
      batchRes.responses.forEach((resp, idx) => {
        if (
          !resp.success &&
          (resp.error?.code === 'messaging/registration-token-not-registered' ||
            resp.error?.code === 'messaging/invalid-registration-token')
        ) {
          invalidTokens.add(batchTokens[idx]);
        }
      });
    }
  }

  if (invalidTokens.size > 0) {
    await cleanupInvalidTokens(adminDb, invalidTokens, registry);
  }

  updateCachedServerFcmStatus(true, null);

  await notifRef
    .update({
      pushDispatchState: 'DISPATCHED',
      pushDispatchedAt: new Date().toISOString(),
      pushSentCount: sentCount,
      pushFailureCount: failureCount,
    })
    .catch(() => {});

  return { sentCount, failureCount, serverFcmReady: true };
}
