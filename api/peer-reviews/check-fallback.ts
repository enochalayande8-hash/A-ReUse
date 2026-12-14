import { FieldValue } from 'firebase-admin/firestore';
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
  readJsonBody,
  sendJson,
} from '../_lib/notificationAuth.js';
import { dispatchVerifiedNotificationPush } from '../_lib/notificationPush.js';

export const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
export const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
export const MIN_VALID_PEER_REVIEWS = 2;
export const STANDARD_PEER_REVIEWS = 5;
const ADMIN_GLOBAL_SWEEP_COOLDOWN_MS = 15 * 60 * 1000;
const CALLER_CHECK_COOLDOWN_MS = 5 * 60 * 1000;
const SETTINGS_CACHE_TTL_MS = 15 * 60 * 1000;
const CHALLENGES_CACHE_TTL_MS = 10 * 60 * 1000;

let lastAdminGlobalSweepAt = 0;
const lastCallerCheckAt = new Map<string, number>();
let cachedSettings: { data: Record<string, any>; expiresAt: number } | null = null;
let cachedChallenges: { map: Map<string, Record<string, any>>; expiresAt: number } | null = null;
let ownSubsIndexUnsupported = false;
let pendingSubsIndexUnsupported = false;

export function calcProportional(approvals: number, count: number, originalPoints: number): number {
  if (count < MIN_VALID_PEER_REVIEWS || originalPoints <= 0) return 0;
  return Math.round((Math.min(approvals, count) / count) * originalPoints * 100) / 100;
}

export function parseServerTimestampMs(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, any>;
    if (typeof obj.toMillis === 'function') {
      const ms = obj.toMillis();
      return typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
    }
    if (typeof obj.seconds === 'number') {
      const nano = typeof obj.nanoseconds === 'number' ? obj.nanoseconds : 0;
      return obj.seconds * 1000 + Math.floor(nano / 1_000_000);
    }
    if (typeof obj._seconds === 'number') {
      const nano = typeof obj._nanoseconds === 'number' ? obj._nanoseconds : 0;
      return obj._seconds * 1000 + Math.floor(nano / 1_000_000);
    }
  }
  return null;
}

export function getSubmissionAnchorMs(sub: Record<string, any>, fallbackNowMs: number): number {
  if (Number(sub.editCount || 0) > 0) {
    const editedMs = parseServerTimestampMs(sub.editedAt);
    if (editedMs !== null) return editedMs;
  }
  const candidates = [
    parseServerTimestampMs(sub.submittedAtServer),
    parseServerTimestampMs(sub._createTimeMs),
    parseServerTimestampMs(sub.editedAt),
    parseServerTimestampMs(sub.lastSubmittedAt),
    parseServerTimestampMs(sub.submittedAt),
  ];
  for (const ms of candidates) {
    if (ms !== null) return ms;
  }
  return fallbackNowMs;
}

export interface ReviewerAvailabilityDecision {
  action: 'WAIT_NOT_NEEDED' | 'COMPLETE_AVAILABLE_FIRST' | 'START_WAIT' | 'KEEP_WAITING' | 'RELEASE_QUALIFIED';
  availableDuringWindowCount: number;
  availableAfterWindowCount: number;
  waitDeadlineMs: number | null;
}

/**
 * Pure server decision engine for Reviewer 5-review / 6-hour availability rule:
 * - Wait only starts once all currently available eligible submissions are completed (availableAnchors.length === 0) and remainingNeeded > 0.
 * - Any eligible work arriving BEFORE waitDeadlineMs delays release until reviewed.
 * - Any eligible work arriving AFTER waitDeadlineMs does NOT block release of an already-qualified reviewer.
 */
