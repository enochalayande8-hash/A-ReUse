import { FieldValue, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import type { BatchResponse } from 'firebase-admin/messaging';
import {
  checkServerFcmPermissionAsync,
  classifyServerFcmError,
  getAdminFirestore,
  getAdminMessaging,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
  updateCachedServerFcmStatus,
} from './firebaseAdmin.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  buildPushTokenDocId,
  getQueryParam,
  HttpAuthError,
  isActiveAdminCaller,
  isValidDocId,
  isValidFcmToken,
  readJsonBody,
  sendJson,
  type VerifiedDispatchNotification,
  verifyPushDispatchAuthorization,
} from './notificationAuth.js';
import { dispatchVerifiedNotificationPush } from './notificationPush.js';

export async function handlePushStatus(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['GET'])) {
    return;
  }

  try {
    const forceRefresh = getQueryParam(req, 'refresh') === '1';
    const status = await checkServerFcmPermissionAsync(forceRefresh);

    sendJson(res, 200, {
      serverFcmReady: status.available,
      ...(status.reason ? { serverFcmReason: status.reason } : {}),
    });
  } catch (err) {
    console.warn('[PushStatus] Unexpected error:', sanitizeServerErrorReason(err));
    sendJson(res, 200, {
      serverFcmReady: false,
      serverFcmReason: 'Server-side push status check is temporarily unavailable.',
    });
  }
}

export const PUSH_TOKEN_REFRESH_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

export function evaluatePushTokenRegistrationWrites(params: {
  existingTokenData?: Record<string, any> | null;
  existingUserData?: Record<string, any> | null;
  callerUid: string;
  rawToken: string;
  platform: string;
  nowMs?: number;
  maxTokenRefreshAgeMs?: number;
}): {
  conflictOwner: boolean;
  writeTokenDoc: boolean;
  writeUserDoc: boolean;
} {
  const {
    existingTokenData,
    existingUserData,
    callerUid,
    rawToken,
    platform,
    nowMs = Date.now(),
    maxTokenRefreshAgeMs = PUSH_TOKEN_REFRESH_INTERVAL_MS,
  } = params;

  if (existingTokenData && existingTokenData.userId && existingTokenData.userId !== callerUid) {
    return { conflictOwner: true, writeTokenDoc: false, writeUserDoc: false };
  }

  const tokenUpdatedMs = Date.parse(String(existingTokenData?.updatedAt || '')) || 0;
  const writeTokenDoc =
    !existingTokenData ||
    existingTokenData.userId !== callerUid ||
    existingTokenData.token !== rawToken ||
    existingTokenData.platform !== platform ||
    !tokenUpdatedMs ||
    nowMs - tokenUpdatedMs >= maxTokenRefreshAgeMs;

  const existingTokens = Array.isArray(existingUserData?.fcmTokens) ? existingUserData.fcmTokens : [];
  const hasTokenInUserDoc = existingTokens.includes(rawToken);
  const pushEnabledInUserDoc = existingUserData?.pushNotificationsEnabled === true;
  const writeUserDoc = !existingUserData || !hasTokenInUserDoc || !pushEnabledInUserDoc;

  return {
    conflictOwner: false,
    writeTokenDoc,
    writeUserDoc,
  };
}

