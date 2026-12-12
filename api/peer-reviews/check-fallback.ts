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

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const MIN_VALID_PEER_REVIEWS = 2;
const STANDARD_PEER_REVIEWS = 5;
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

function calcProportional(approvals: number, count: number, originalPoints: number): number {
  if (count < MIN_VALID_PEER_REVIEWS || originalPoints <= 0) return 0;
  return Math.round((Math.min(approvals, count) / count) * originalPoints * 100) / 100;
}

function getAnchorMs(sub: Record<string, any>): number {
  const raw = sub.editedAt || sub.lastSubmittedAt || sub.submittedAt;
  const parsed = typeof raw === 'string' ? Date.parse(raw) : NaN;
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

function isMissingIndexError(err: unknown): boolean {
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return code === 'failed-precondition' || code === '9' || msg.includes('requires an index');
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

      precheckedCallerSubs = ownSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Record<string, any>));
      const hasHeld = precheckedCallerSubs.some(
        (s) =>
          s.submissionCategory === 'CHALLENGE' &&
          s.pointsEntitlementStatus === 'PENDING_OBLIGATION' &&
          s.peerReviewStatus !== 'OVERRIDDEN'
      );
      const hasFallbackEligible = precheckedCallerSubs.some((s) => {
        if (targetSubIdFilter && s.id !== targetSubIdFilter) return false;
        if (s.submissionCategory !== 'CHALLENGE' && !s.challengeId) return false;
        if (s.peerReviewStatus === 'OVERRIDDEN' || s.peerReviewFallbackApplied === true) return false;
        if (s.status !== 'PENDING') return false;
        const completed = Number(s.peerReviewCompletedCount || 0);
        if (completed < MIN_VALID_PEER_REVIEWS || completed >= STANDARD_PEER_REVIEWS) return false;
        return nowMs - getAnchorMs(s) >= SIX_HOURS_MS;
      });

      if (!hasHeld && !hasFallbackEligible) {
        sendJson(res, 200, {
          success: true,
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
    subsSnap.docs.forEach((d) => mergedSubMap.set(d.id, { id: d.id, ...d.data() }));
    const allPeerSubs = Array.from(mergedSubMap.values());

    const releasedSubmissionIds: string[] = [];
    const fallbackFinalizedIds: string[] = [];
    const waitStartedSubmissionIds: string[] = [];

    // 1) Check reviewer 6-hour availability wait for caller's held challenge submissions
    const callerHeldSubs = allPeerSubs.filter(
      (s) =>
        s.userId === caller.uid &&
        s.submissionCategory === 'CHALLENGE' &&
        s.pointsEntitlementStatus === 'PENDING_OBLIGATION' &&
        s.peerReviewStatus !== 'OVERRIDDEN'
    );

    if (callerHeldSubs.length > 0) {
      const heldChallengeIds = Array.from(
        new Set(callerHeldSubs.map((s) => s.challengeId).filter((v): v is string => Boolean(v)))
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
        const completedObligationCount = votesSnap.size;
        const remainingNeeded = Math.max(0, STANDARD_PEER_REVIEWS - completedObligationCount);

        const isAvailableOther = (s: Record<string, any>) => {
          if (s.userId === caller.uid || s.challengeId !== cId) return false;
          if (s.peerReviewStatus === 'OVERRIDDEN' || s.peerReviewEnabled !== true) return false;
          if (isMaster || s.isMasterChallenge === true || s.masterContainerId) {
            if (!callerGroupId || !s.masterGroupId || s.masterGroupId === callerGroupId) {
              return false;
            }
          }
          const votes = Array.isArray(s.peerReviewVotes) ? s.peerReviewVotes : [];
          return !votes.some((v: any) => v.reviewerId === caller.uid);
        };

        let availableOthers = allPeerSubs.filter(isAvailableOther);
        // Since >5 extra reviews on finalized challenge submissions still satisfy obligation, verify non-PENDING challenge subs before releasing 6h wait
        if (availableOthers.length < remainingNeeded && strictPendingQueryUsed) {
          try {
            const challengeAllSnap = await adminDb
              .collection('submissions')
              .where('challengeId', '==', cId)
              .where('peerReviewEnabled', '==', true)
              .limit(50)
              .get();
            const extraSubs = challengeAllSnap.docs.map(
              (d) => ({ id: d.id, ...d.data() } as Record<string, any>)
            );
            availableOthers = extraSubs.filter(isAvailableOther);
          } catch {
            // Keep pending set if challenge composite index is absent
          }
        }

        const matchingHeld = callerHeldSubs.filter((s) => s.challengeId === cId);
        const isConstrained = remainingNeeded > 0 && availableOthers.length < remainingNeeded;

        if (isConstrained) {
          for (const held of matchingHeld) {
            const existingStartRaw = held.peerReviewAvailabilityWaitStartedAt;
            const existingStartMs =
              typeof existingStartRaw === 'string' ? Date.parse(existingStartRaw) : NaN;

            if (Number.isNaN(existingStartMs)) {
              await adminDb
                .collection('submissions')
                .doc(held.id)
                .update({ peerReviewAvailabilityWaitStartedAt: nowIso });
              waitStartedSubmissionIds.push(held.id);
              continue;
            }

            if (
              availableOthers.length === 0 &&
              nowMs - existingStartMs >= SIX_HOURS_MS &&
              !held.peerReviewAvailabilityReleasedAt
            ) {
              const releaseRes = await adminDb.runTransaction(async (tx) => {
                const subRef = adminDb.collection('submissions').doc(held.id);
                const userRef = adminDb.collection('users').doc(caller.uid);
                const [sSnap, uSnap] = await Promise.all([tx.get(subRef), tx.get(userRef)]);
                if (!sSnap.exists || !uSnap.exists) return null;

                const subData = sSnap.data() as Record<string, any>;
                if (
                  subData.pointsEntitlementStatus !== 'PENDING_OBLIGATION' ||
                  subData.peerReviewStatus === 'OVERRIDDEN'
                ) {
                  return null;
                }

                const completed = Number(subData.peerReviewCompletedCount || 0);
                const approvals = Number(subData.peerReviewApprovalCount || 0);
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
                });

                if (delta !== 0) {
                  const txId = `tx_avail_rel_${held.id}_${Date.now()}`;
                  tx.set(adminDb.collection('pointsLedger').doc(txId), {
                    id: txId,
                    userId: caller.uid,
                    submissionId: held.id,
                    challengeId: cId,
                    type: 'AWARD',
                    pointsDelta: delta,
                    balanceBefore: prevBal,
                    balanceAfter: nextBal,
                    reason:
                      'Peer review 6-hour availability wait elapsed with zero available submissions; held points released.',
                    actorId: caller.uid,
                    actorEmail: caller.email,
                    createdAt: nowIso,
                  });
                }

                return { earned };
              });

              if (releaseRes) {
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
                      message: `No additional peer submissions became available after 6 hours, so +${releaseRes.earned} pts from your submission have been unlocked.`,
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

    // 2) Submitter-side >= 6h fallback proportional scoring (>= 2 valid peer reviews)
    const candidateSubsForFallback = allPeerSubs.filter((s) => {
      if (targetSubIdFilter && s.id !== targetSubIdFilter) return false;
      if (!allowAllTargets && s.userId !== caller.uid) return false;
      if (s.submissionCategory !== 'CHALLENGE' && !s.challengeId) return false;
      if (s.peerReviewStatus === 'OVERRIDDEN' || s.peerReviewFallbackApplied === true) return false;
      if (s.status !== 'PENDING') return false;
      const completed = Number(s.peerReviewCompletedCount || 0);
      if (completed < MIN_VALID_PEER_REVIEWS || completed >= STANDARD_PEER_REVIEWS) return false;
      return nowMs - getAnchorMs(s) >= SIX_HOURS_MS;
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

      const fallbackRes = await adminDb.runTransaction(async (tx) => {
        const subRef = adminDb.collection('submissions').doc(candidate.id);
        const userRef = adminDb.collection('users').doc(candidate.userId);
        const [sSnap, uSnap] = await Promise.all([tx.get(subRef), tx.get(userRef)]);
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

        const origPts = Number(
          current.originalChallengePoints || challengeMap.get(cId)?.pointsReward || 15
        );
        const calculated = calcProportional(approvals, completed, origPts);

        if (!obligationFulfilled) {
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
          });

          if (delta !== 0) {
            const txId = `tx_fallback_${candidate.id}_${Date.now()}`;
            tx.set(adminDb.collection('pointsLedger').doc(txId), {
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