export function evaluateReviewerWaitWindow(params: {
  remainingNeeded: number;
  existingWaitStartMs: number | null;
  existingWaitDeadlineMs?: number | null;
  alreadyReleased: boolean;
  availableAnchorsMs: number[];
  nowMs: number;
}): ReviewerAvailabilityDecision {
  const {
    remainingNeeded,
    existingWaitStartMs,
    existingWaitDeadlineMs,
    alreadyReleased,
    availableAnchorsMs,
    nowMs,
  } = params;

  if (remainingNeeded <= 0 || alreadyReleased) {
    return {
      action: 'WAIT_NOT_NEEDED',
      availableDuringWindowCount: availableAnchorsMs.length,
      availableAfterWindowCount: 0,
      waitDeadlineMs: existingWaitDeadlineMs ?? (existingWaitStartMs !== null ? existingWaitStartMs + SIX_HOURS_MS : null),
    };
  }

  if (existingWaitStartMs === null) {
    if (availableAnchorsMs.length > 0) {
      return {
        action: 'COMPLETE_AVAILABLE_FIRST',
        availableDuringWindowCount: availableAnchorsMs.length,
        availableAfterWindowCount: 0,
        waitDeadlineMs: null,
      };
    }
    return {
      action: 'START_WAIT',
      availableDuringWindowCount: 0,
      availableAfterWindowCount: 0,
      waitDeadlineMs: nowMs + SIX_HOURS_MS,
    };
  }

  const waitDeadlineMs =
    typeof existingWaitDeadlineMs === 'number' && Number.isFinite(existingWaitDeadlineMs)
      ? existingWaitDeadlineMs
      : existingWaitStartMs + SIX_HOURS_MS;

  const availableDuringWindowCount = availableAnchorsMs.filter((ms) => ms <= waitDeadlineMs).length;
  const availableAfterWindowCount = availableAnchorsMs.filter((ms) => ms > waitDeadlineMs).length;

  if (nowMs >= waitDeadlineMs && availableDuringWindowCount === 0) {
    return {
      action: 'RELEASE_QUALIFIED',
      availableDuringWindowCount,
      availableAfterWindowCount,
      waitDeadlineMs,
    };
  }

  return {
    action: 'KEEP_WAITING',
    availableDuringWindowCount,
    availableAfterWindowCount,
    waitDeadlineMs,
  };
}

function isMissingIndexError(err: unknown): boolean {
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return code === 'failed-precondition' || code === '9' || msg.includes('requires an index');
}