export async function handleRegisterToken(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<{ token?: unknown }>(req);
    const rawToken = typeof body?.token === 'string' ? body.token.trim() : '';

    if (!isValidFcmToken(rawToken)) {
      sendJson(res, 400, { error: 'Valid push token is required.' });
      return;
    }

    const adminDb = getAdminFirestore();
    if (!adminDb || !hasServiceAccountCredentials()) {
      sendJson(res, 503, {
        error: 'Push registration database service is not configured on the server.',
      });
      return;
    }

    const tokenDocId = buildPushTokenDocId(caller.uid, rawToken);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const userAgentHeader = req.headers['user-agent'];
    const platform =
      typeof userAgentHeader === 'string' && userAgentHeader.trim()
        ? userAgentHeader.trim().slice(0, 120)
        : 'web';

    const tokenRef = adminDb.collection('pushTokens').doc(tokenDocId);
    const userRef = adminDb.collection('users').doc(caller.uid);
    const [existingTokenSnap, existingUserSnap] = await Promise.all([tokenRef.get(), userRef.get()]);

    const decision = evaluatePushTokenRegistrationWrites({
      existingTokenData: existingTokenSnap.exists ? (existingTokenSnap.data() as Record<string, any>) : null,
      existingUserData: existingUserSnap.exists ? (existingUserSnap.data() as Record<string, any>) : null,
      callerUid: caller.uid,
      rawToken,
      platform,
      nowMs,
    });

    if (decision.conflictOwner) {
      sendJson(res, 403, { error: 'Forbidden. Token record belongs to another user.' });
      return;
    }

    const pendingWrites: Promise<unknown>[] = [];
    if (decision.writeTokenDoc) {
      pendingWrites.push(
        tokenRef.set(
          {
            id: tokenDocId,
            userId: caller.uid,
            token: rawToken,
            platform,
            updatedAt: nowIso,
            serverUpdatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        )
      );
    }
    if (decision.writeUserDoc) {
      pendingWrites.push(
        userRef.set(
          {
            fcmTokens: FieldValue.arrayUnion(rawToken),
            pushNotificationsEnabled: true,
            updatedAt: nowIso,
          },
          { merge: true }
        )
      );
    }

    if (pendingWrites.length > 0) {
      await Promise.all(pendingWrites);
    }

    const fcmStatus = await checkServerFcmPermissionAsync(false);

    sendJson(res, 200, {
      success: true,
      unchanged: pendingWrites.length === 0,
      serverFcmReady: fcmStatus.available,
      ...(fcmStatus.reason ? { serverFcmReason: fcmStatus.reason } : {}),
      message: fcmStatus.available
        ? 'Device push token registered.'
        : 'Device push token saved, but server-side push permission is unavailable.',
    });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[RegisterToken] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Unable to register device push token.' });
  }
}

export async function handleUnregisterToken(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<{ token?: unknown }>(req);
    const hasTokenArg =
      body?.token !== undefined && body?.token !== null && String(body.token).trim() !== '';

    const adminDb = getAdminFirestore();
    if (!adminDb || !hasServiceAccountCredentials()) {
      sendJson(res, 503, {
        error: 'Push unregistration database service is not configured on the server.',
      });
      return;
    }

    const nowIso = new Date().toISOString();
    const userRef = adminDb.collection('users').doc(caller.uid);

    if (hasTokenArg) {
      const rawToken = String(body.token).trim();
      if (!isValidFcmToken(rawToken)) {
        sendJson(res, 400, { error: 'Invalid push token format.' });
        return;
      }

      const tokenDocId = buildPushTokenDocId(caller.uid, rawToken);
      const tokenRef = adminDb.collection('pushTokens').doc(tokenDocId);

      const [docSnap, matchingDocsSnap] = await Promise.all([
        tokenRef.get(),
        adminDb
          .collection('pushTokens')
          .where('userId', '==', caller.uid)
          .where('token', '==', rawToken)
          .get(),
      ]);

      const refsToDelete = new Map<string, DocumentReference>();
      if (docSnap.exists && docSnap.data()?.userId === caller.uid) {
        refsToDelete.set(docSnap.id, tokenRef);
      }
      matchingDocsSnap.docs.forEach((d) => {
        if (d.data()?.userId === caller.uid) {
          refsToDelete.set(d.id, d.ref);
        }
      });

      const deletePromises = Array.from(refsToDelete.values()).map((ref) => ref.delete());
      await Promise.all([
        ...deletePromises,
        userRef.set(
          {
            fcmTokens: FieldValue.arrayRemove(rawToken),
            pushNotificationsEnabled: false,
            updatedAt: nowIso,
          },
          { merge: true }
        ),
      ]);

      sendJson(res, 200, { success: true });
      return;
    }

    const ownTokensSnap = await adminDb
      .collection('pushTokens')
      .where('userId', '==', caller.uid)
      .get();

    const batchSize = 400;
    for (let i = 0; i < ownTokensSnap.docs.length; i += batchSize) {
      const batch = adminDb.batch();
      ownTokensSnap.docs.slice(i, i + batchSize).forEach((d) => {
        if (d.data()?.userId === caller.uid) {
          batch.delete(d.ref);
        }
      });
      await batch.commit();
    }

    await userRef.set(
      {
        fcmTokens: [],
        pushNotificationsEnabled: false,
        updatedAt: nowIso,
      },
      { merge: true }
    );

    sendJson(res, 200, { success: true });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[UnregisterToken] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Unable to unregister device push token.' });
  }
}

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

export async function handleDispatchPush(req: ApiRequest, res: ApiResponse): Promise<void> {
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

    const verifiedNotif = await verifyPushDispatchAuthorization(adminDb, caller, notificationId);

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

interface EmitRequestBody {
  event?: string;
  postId?: string;
  commentId?: string;
  emoji?: string;
  challengeId?: string;
  submissionId?: string;
  badgeId?: string;
  badgeTitle?: string;
  badgeDescription?: string;
  qualifyingRecordId?: string;
  title?: string;
  message?: string;
  targetUserId?: string;
  linkTab?: string;
}

const VALID_EMOJI_SET = new Set(['👍', '❤️', '🌱', '👏', '🔥']);
const EMOJI_SLUG: Record<string, string> = {
  '👍': 'thumbsup',
  '❤️': 'heart',
  '🌱': 'seedling',
  '👏': 'clap',
  '🔥': 'fire',
};

function makeSafeDocId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
}

