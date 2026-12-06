import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import type { BatchResponse } from 'firebase-admin/messaging';
import {
  classifyServerFcmError,
  getAdminFirestore,
  getAdminMessaging,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
  updateCachedServerFcmStatus,
} from '../_lib/firebaseAdmin.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  buildPushTokenDocId,
  HttpAuthError,
  isValidDocId,
  isValidFcmToken,
  readJsonBody,
  sendJson,
  type VerifiedDispatchNotification,
  verifyPushDispatchAuthorization,
} from '../_lib/notificationAuth.js';

const MAX_FCM_BATCH_SIZE = 500;
const IN_PROGRESS_LOCK_TTL_MS = 2 * 60 * 1000;

interface TokenTargetRegistry {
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

async function collectTargetTokens(
  adminDb: Firestore,
  targetUserId: string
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

    const suspendedUserIds = new Set<string>(suspendedUsersSnap.docs.map((d) => d.id));
    enabledUsersSnap.docs.forEach((docSnap) => {
      const data = docSnap.data() as Record<string, any>;
      if (
        String(data?.accountStatus || '').toUpperCase() === 'SUSPENDED' ||
        suspendedUserIds.has(docSnap.id)
      ) {
        suspendedUserIds.add(docSnap.id);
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
      if (ownerId && suspendedUserIds.has(ownerId)) {
        return;
      }
      if (typeof data?.token === 'string') {
        recordTokenTarget(registry, data.token, ownerId || undefined, docSnap.id);
      }
    });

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

async function claimDispatchLock(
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
      throw new HttpAuthError(404, 'Referenced notification record was not found.');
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

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  let claimedNotificationId: string | null = null;
  let sentCount = 0;
  const adminDb = getAdminFirestore();

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<{ id?: unknown }>(req);
    const notificationId = typeof body?.id === 'string' ? body.id.trim() : '';

    if (!isValidDocId(notificationId)) {
      sendJson(res, 400, { error: 'A valid notification ID is required for push dispatch.' });
      return;
    }

    if (!adminDb || !hasServiceAccountCredentials()) {
      sendJson(res, 503, {
        success: false,
        serverFcmReady: false,
        serverFcmReason: 'Server-side push delivery credentials are not configured.',
        error: 'Push notification service is not configured on the server.',
      });
      return;
    }

    const messaging = getAdminMessaging();
    if (!messaging) {
      sendJson(res, 503, {
        success: false,
        serverFcmReady: false,
        serverFcmReason: 'Server messaging client is not initialized.',
        error: 'Push messaging service unavailable.',
      });
      return;
    }

    // Verify caller authorization and cross-check notification against real Firestore records
    const verifiedNotif = await verifyPushDispatchAuthorization(adminDb, caller, notificationId);

    // Prevent duplicate broadcasts / concurrent retries for the same notification record
    const lockResult = await claimDispatchLock(adminDb, verifiedNotif.id, caller.uid);
    if (lockResult === 'DUPLICATE') {
      sendJson(res, 200, {
        success: true,
        deduplicated: true,
        sentCount: 0,
        failureCount: 0,
        serverFcmReady: true,
      });
      return;
    }
    claimedNotificationId = verifiedNotif.id;

    const registry = await collectTargetTokens(adminDb, verifiedNotif.userId);
    const notifRef = adminDb.collection('notifications').doc(verifiedNotif.id);

    if (registry.tokens.length === 0) {
      await notifRef
        .update({
          pushDispatchState: 'NO_TOKENS',
          pushDispatchedAt: new Date().toISOString(),
        })
        .catch(() => {});

      sendJson(res, 200, {
        success: true,
        sentCount: 0,
        failureCount: 0,
        serverFcmReady: true,
      });
      return;
    }

    let failureCount = 0;
    const invalidTokens = new Set<string>();

    for (let i = 0; i < registry.tokens.length; i += MAX_FCM_BATCH_SIZE) {
      const batchTokens = registry.tokens.slice(i, i + MAX_FCM_BATCH_SIZE);
      const batchRes: BatchResponse = await messaging.sendEachForMulticast(
        buildMulticastPayload(batchTokens, verifiedNotif)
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

    sendJson(res, 200, {
      success: true,
      sentCount,
      failureCount,
      serverFcmReady: true,
    });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }

    if (claimedNotificationId && adminDb) {
      await adminDb
        .collection('notifications')
        .doc(claimedNotificationId)
        .update({
          pushDispatchState: sentCount > 0 ? 'PARTIAL_DISPATCHED' : 'FAILED',
          ...(sentCount > 0 ? { pushDispatchedAt: new Date().toISOString(), pushSentCount: sentCount } : {}),
        })
        .catch(() => {});
    }

    const classified = classifyServerFcmError(err);
    if (classified.isPermissionError) {
      updateCachedServerFcmStatus(false, classified.safeReason);
      console.warn('[DispatchPush] FCM permission/credential issue:', sanitizeServerErrorReason(err));
      sendJson(res, 503, {
        success: false,
        serverFcmReady: false,
        serverFcmReason: classified.safeReason,
        error: classified.safeReason,
      });
      return;
    }

    console.warn('[DispatchPush] Unexpected error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, {
      success: false,
      error: 'Unable to dispatch push notification.',
    });
  }
}