function mapDocWithServerMeta(d: FirebaseFirestore.QueryDocumentSnapshot | FirebaseFirestore.DocumentSnapshot): Record<string, any> {
  const createTimeMs =
    d.createTime && typeof d.createTime.toMillis === 'function' ? d.createTime.toMillis() : undefined;
  return {
    id: d.id,
    ...(d.data() || {}),
    ...(createTimeMs ? { _createTimeMs: createTimeMs } : {}),
  } as Record<string, any>;
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<{ submissionId?: string }>(req);
    const adminDb = getAdminFirestore();

    if (!adminDb || !hasServiceAccountCredentials()) {
      sendJson(res, 503, { error: 'Database service credentials are not configured on the server.' });
      return;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const allowAllTargets = isActiveAdminCaller(caller);
    const targetSubIdFilter =
      typeof body?.submissionId === 'string' && body.submissionId.trim()
        ? body.submissionId.trim()
        : null;

    if (!targetSubIdFilter) {
      const prevCallerAt = lastCallerCheckAt.get(caller.uid) || 0;
      const withinCallerCooldown = nowMs - prevCallerAt < CALLER_CHECK_COOLDOWN_MS;
      const withinGlobalCooldown =
        !allowAllTargets || nowMs - lastAdminGlobalSweepAt < ADMIN_GLOBAL_SWEEP_COOLDOWN_MS;
      if (withinCallerCooldown && withinGlobalCooldown) {
        sendJson(res, 200, {
          success: true,
          serverNowMs: nowMs,
          releasedSubmissionIds: [],
          fallbackFinalizedIds: [],
          waitStartedSubmissionIds: [],
          throttled: true,
        });
        return;
      }
      lastCallerCheckAt.set(caller.uid, nowMs);
    }

    const runGlobalSweepThisCall =
      Boolean(targetSubIdFilter) ||
      (allowAllTargets && nowMs - lastAdminGlobalSweepAt >= ADMIN_GLOBAL_SWEEP_COOLDOWN_MS);

    let precheckedCallerSubs: Array<Record<string, any>> | null = null;
    if (!runGlobalSweepThisCall) {
      let ownSnap;
      if (!ownSubsIndexUnsupported) {
        try {
          ownSnap = await adminDb
            .collection('submissions')
            .where('userId', '==', caller.uid)
            .where('peerReviewEnabled', '==', true)
            .limit(40)
            .get();
        } catch (err) {
          if (!isMissingIndexError(err)) throw err;
          ownSubsIndexUnsupported = true;
          ownSnap = await adminDb
            .collection('submissions')
            .where('userId', '==', caller.uid)
            .limit(50)
            .get();
        }
      } else {
        ownSnap = await adminDb
          .collection('submissions')
          .where('userId', '==', caller.uid)
          .limit(50)
          .get();
      }

      precheckedCallerSubs = ownSnap.docs.map((d) => mapDocWithServerMeta(d));
      const hasHeldOrWaitingChallengeSub = precheckedCallerSubs.some(
        (s) =>
          (s.submissionCategory === 'CHALLENGE' || Boolean(s.challengeId)) &&
          s.peerReviewEnabled === true &&
          s.peerReviewStatus !== 'OVERRIDDEN' &&
          !s.peerReviewAvailabilityReleasedAt &&
          (s.pointsEntitlementStatus === 'PENDING_OBLIGATION' || s.status === 'PENDING')
      );
      const hasFallbackEligible = precheckedCallerSubs.some((s) => {
        if (targetSubIdFilter && s.id !== targetSubIdFilter) return false;
        if (s.submissionCategory !== 'CHALLENGE' && !s.challengeId) return false;
        if (s.peerReviewStatus === 'OVERRIDDEN' || s.peerReviewFallbackApplied === true) return false;
        if (s.status !== 'PENDING') return false;
        const completed = Number(s.peerReviewCompletedCount || 0);
        if (completed < MIN_VALID_PEER_REVIEWS || completed >= STANDARD_PEER_REVIEWS) return false;
        return nowMs - getSubmissionAnchorMs(s, nowMs) >= SIX_HOURS_MS;
      });

      if (!hasHeldOrWaitingChallengeSub && !hasFallbackEligible) {
        sendJson(res, 200, {
          success: true,
          serverNowMs: nowMs,
          releasedSubmissionIds: [],
          fallbackFinalizedIds: [],
          waitStartedSubmissionIds: [],
        });
        return;
      }
    }

    if (runGlobalSweepThisCall && !targetSubIdFilter) {
      lastAdminGlobalSweepAt = nowMs;
    }

    let strictPendingQueryUsed = false;
    const fetchPendingPeerSubs = async () => {
      if (!pendingSubsIndexUnsupported) {
        try {
          const snap = await adminDb
            .collection('submissions')
            .where('peerReviewEnabled', '==', true)
            .where('status', '==', 'PENDING')
            .limit(100)
            .get();
          strictPendingQueryUsed = true;
          return snap;
        } catch (err) {
          if (!isMissingIndexError(err)) throw err;
          pendingSubsIndexUnsupported = true;
        }
      }
      return adminDb
        .collection('submissions')
        .where('peerReviewEnabled', '==', true)
        .limit(100)
        .get();
    };

    const getSettingsCached = async (): Promise<Record<string, any>> => {
      if (cachedSettings && cachedSettings.expiresAt > nowMs) {
        return cachedSettings.data;
      }
      const settingsSnap = await adminDb.collection('settings').doc('impactSettings').get();
      const data = settingsSnap.exists ? (settingsSnap.data() as Record<string, any>) : {};
      cachedSettings = { data, expiresAt: nowMs + SETTINGS_CACHE_TTL_MS };
      return data;
    };

    const getChallengesCached = async (): Promise<Map<string, Record<string, any>>> => {
      if (cachedChallenges && cachedChallenges.expiresAt > nowMs) {
        return cachedChallenges.map;
      }
      const challengesSnap = await adminDb.collection('challenges').limit(100).get();
      const map = new Map<string, Record<string, any>>();
      challengesSnap.docs.forEach((d) => map.set(d.id, { id: d.id, ...d.data() }));
      cachedChallenges = { map, expiresAt: nowMs + CHALLENGES_CACHE_TTL_MS };
      return map;
    };

    const [settings, subsSnap, challengeMap] = await Promise.all([
      getSettingsCached(),
      fetchPendingPeerSubs(),
      getChallengesCached(),
    ]);

    const bagsPerReusable = Number(settings?.bagsInOneReusable) || 10;
    const co2eMinPerBag = Number(settings?.co2eMinGramsPerBag) || 15;
    const co2eMaxPerBag = Number(settings?.co2eMaxGramsPerBag) || 33;

    const mergedSubMap = new Map<string, Record<string, any>>();
    (precheckedCallerSubs || []).forEach((s) => mergedSubMap.set(s.id, s));
    subsSnap.docs.forEach((d) => mergedSubMap.set(d.id, mapDocWithServerMeta(d)));
    const allPeerSubs = Array.from(mergedSubMap.values());

    const releasedSubmissionIds: string[] = [];
    const fallbackFinalizedIds: string[] = [];
    const waitStartedSubmissionIds: string[] = [];

    // 1) Reviewer 5-review / 6-hour availability rule for caller's challenge submissions
    const callerTrackableSubs = allPeerSubs.filter(
      (s) =>
        s.userId === caller.uid &&
        (s.submissionCategory === 'CHALLENGE' || Boolean(s.challengeId)) &&
        s.peerReviewEnabled === true &&
        s.peerReviewStatus !== 'OVERRIDDEN' &&
        !s.peerReviewAvailabilityReleasedAt &&
        (s.pointsEntitlementStatus === 'PENDING_OBLIGATION' || s.status === 'PENDING')
    );

    if (callerTrackableSubs.length > 0) {
      const heldChallengeIds = Array.from(
        new Set(callerTrackableSubs.map((s) => s.challengeId).filter((v): v is string => Boolean(v)))
      );

      for (const cId of heldChallengeIds) {
        const ch = challengeMap.get(cId);
        const masterContainerId =
          String(ch?.parentMasterChallengeId || ch?.masterChallengeId || '').trim() ||
          (ch && (ch.isMasterChallenge === true || ch.challengeType === 'MASTER') ? cId : '');
        const isMaster = Boolean(masterContainerId);
        let callerGroupId: string | null = null;
        if (isMaster) {
          const regSnap = await adminDb
            .collection('masterChallengeRegistrations')
            .doc(`${masterContainerId}_${caller.uid}`)
            .get();
          callerGroupId = regSnap.exists
            ? ((regSnap.data() as Record<string, any>)?.groupRecordId as string) || null
            : null;
        }

        const votesSnap = await adminDb
          .collection('peerReviews')
          .where('challengeId', '==', cId)
          .where('reviewerId', '==', caller.uid)
          .get();
        const votedSubIds = new Set(
          votesSnap.docs
            .map((d) => (d.data() as Record<string, any>)?.submissionId)
            .filter((v): v is string => typeof v === 'string' && v.length > 0)
        );
        const completedObligationCount = Math.max(votesSnap.size, votedSubIds.size);
        const remainingNeeded = Math.max(0, STANDARD_PEER_REVIEWS - completedObligationCount);

        const isAvailableOther = (s: Record<string, any>) => {
          if (s.userId === caller.uid || s.challengeId !== cId) return false;
          if (s.peerReviewStatus === 'OVERRIDDEN' || s.peerReviewEnabled !== true) return false;
          if (votedSubIds.has(s.id)) return false;
          if (isMaster || s.isMasterChallenge === true || s.masterContainerId) {
            if (!callerGroupId || !s.masterGroupId || s.masterGroupId === callerGroupId) {
              return false;
            }
          }
          const votes = Array.isArray(s.peerReviewVotes) ? s.peerReviewVotes : [];
          return !votes.some((v: any) => v.reviewerId === caller.uid);
        };

        let availableOthers = allPeerSubs.filter(isAvailableOther);
        // >5 extra reviews on non-PENDING challenge submissions still count toward obligation
        if (availableOthers.length < remainingNeeded && strictPendingQueryUsed) {
          try {
            const challengeAllSnap = await adminDb
              .collection('submissions')
              .where('challengeId', '==', cId)
              .where('peerReviewEnabled', '==', true)
              .limit(50)
              .get();
            const extraSubs = challengeAllSnap.docs.map((d) => mapDocWithServerMeta(d));
            extraSubs.forEach((es) => {
              if (!mergedSubMap.has(es.id)) {
                mergedSubMap.set(es.id, es);
              }
            });
            availableOthers = extraSubs.filter(isAvailableOther);
          } catch {
            // Keep pending set if challenge composite index is absent
          }
        }

        const availableAnchorsMs = availableOthers.map((s) => getSubmissionAnchorMs(s, nowMs));
        const matchingTracked = callerTrackableSubs.filter((s) => s.challengeId === cId);

        for (const held of matchingTracked) {
          const existingStartMs =
            parseServerTimestampMs(held.peerReviewAvailabilityWaitStartedAtServer) ??
            parseServerTimestampMs(held.peerReviewAvailabilityWaitStartedAt);
          const existingDeadlineMs = parseServerTimestampMs(held.peerReviewAvailabilityWaitDeadlineAt);

          const decision = evaluateReviewerWaitWindow({
            remainingNeeded,
            existingWaitStartMs: existingStartMs,
            existingWaitDeadlineMs: existingDeadlineMs,
            alreadyReleased: Boolean(held.peerReviewAvailabilityReleasedAt),
            availableAnchorsMs,
            nowMs,
          });

          if (decision.action === 'START_WAIT') {
            const deadlineIso = new Date(nowMs + SIX_HOURS_MS).toISOString();
            await adminDb
              .collection('submissions')
              .doc(held.id)
              .update({
                peerReviewAvailabilityWaitStartedAt: nowIso,
                peerReviewAvailabilityWaitStartedAtServer: FieldValue.serverTimestamp(),
                peerReviewAvailabilityWaitDeadlineAt: deadlineIso,
              });
            held.peerReviewAvailabilityWaitStartedAt = nowIso;
            held.peerReviewAvailabilityWaitDeadlineAt = deadlineIso;
            waitStartedSubmissionIds.push(held.id);
            continue;
          }

          if (decision.action === 'RELEASE_QUALIFIED') {
            const editSuffix = Number(held.editCount || 0) > 0 ? `_e${Number(held.editCount || 0)}` : '';
            const txId = `tx_avail_rel_${held.id}${editSuffix}`.slice(0, 128);

            const releaseRes = await adminDb.runTransaction(async (tx) => {
              const subRef = adminDb.collection('submissions').doc(held.id);
              const userRef = adminDb.collection('users').doc(caller.uid);
              const ledgerRef = adminDb.collection('pointsLedger').doc(txId);
              const [sSnap, uSnap, ledgerSnap] = await Promise.all([
                tx.get(subRef),
                tx.get(userRef),
                tx.get(ledgerRef),
              ]);
              if (!sSnap.exists || !uSnap.exists) return null;

              const subData = sSnap.data() as Record<string, any>;
              if (
                subData.peerReviewStatus === 'OVERRIDDEN' ||
                Boolean(subData.peerReviewAvailabilityReleasedAt)
              ) {
                return null;
              }

              const completed = Number(subData.peerReviewCompletedCount || 0);
              const approvals = Number(subData.peerReviewApprovalCount || 0);

              // If own submission still has <2 valid reviews, unlock reviewer obligation status ONLY without crediting or falsely rejecting
              if (
                completed < MIN_VALID_PEER_REVIEWS ||
                subData.pointsEntitlementStatus !== 'PENDING_OBLIGATION'
              ) {
                tx.update(subRef, {
                  peerReviewAvailabilityReleasedAt: nowIso,
                });
                return { releasedOnly: true, earned: 0 };
              }

              const origPts = Number(
                subData.originalChallengePoints || challengeMap.get(cId)?.pointsReward || 15
              );
              const earned =
                subData.calculatedPeerPoints !== undefined
                  ? Number(subData.calculatedPeerPoints)
                  : calcProportional(approvals, completed, origPts);

              const prevCredited = Number(subData.creditedPoints || 0);
              const delta = Number((earned - prevCredited).toFixed(2));
              const tBags =
                earned > 0
                  ? subData.actionType === 'USED_REUSABLE_BAG'
                    ? bagsPerReusable
                    : 1
                  : 0;
              const tReusable =
                earned > 0 && subData.actionType === 'USED_REUSABLE_BAG' ? 1 : 0;
              const tActions = earned > 0 ? 1 : 0;
              const tCo2Min = tBags * co2eMinPerBag;
              const tCo2Max = tBags * co2eMaxPerBag;

              const u = uSnap.data() as Record<string, any>;
              const prevBal = Number(u.verifiedPoints) || 0;
              const nextBal = Math.max(0, Number((prevBal + delta).toFixed(2)));

              tx.update(subRef, {
                status: earned > 0 ? 'APPROVED' : 'REJECTED',
                peerReviewStatus: completed >= STANDARD_PEER_REVIEWS ? 'FINALIZED' : 'INITIAL_CALCULATED',
                pointsEntitlementStatus: earned > 0 ? 'CREDITED' : 'NONE',
                creditedPoints: earned,
                currentPointsEntitlement: earned,
                pointsAwarded: earned,
                bagsAvoided: tBags,
                co2eGramsMin: tCo2Min,
                co2eGramsMax: tCo2Max,
                actionCredited: tActions,
                bagsCountCredited: tBags,
                reusableUsesCredited: tReusable,
                co2eMinCredited: tCo2Min,
                co2eMaxCredited: tCo2Max,
                peerReviewAvailabilityReleasedAt: nowIso,
              });

              if (delta !== 0 || tActions !== Number(subData.actionCredited || 0)) {
                tx.update(userRef, {
                  verifiedPoints: nextBal,
                  verifiedActionsCount: Math.max(
                    0,
                    (Number(u.verifiedActionsCount) || 0) + (tActions - Number(subData.actionCredited || 0))
                  ),
                  verifiedReusableBagUses: Math.max(
                    0,
                    (Number(u.verifiedReusableBagUses) || 0) +
                      (tReusable - Number(subData.reusableUsesCredited || 0))
                  ),
                  verifiedBagsAvoided: Math.max(
                    0,
                    (Number(u.verifiedBagsAvoided) || 0) + (tBags - Number(subData.bagsCountCredited || 0))
                  ),
                  verifiedCo2eAvoidedGramsMin: Math.max(
                    0,
                    (Number(u.verifiedCo2eAvoidedGramsMin) || 0) +
                      (tCo2Min - Number(subData.co2eMinCredited || 0))
                  ),
                  verifiedCo2eAvoidedGramsMax: Math.max(
                    0,
                    (Number(u.verifiedCo2eAvoidedGramsMax) || 0) +
                      (tCo2Max - Number(subData.co2eMaxCredited || 0))
                  ),
                  lastReleasedSubmissionId: held.id,
                });
              }

              if (delta !== 0 && !ledgerSnap.exists) {
                tx.set(ledgerRef, {
                  id: txId,
                  userId: caller.uid,
                  submissionId: held.id,
                  challengeId: cId,
                  type: 'AWARD',
                  pointsDelta: delta,
                  balanceBefore: prevBal,
                  balanceAfter: nextBal,
                  reason:
                    'Peer review 6-hour availability wait elapsed with no eligible submissions in window; completed-review points released.',
                  actorId: caller.uid,
                  actorEmail: caller.email,
                  createdAt: nowIso,
                });
              }

              return { releasedOnly: false, earned };
            });

            if (releaseRes) {
              // Keep in-memory state consistent for Section 2 fallback check in the same sweep
              held.peerReviewAvailabilityReleasedAt = nowIso;
              if (!releaseRes.releasedOnly) {
                held.status = releaseRes.earned > 0 ? 'APPROVED' : 'REJECTED';
                held.pointsEntitlementStatus = releaseRes.earned > 0 ? 'CREDITED' : 'NONE';
                held.creditedPoints = releaseRes.earned;
                releasedSubmissionIds.push(held.id);

                const notifId = `notif_${caller.uid}_avail_${held.id}`;
                await adminDb
                  .collection('notifications')
                  .doc(notifId)
                  .set(
                    {
                      id: notifId,
                      userId: caller.uid,
                      actorUid: caller.uid,
                      title: 'Held Challenge Points Released ⏳',
                      message: `No additional peer submissions became available within the 6-hour wait window, so +${releaseRes.earned} pts from your submission have been unlocked.`,
                      type: 'POINTS_AWARDED',
                      read: false,
                      createdAt: nowIso,
                      linkTab: 'rank',
                      actionLabel: 'View Standings',
                      eventKey: `avail_rel_${held.id}`,
                      metadata: { submissionId: held.id, challengeId: cId, allowSelf: true },
                    },
                    { merge: true }
                  );
                await dispatchVerifiedNotificationPush(
                  adminDb,
                  {
                    id: notifId,
                    userId: caller.uid,
                    title: 'Held Challenge Points Released ⏳',
                    message: `+${releaseRes.earned} pts unlocked after 6-hour review queue wait.`,
                    type: 'POINTS_AWARDED',
                    linkTab: 'rank',
                    eventKey: `avail_rel_${held.id}`,
                  },
                  caller.uid
                ).catch(() => {});
              }
            }
          }
        }
      }
    }

    // 2) Submitter-side >= 6h fallback proportional scoring (>= 2 valid peer reviews; minimum denominator = 2)
    // Never auto-awards submissions with 0 or 1 reviews at 6h or 12h.
    const candidateSubsForFallback = allPeerSubs.filter((s) => {
      if (targetSubIdFilter && s.id !== targetSubIdFilter) return false;
      if (!allowAllTargets && s.userId !== caller.uid) return false;
      if (s.submissionCategory !== 'CHALLENGE' && !s.challengeId) return false;
      if (s.peerReviewStatus === 'OVERRIDDEN' || s.peerReviewFallbackApplied === true) return false;
      if (s.status !== 'PENDING') return false;
      const completed = Number(s.peerReviewCompletedCount || 0);
      if (completed < MIN_VALID_PEER_REVIEWS || completed >= STANDARD_PEER_REVIEWS) return false;
      return nowMs - getSubmissionAnchorMs(s, nowMs) >= SIX_HOURS_MS;
    });

    for (const candidate of candidateSubsForFallback) {
      const cId = candidate.challengeId || '';
      const submitterVotesSnap = cId
        ? await adminDb
            .collection('peerReviews')
            .where('challengeId', '==', cId)
            .where('reviewerId', '==', candidate.userId)
            .get()
        : { size: 0 };

      const obligationFulfilled =
        submitterVotesSnap.size >= STANDARD_PEER_REVIEWS ||
        Boolean(candidate.peerReviewAvailabilityReleasedAt);

      const editSuffix = Number(candidate.editCount || 0) > 0 ? `_e${Number(candidate.editCount || 0)}` : '';
      const txId = `tx_fallback_${candidate.id}${editSuffix}`.slice(0, 128);

      const fallbackRes = await adminDb.runTransaction(async (tx) => {
        const subRef = adminDb.collection('submissions').doc(candidate.id);
        const userRef = adminDb.collection('users').doc(candidate.userId);
        const ledgerRef = adminDb.collection('pointsLedger').doc(txId);
        const [sSnap, uSnap, ledgerSnap] = await Promise.all([
          tx.get(subRef),
          tx.get(userRef),
          tx.get(ledgerRef),
        ]);
        if (!sSnap.exists) return null;

        const current = sSnap.data() as Record<string, any>;
        const completed = Number(current.peerReviewCompletedCount || 0);
        const approvals = Number(current.peerReviewApprovalCount || 0);
        if (
          completed < MIN_VALID_PEER_REVIEWS ||
          completed >= STANDARD_PEER_REVIEWS ||
          current.peerReviewStatus === 'OVERRIDDEN' ||
          current.peerReviewFallbackApplied === true
        ) {
          return null;
        }

        const effectiveObligationFulfilled =
          obligationFulfilled || Boolean(current.peerReviewAvailabilityReleasedAt);

        const origPts = Number(
          current.originalChallengePoints || challengeMap.get(cId)?.pointsReward || 15
        );
        const calculated = calcProportional(approvals, completed, origPts);

        if (!effectiveObligationFulfilled) {
          tx.update(subRef, {
            calculatedPeerPoints: calculated,
            currentPointsEntitlement: calculated,
            peerReviewStatus: 'AWAITING_OBLIGATION',
            pointsEntitlementStatus: 'PENDING_OBLIGATION',
            peerReviewFallbackApplied: true,
            peerReviewFallbackAppliedAt: nowIso,
          });
          return { credited: false, calculated, approvals, completed };
        }

        const prevCredited = Number(current.creditedPoints || 0);
        const delta = Number((calculated - prevCredited).toFixed(2));
        const tBags =
          calculated > 0
            ? current.actionType === 'USED_REUSABLE_BAG'
              ? bagsPerReusable
              : 1
            : 0;
        const tReusable =
          calculated > 0 && current.actionType === 'USED_REUSABLE_BAG' ? 1 : 0;
        const tActions = calculated > 0 ? 1 : 0;
        const tCo2Min = tBags * co2eMinPerBag;
        const tCo2Max = tBags * co2eMaxPerBag;

        tx.update(subRef, {
          status: calculated > 0 ? 'APPROVED' : 'REJECTED',
          calculatedPeerPoints: calculated,
          currentPointsEntitlement: calculated,
          creditedPoints: calculated,
          pointsAwarded: calculated,
          peerReviewStatus: 'INITIAL_CALCULATED',
          pointsEntitlementStatus: calculated > 0 ? 'CREDITED' : 'NONE',
          bagsAvoided: tBags,
          co2eGramsMin: tCo2Min,
          co2eGramsMax: tCo2Max,
          actionCredited: tActions,
          bagsCountCredited: tBags,
          reusableUsesCredited: tReusable,
          co2eMinCredited: tCo2Min,
          co2eMaxCredited: tCo2Max,
          peerReviewFallbackApplied: true,
          peerReviewFallbackAppliedAt: nowIso,
        });

        if (uSnap.exists && (delta !== 0 || tActions !== Number(current.actionCredited || 0))) {
          const u = uSnap.data() as Record<string, any>;
          const prevBal = Number(u.verifiedPoints) || 0;
          const nextBal = Math.max(0, Number((prevBal + delta).toFixed(2)));
          tx.update(userRef, {
            verifiedPoints: nextBal,
            verifiedActionsCount: Math.max(
              0,
              (Number(u.verifiedActionsCount) || 0) + (tActions - Number(current.actionCredited || 0))
            ),
            verifiedReusableBagUses: Math.max(
              0,
              (Number(u.verifiedReusableBagUses) || 0) +
                (tReusable - Number(current.reusableUsesCredited || 0))
            ),
            verifiedBagsAvoided: Math.max(
              0,
              (Number(u.verifiedBagsAvoided) || 0) + (tBags - Number(current.bagsCountCredited || 0))
            ),
            verifiedCo2eAvoidedGramsMin: Math.max(
              0,
              (Number(u.verifiedCo2eAvoidedGramsMin) || 0) +
                (tCo2Min - Number(current.co2eMinCredited || 0))
            ),
            verifiedCo2eAvoidedGramsMax: Math.max(
              0,
              (Number(u.verifiedCo2eAvoidedGramsMax) || 0) +
                (tCo2Max - Number(current.co2eMaxCredited || 0))
            ),
            lastReleasedSubmissionId: candidate.id,
          });

          if (delta !== 0 && !ledgerSnap.exists) {
            tx.set(ledgerRef, {
              id: txId,
              userId: candidate.userId,
              submissionId: candidate.id,
              ...(cId ? { challengeId: cId } : {}),
              type: 'AWARD',
              pointsDelta: delta,
              balanceBefore: prevBal,
              balanceAfter: nextBal,
              reason: `Low-traffic 6h fallback proportional score (${approvals}/${completed} approvals × ${origPts} pts)`,
              actorId: caller.uid,
              actorEmail: caller.email,
              createdAt: nowIso,
            });
          }
        }

        return { credited: true, calculated, approvals, completed };
      });

      if (fallbackRes) {
        fallbackFinalizedIds.push(candidate.id);
        const notifId = `notif_${candidate.userId}_fallback_${candidate.id}`;
        const title = fallbackRes.credited
          ? 'Proportional Peer Score Applied ⚖️'
          : 'Proportional Score Calculated — Complete Reviews';
        const message = fallbackRes.credited
          ? `After 6+ hours with ${fallbackRes.completed} valid peer reviews (${fallbackRes.approvals}/${fallbackRes.completed} approvals), +${fallbackRes.calculated} pts have been awarded.`
          : `After 6+ hours with ${fallbackRes.completed} valid peer reviews, ${fallbackRes.calculated} pts were calculated. Complete your reviews to unlock.`;
        await adminDb
          .collection('notifications')
          .doc(notifId)
          .set(
            {
              id: notifId,
              userId: candidate.userId,
              actorUid: caller.uid,
              title,
              message,
              type: fallbackRes.credited ? 'POINTS_AWARDED' : 'PEER_REVIEW_OBLIGATION',
              read: false,
              createdAt: nowIso,
              linkTab: fallbackRes.credited ? 'rank' : 'challenge',
              actionLabel: fallbackRes.credited ? 'View Standings' : 'Review Peers',
              eventKey: `fallback_${candidate.id}`,
              metadata: { submissionId: candidate.id, challengeId: cId, allowSelf: true },
            },
            { merge: true }
          );
        await dispatchVerifiedNotificationPush(
          adminDb,
          {
            id: notifId,
            userId: candidate.userId,
            title,
            message,
            type: fallbackRes.credited ? 'POINTS_AWARDED' : 'PEER_REVIEW_OBLIGATION',
            linkTab: fallbackRes.credited ? 'rank' : 'challenge',
            eventKey: `fallback_${candidate.id}`,
          },
          caller.uid
        ).catch(() => {});
      }
    }

    sendJson(res, 200, {
      success: true,
      serverNowMs: nowMs,
      releasedSubmissionIds,
      fallbackFinalizedIds,
      waitStartedSubmissionIds,
    });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[CheckFallback] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Failed to evaluate peer review fallback rules.' });
  }
}
