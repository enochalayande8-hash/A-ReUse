import {
  getAdminFirestore,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
} from '../_lib/firebaseAdmin.js';
import {
  allowMethods,
  authenticateRequest,
  HttpAuthError,
  sendJson,
  type ApiRequest,
  type ApiResponse,
} from '../_lib/notificationAuth.js';
import { dispatchVerifiedNotificationPush } from '../_lib/notificationPush.js';
import { evaluateMissingBadges } from '../_lib/badgeEvaluator.js';

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) return;

  try {
    const caller = await authenticateRequest(req);
    const db = getAdminFirestore();
    if (!db || !hasServiceAccountCredentials()) {
      sendJson(res, 503, { error: 'Badge synchronization service is temporarily unavailable.' });
      return;
    }

    const userRef = db.collection('users').doc(caller.uid);
    const [userSnap, peerReviewsSnap, postsSnap, approvedSubsSnap] = await Promise.all([
      userRef.get(),
      db.collection('peerReviews').where('reviewerId', '==', caller.uid).limit(150).get(),
      db.collection('communityPosts').where('userId', '==', caller.uid).limit(20).get(),
      db
        .collection('submissions')
        .where('userId', '==', caller.uid)
        .where('status', '==', 'APPROVED')
        .limit(100)
        .get(),
    ]);

    if (!userSnap.exists) {
      sendJson(res, 404, { error: 'Member profile not found.' });
      return;
    }

    const userData: Record<string, any> = { id: caller.uid, ...(userSnap.data() as Record<string, any>) };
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

    const currentStreak = Number(userData.streakCount || 0);
    const currentBadgesCount = Array.isArray(userData.earnedBadges) ? userData.earnedBadges.length : 0;
    const needsUserUpdate =
      newlyUnlocked.length > 0 ||
      mergedBadges.length !== currentBadgesCount ||
      streakCount !== currentStreak ||
      Boolean(lastVerifiedActionDate && lastVerifiedActionDate !== userData.lastVerifiedActionDate);

    if (needsUserUpdate) {
      const updatePayload: Record<string, any> = {
        earnedBadges: mergedBadges,
        streakCount,
        ...(lastVerifiedActionDate ? { lastVerifiedActionDate } : {}),
      };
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

    sendJson(res, 200, {
      success: true,
      earnedBadges: mergedBadges,
      newlyUnlocked,
      peerReviewCount,
      communityPostsCount,
      streakCount,
    });
  } catch (err: any) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[BadgeSync] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Unable to synchronize member badges.' });
  }
}