async function createAndDispatch(
  adminDb: FirebaseFirestore.Firestore,
  callerUid: string,
  payload: {
    userId: string;
    actorUid: string;
    title: string;
    message: string;
    type: string;
    linkTab: string;
    actionLabel?: string;
    eventKey: string;
    metadata?: Record<string, any>;
    excludeActorPush?: boolean;
  }
): Promise<{ id: string; created: boolean; sentCount: number }> {
  if (payload.userId !== 'ALL' && payload.userId === payload.actorUid && !payload.metadata?.allowSelf) {
    return { id: '', created: false, sentCount: 0 };
  }

  const docId = makeSafeDocId(`notif_${payload.userId}_${payload.eventKey}`);
  const ref = adminDb.collection('notifications').doc(docId);

  const existing = await ref.get();
  if (existing.exists) {
    return { id: docId, created: false, sentCount: 0 };
  }

  const nowIso = new Date().toISOString();
  const docData: Record<string, any> = {
    id: docId,
    userId: payload.userId,
    actorUid: payload.actorUid,
    title: payload.title.slice(0, 200),
    message: payload.message.slice(0, 1000),
    type: payload.type,
    read: false,
    ...(payload.userId === 'ALL' ? { readBy: [payload.actorUid] } : {}),
    createdAt: nowIso,
    linkTab: payload.linkTab,
    ...(payload.actionLabel ? { actionLabel: payload.actionLabel } : {}),
    eventKey: payload.eventKey,
    ...(payload.metadata ? { metadata: payload.metadata } : {}),
  };

  await ref.create(docData);

  const pushRes = await dispatchVerifiedNotificationPush(
    adminDb,
    {
      id: docId,
      userId: payload.userId,
      title: docData.title,
      message: docData.message,
      type: payload.type,
      linkTab: payload.linkTab,
      eventKey: payload.eventKey,
      metadata: payload.metadata,
    },
    callerUid,
    payload.excludeActorPush ? { excludeActorUid: payload.actorUid } : undefined
  ).catch(() => ({ sentCount: 0, failureCount: 0, serverFcmReady: false }));

  return { id: docId, created: true, sentCount: pushRes.sentCount };
}

