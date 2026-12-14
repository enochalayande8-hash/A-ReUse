import {
  getAdminFirestore,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
} from '../_lib/firebaseAdmin.js';
import {
  allowMethods,
  authenticateRequest,
  HttpAuthError,
  readJsonBody,
  sendJson,
  type ApiRequest,
  type ApiResponse,
} from '../_lib/notificationAuth.js';
import { dispatchVerifiedNotificationPush } from '../_lib/notificationPush.js';
import { evaluateMissingBadges } from '../_lib/badgeEvaluator.js';

const BADGE_SYNC_COOLDOWN_MS = 15 * 60 * 1000;
const BADGE_SYNC_MEMORY_TTL_MS = 10 * 60 * 1000;
const badgeSyncMemoByUid = new Map<string, { atMs: number; payload: Record<string, any> }>();

export function computeBadgeSyncUserPatch(params: {
  userData: Record<string, any>;
  mergedBadges: any[];
  newlyUnlockedCount: number;
  peerReviewCount: number;
  communityPostsCount: number;
  streakCount: number;
  lastVerifiedActionDate?: string;
  nowIso: string;
}): {
  needsUserUpdate: boolean;
  updatePayload: Record<string, any> | null;
  nextStatsSig: string;
} {
  const {
    userData,
    mergedBadges,
    newlyUnlockedCount,
    peerReviewCount,
    communityPostsCount,
    streakCount,
    lastVerifiedActionDate,
    nowIso,
  } = params;

  const currentBadgesList = Array.isArray(userData.earnedBadges) ? userData.earnedBadges : [];
  const currentBadgesCount = currentBadgesList.length;
  const currentStreak = Number(userData.streakCount || 0);
  const nextStatsSig = `${Number(userData.verifiedActionsCount || 0)}|${Number(
    userData.verifiedBagsAvoided || 0
  )}|${Number(userData.verifiedPoints || 0)}|${mergedBadges.length}`;

  const badgesChanged = newlyUnlockedCount > 0 || mergedBadges.length !== currentBadgesCount;
  const dateChanged = Boolean(lastVerifiedActionDate && lastVerifiedActionDate !== userData.lastVerifiedActionDate);
  const needsUserUpdate =
    badgesChanged ||
    streakCount !== currentStreak ||
    dateChanged ||
    userData.lastBadgeSyncSig !== nextStatsSig ||
    Number(userData.cachedPeerReviewCount) !== peerReviewCount ||
    Number(userData.cachedCommunityPostsCount) !== communityPostsCount;

  if (!needsUserUpdate) {
    return {
      needsUserUpdate: false,
      updatePayload: null,
      nextStatsSig,
    };
  }

  const updatePayload: Record<string, any> = {
    ...(badgesChanged ? { earnedBadges: mergedBadges } : {}),
    streakCount,
    lastBadgeSyncAt: nowIso,
    lastBadgeSyncSig: nextStatsSig,
    cachedPeerReviewCount: peerReviewCount,
    cachedCommunityPostsCount: communityPostsCount,
    ...(dateChanged && lastVerifiedActionDate ? { lastVerifiedActionDate } : {}),
  };

  return {
    needsUserUpdate: true,
    updatePayload,
    nextStatsSig,
  };
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) return;

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<{ force?: boolean }>(req).catch(() => ({ force: false }));
    const forceSync = Boolean(body?.force);

    if (!forceSync) {
      const mem = badgeSyncMemoByUid.get(caller.uid);
      if (mem && Date.now() - mem.atMs < BADGE_SYNC_MEMORY_TTL_MS) {
        sendJson(res, 200, {
          ...mem.payload,
          cached: true,
        });
        return;
      }
    }

    const db = getAdminFirestore();
    if (!db || !hasServiceAccountCredentials()) {
      sendJson(res, 503, { error: 'Badge synchronization service is temporarily unavailable.' });
      return;
    }

    const userRef = db.collection('users').doc(caller.uid);
    const userSnap = await userRef.get();
    if (!userSnap.exists) {
      sendJson(res, 404, { error: 'Member profile not found.' });
      return;
    }

    const userData: Record<string, any> = { id: caller.uid, ...(userSnap.data() as Record<string, any>) };
    const currentBadgesList = Array.isArray(userData.earnedBadges) ? userData.earnedBadges : [];
    const currentStatsSig = `${Number(userData.verifiedActionsCount || 0)}|${Number(
      userData.verifiedBagsAvoided || 0
    )}|${Number(userData.verifiedPoints || 0)}|${currentBadgesList.length}`;
    const lastSyncMs = Date.parse(String(userData.lastBadgeSyncAt || '')) || 0;
    const withinCooldown =
      !forceSync &&
      lastSyncMs > 0 &&
      Date.now() - lastSyncMs < BADGE_SYNC_COOLDOWN_MS &&
      userData.lastBadgeSyncSig === currentStatsSig &&
      typeof userData.cachedPeerReviewCount === 'number' &&
      typeof userData.cachedCommunityPostsCount === 'number';

    if (withinCooldown) {
      const cachedResponse = {
        success: true,
        earnedBadges: currentBadgesList,
        newlyUnlocked: [],
        peerReviewCount: Number(userData.cachedPeerReviewCount || 0),
        communityPostsCount: Number(userData.cachedCommunityPostsCount || 0),
        streakCount: Number(userData.streakCount || userData.verifiedActionsCount || 0),
        cached: true,
      };
      badgeSyncMemoByUid.set(caller.uid, { atMs: Date.now(), payload: cachedResponse });
      sendJson(res, 200, cachedResponse);
      return;
    }

    const [peerReviewsSnap, postsSnap, approvedSubsSnap] = await Promise.all([
      db.collection('peerReviews').where('reviewerId', '==', caller.uid).limit(150).get(),
      db.collection('communityPosts').where('userId', '==', caller.uid).limit(20).get(),
      db
        .collection('submissions')
        .where('userId', '==', caller.uid)
        .where('status', '==', 'APPROVED')
        .limit(100)
        .get(),
    ]);

    const peerReviewCount = peerReviewsSnap.size;
    const communityPostsCount = postsSnap.size;
    const approvedDates = approvedSubsSnap.docs
      .map((d) => String(d.data()?.reviewedAt || d.data()?.submittedAt || '').slice(0, 10))
      .filter(Boolean)
      .sort();
    const lastVerifiedActionDate =
      approvedDates.length > 0 ? approvedDates[approvedDates.length - 1] : userData.lastVerifiedActionDate;
    const streakCount = Math.max(
      Number(userData.streakCount || 0),
      approvedSubsSnap.size,
      Number(userData.verifiedActionsCount || 0)
    );

    const nowIso = new Date().toISOString();
    const { mergedBadges, newlyUnlocked } = evaluateMissingBadges(
      {
        user: userData,
        peerReviewCount,
        communityPostsCount,
        streakCount,
      },
      nowIso
    );

    const { needsUserUpdate, updatePayload } = computeBadgeSyncUserPatch({
      userData,
      mergedBadges,
      newlyUnlockedCount: newlyUnlocked.length,
      peerReviewCount,
      communityPostsCount,
      streakCount,
      lastVerifiedActionDate,
      nowIso,
    });

    if (needsUserUpdate && updatePayload) {
      await userRef.update(updatePayload);
    }

    for (const badge of newlyUnlocked) {
      const notifId = `notif_${caller.uid}_badge_${badge.badgeId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
      const notifRef = db.collection('notifications').doc(notifId);
      const existingNotif = await notifRef.get();
      if (!existingNotif.exists) {
        const title = `Badge Unlocked: ${badge.title} 🏅`;
        const message = badge.description;
        const eventKey = `badge_${badge.badgeId}`;
        await notifRef.create({
          id: notifId,
          userId: caller.uid,
          actorUid: caller.uid,
          title,
          message,
          type: 'BADGE_UNLOCKED',
          read: false,
          createdAt: nowIso,
          linkTab: 'profile',
          actionLabel: 'View Badges',
          eventKey,
          metadata: {
            badgeId: badge.badgeId,
            qualifyingRecordId: badge.qualifyingRecordId || badge.badgeId,
            allowSelf: true,
          },
        });
        await dispatchVerifiedNotificationPush(
          db,
          {
            id: notifId,
            userId: caller.uid,
            title,
            message,
            type: 'BADGE_UNLOCKED',
            linkTab: 'profile',
            eventKey,
            metadata: { badgeId: badge.badgeId },
          },
          caller.uid
        ).catch(() => {});
      }
    }

    const responsePayload = {
      success: true,
      earnedBadges: mergedBadges,
      newlyUnlocked,
      peerReviewCount,
      communityPostsCount,
      streakCount,
    };
    badgeSyncMemoByUid.set(caller.uid, { atMs: Date.now(), payload: responsePayload });
    sendJson(res, 200, responsePayload);
  } catch (err: any) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[BadgeSync] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Unable to synchronize member badges.' });
  }
}
