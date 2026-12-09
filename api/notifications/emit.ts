import {
  getAdminFirestore,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
} from '../_lib/firebaseAdmin.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  HttpAuthError,
  isActiveAdminCaller,
  isValidDocId,
  readJsonBody,
  sendJson,
} from '../_lib/notificationAuth.js';
import { dispatchVerifiedNotificationPush } from '../_lib/notificationPush.js';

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
  // Never deliver cross-actor notifications back to the actor themselves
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

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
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