export async function handleEmitNotification(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<EmitRequestBody>(req);
    const event = String(body?.event || '').trim().toUpperCase();

    const adminDb = getAdminFirestore();
    if (!adminDb || !hasServiceAccountCredentials()) {
      sendJson(res, 503, {
        success: false,
        error: 'Notification service credentials are not configured on the server.',
      });
      return;
    }

    const results: Array<{ id: string; created: boolean; sentCount: number }> = [];

    if (event === 'COMMUNITY_REACTION') {
      const postId = String(body?.postId || '').trim();
      const emoji = String(body?.emoji || '').trim();
      if (!isValidDocId(postId) || !VALID_EMOJI_SET.has(emoji)) {
        sendJson(res, 400, { error: 'Valid postId and reaction emoji are required.' });
        return;
      }

      const postSnap = await adminDb.collection('communityPosts').doc(postId).get();
      if (!postSnap.exists) {
        sendJson(res, 404, { error: 'Community post not found.' });
        return;
      }
      const post = postSnap.data() as Record<string, any>;
      const reactors = Array.isArray(post?.reactions?.[emoji]) ? post.reactions[emoji] : [];
      if (!reactors.includes(caller.uid)) {
        sendJson(res, 403, { error: 'Reaction record not found on post for caller.' });
        return;
      }
      if (post.userId && post.userId !== caller.uid) {
        const emojiSlug = EMOJI_SLUG[emoji] || 'react';
        results.push(
          await createAndDispatch(adminDb, caller.uid, {
            userId: post.userId,
            actorUid: caller.uid,
            title: `${caller.fullName} reacted ${emoji} to your post`,
            message: `On "${String(post.title || 'Community update').slice(0, 120)}"`,
            type: 'COMMUNITY_REACTION',
            linkTab: 'connect',
            actionLabel: 'View Discussion',
            eventKey: `react_${postId}_${caller.uid}_${emojiSlug}`,
            metadata: { postId, emoji, actorName: caller.fullName },
          })
        );
      }
    } else if (event === 'COMMUNITY_COMMENT') {
      const postId = String(body?.postId || '').trim();
      const commentId = String(body?.commentId || '').trim();
      if (!isValidDocId(postId) || !isValidDocId(commentId)) {
        sendJson(res, 400, { error: 'Valid postId and commentId are required.' });
        return;
      }

      const postRef = adminDb.collection('communityPosts').doc(postId);
      const commentRef = postRef.collection('comments').doc(commentId);
      const [postSnap, commentSnap] = await Promise.all([postRef.get(), commentRef.get()]);

      if (!postSnap.exists || !commentSnap.exists) {
        sendJson(res, 404, { error: 'Referenced post or comment was not found.' });
        return;
      }

      const post = postSnap.data() as Record<string, any>;
      const comment = commentSnap.data() as Record<string, any>;
      if (comment.authorId !== caller.uid) {
        sendJson(res, 403, { error: 'Caller is not the author of this comment.' });
        return;
      }

      const snippet = String(comment.content || '').trim().slice(0, 140);
      const postOwnerId = typeof post.userId === 'string' ? post.userId : '';

      if (postOwnerId && postOwnerId !== caller.uid) {
        results.push(
          await createAndDispatch(adminDb, caller.uid, {
            userId: postOwnerId,
            actorUid: caller.uid,
            title: `${caller.fullName} commented on your post 💬`,
            message: snippet ? `"${snippet}"` : `New comment on "${post.title || 'Community post'}"`,
            type: 'COMMUNITY_COMMENT',
            linkTab: 'connect',
            actionLabel: 'View Comment',
            eventKey: `comment_${postId}_${commentId}`,
            metadata: { postId, commentId, actorName: caller.fullName },
          })
        );
      }

      const parentCommentId =
        typeof comment.parentCommentId === 'string' ? comment.parentCommentId.trim() : '';
      if (parentCommentId && isValidDocId(parentCommentId)) {
        const parentSnap = await postRef.collection('comments').doc(parentCommentId).get();
        if (parentSnap.exists) {
          const parentAuthorId = String(parentSnap.data()?.authorId || '').trim();
          if (parentAuthorId && parentAuthorId !== caller.uid && parentAuthorId !== postOwnerId) {
            results.push(
              await createAndDispatch(adminDb, caller.uid, {
                userId: parentAuthorId,
                actorUid: caller.uid,
                title: `${caller.fullName} replied to your comment 💬`,
                message: snippet ? `"${snippet}"` : 'New reply in Community Connect',
                type: 'COMMUNITY_REPLY',
                linkTab: 'connect',
                actionLabel: 'View Reply',
                eventKey: `reply_${postId}_${commentId}`,
                metadata: { postId, commentId, parentCommentId, actorName: caller.fullName },
              })
            );
          }
        }
      }
    } else if (event === 'COMMUNITY_POST') {
      const postId = String(body?.postId || '').trim();
      if (!isValidDocId(postId)) {
        sendJson(res, 400, { error: 'Valid postId is required.' });
        return;
      }
      const postSnap = await adminDb.collection('communityPosts').doc(postId).get();
      if (!postSnap.exists) {
        sendJson(res, 404, { error: 'Community post not found.' });
        return;
      }
      const post = postSnap.data() as Record<string, any>;
      if (post.userId !== caller.uid) {
        sendJson(res, 403, { error: 'Forbidden. You can only announce your own post.' });
        return;
      }

      results.push(
        await createAndDispatch(adminDb, caller.uid, {
          userId: 'ALL',
          actorUid: caller.uid,
          title: `${caller.fullName} shared a community update 💬`,
          message: `"${String(post.title || 'Community discussion').slice(0, 180)}"`,
          type: 'COMMUNITY_POST',
          linkTab: 'connect',
          actionLabel: 'View Discussion',
          eventKey: `post_${postId}`,
          metadata: { postId, actorName: caller.fullName },
          excludeActorPush: true,
        })
      );

      results.push(
        await createAndDispatch(adminDb, caller.uid, {
          userId: caller.uid,
          actorUid: caller.uid,
          title: 'Community Post Published! 🌱',
          message: `"${String(post.title || 'Your update').slice(0, 140)}" is now live in Connect.`,
          type: 'COMMUNITY_POST',
          linkTab: 'connect',
          actionLabel: 'Open Connect',
          eventKey: `post_self_${postId}`,
          metadata: { postId, allowSelf: true },
        })
      );
    } else if (event === 'BADGE_UNLOCKED') {
      const badgeId = String(body?.badgeId || '').trim();
      const badgeTitle = String(body?.badgeTitle || '').trim();
      const badgeDescription = String(body?.badgeDescription || '').trim();
      const qualifyingRecordId = String(body?.qualifyingRecordId || '').trim();
      if (!isValidDocId(badgeId) || !badgeTitle) {
        sendJson(res, 400, { error: 'badgeId and badgeTitle are required.' });
        return;
      }
      results.push(
        await createAndDispatch(adminDb, caller.uid, {
          userId: caller.uid,
          actorUid: caller.uid,
          title: `Badge Unlocked: ${badgeTitle} 🏅`,
          message:
            badgeDescription ||
            `Congratulations! You earned the ${badgeTitle} recognition badge.`,
          type: 'BADGE_UNLOCKED',
          linkTab: 'profile',
          actionLabel: 'View Badges',
          eventKey: `badge_${badgeId}`,
          metadata: {
            badgeId,
            badgeTitle,
            qualifyingRecordId: qualifyingRecordId || badgeId,
            allowSelf: true,
          },
        })
      );
    } else if (event === 'CHALLENGE_COMPLETED' || event === 'CHALLENGE_MILESTONE') {
      const challengeId = String(body?.challengeId || '').trim();
      const submissionId = String(body?.submissionId || '').trim();
      if (!isValidDocId(challengeId)) {
        sendJson(res, 400, { error: 'Valid challengeId is required.' });
        return;
      }
      const chSnap = await adminDb.collection('challenges').doc(challengeId).get();
      if (!chSnap.exists) {
        sendJson(res, 404, { error: 'Challenge not found.' });
        return;
      }
      const chTitle = String(chSnap.data()?.title || 'Challenge');
      const targetUid =
        isActiveAdminCaller(caller) && body?.targetUserId && isValidDocId(body.targetUserId)
          ? body.targetUserId
          : caller.uid;

      results.push(
        await createAndDispatch(adminDb, caller.uid, {
          userId: targetUid,
          actorUid: caller.uid,
          title:
            body?.title ||
            (event === 'CHALLENGE_COMPLETED'
              ? `Challenge Completed: ${chTitle} 🏆`
              : `Challenge Milestone Reached: ${chTitle} ✨`),
          message:
            body?.message ||
            `Great work contributing verified eco-actions for "${chTitle}"!`,
          type: event,
          linkTab: body?.linkTab || 'challenge',
          actionLabel: 'View Challenge',
          eventKey: `${event.toLowerCase()}_${challengeId}_${submissionId || 'progress'}`,
          metadata: { challengeId, ...(submissionId ? { submissionId } : {}), allowSelf: true },
        })
      );
    } else if (event === 'ACHIEVEMENT_SHARED') {
      const postId = String(body?.postId || '').trim();
      if (!isValidDocId(postId)) {
        sendJson(res, 400, { error: 'Valid postId is required.' });
        return;
      }
      results.push(
        await createAndDispatch(adminDb, caller.uid, {
          userId: caller.uid,
          actorUid: caller.uid,
          title: 'Achievement Card Shared! ✨',
          message: 'Your verified impact card is live in Community Connect.',
          type: 'ACHIEVEMENT_SHARED',
          linkTab: 'connect',
          actionLabel: 'View in Connect',
          eventKey: `ach_shared_${postId}`,
          metadata: { postId, allowSelf: true },
        })
      );
    } else if (event === 'SYSTEM_ANNOUNCEMENT' || event === 'ADMIN_ALERT') {
      if (!isActiveAdminCaller(caller)) {
        sendJson(res, 403, { error: 'Only active administrators can emit system announcements.' });
        return;
      }
      const title = String(body?.title || '').trim();
      const message = String(body?.message || '').trim();
      const targetUserId = String(body?.targetUserId || 'ALL').trim();
      if (!title || !message) {
        sendJson(res, 400, { error: 'Title and message are required.' });
        return;
      }
      results.push(
        await createAndDispatch(adminDb, caller.uid, {
          userId: targetUserId,
          actorUid: caller.uid,
          title,
          message,
          type: event,
          linkTab: body?.linkTab || 'home',
          eventKey: `${event.toLowerCase()}_${Date.now()}`,
          excludeActorPush: targetUserId === 'ALL',
        })
      );
    } else {
      sendJson(res, 400, { error: `Unsupported notification event: ${event}` });
      return;
    }

    sendJson(res, 200, {
      success: true,
      emittedCount: results.filter((r) => r.created).length,
      sentPushCount: results.reduce((sum, r) => sum + r.sentCount, 0),
      results,
    });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[NotificationsEmit] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { success: false, error: 'Unable to emit verified notification.' });
  }
}
