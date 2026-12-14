import process from 'node:process';
import {
  checkServerFcmPermissionAsync,
  getAdminAuth,
  getAdminFirestore,
  getAdminRuntimeSummary,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
} from '../_lib/firebaseAdmin.js';
import { syncUserCustomClaimFromDatabase } from '../_lib/customClaims.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  HttpAuthError,
  isActiveAdminCaller,
  isTopAdminCaller,
  readJsonBody,
  sendJson,
} from '../_lib/notificationAuth.js';
import {
  recoverUserAccountRecords,
  type AuthUserEvidence,
} from '../_lib/userRecovery.js';
import {
  computeRankingsContentDigest,
  computeRankingsPayloadFromCollections,
} from '../rankings.js';
import { normalizeRankingsBoardsPayload } from '../_lib/rankingTieUtils.js';

function isGenericMemberName(name?: unknown, email?: string): boolean {
  const clean = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (!clean || clean === 'user' || clean === 'member' || clean === 'movement member' || clean === 'anonymous') {
    return true;
  }
  if (email) {
    const localPart = email.split('@')[0]?.toLowerCase();
    if (localPart && clean === localPart) return true;
  }
  return false;
}

async function fetchPaginatedCollection(
  baseQuery: { startAfter: (doc: any) => any; limit: (n: number) => { get: () => Promise<{ empty: boolean; docs: any[] }> } },
  maxDocs: number,
  pageSize = 500
): Promise<Array<{ id: string; ref: any; data: () => Record<string, any> | undefined }>> {
  const docs: Array<{ id: string; ref: any; data: () => Record<string, any> | undefined }> = [];
  let cursor: any = null;
  while (docs.length < maxDocs) {
    const batchLimit = Math.min(pageSize, maxDocs - docs.length);
    const snap = await (cursor ? baseQuery.startAfter(cursor).limit(batchLimit) : baseQuery.limit(batchLimit)).get();
    if (snap.empty) break;
    docs.push(...snap.docs);
    if (snap.docs.length < batchLimit) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  return docs;
}

export async function buildSystemHealthPayload(options: {
  role: 'ADMIN' | 'TOP_ADMIN';
  localFallbackMode?: boolean;
}) {
  const checkedAt = new Date().toISOString();
  const runtimeSummary = getAdminRuntimeSummary();

  const cloudNameConfigured = Boolean((process.env.CLOUDINARY_CLOUD_NAME || '').trim());
  const apiKeyConfigured = Boolean((process.env.CLOUDINARY_API_KEY || '').trim());
  const apiSecretConfigured = Boolean((process.env.CLOUDINARY_API_SECRET || '').trim());
  const cloudinaryConfigured = cloudNameConfigured && apiKeyConfigured && apiSecretConfigured;

  let firestoreReachable = false;
  let firestoreLatencyMs: number | null = null;
  let firestoreErrorSummary: string | null = null;
  let isQuotaIssue = false;

  const db = runtimeSummary.credentialsConfigured ? getAdminFirestore() : null;
  if (db) {
    const startMs = Date.now();
    try {
      await db.collection('settings').doc('catalogVersions').get();
      firestoreLatencyMs = Math.max(0, Date.now() - startMs);
      firestoreReachable = true;
    } catch (err: any) {
      firestoreLatencyMs = Math.max(0, Date.now() - startMs);
      const rawMsg = String(err?.message || '');
      isQuotaIssue = err?.code === 8 || /resource-exhausted|quota/i.test(rawMsg);
      firestoreErrorSummary = isQuotaIssue
        ? 'Firestore quota limit reached; client cache fallback active.'
        : sanitizeServerErrorReason(err);
    }
  } else if (options.localFallbackMode) {
    firestoreErrorSummary = 'Running with local server store; Firebase Admin service account not set in this runtime.';
  } else {
    firestoreErrorSummary = 'Firestore Admin client unavailable.';
  }

  const fcmCheck = await checkServerFcmPermissionAsync(false).catch(() => ({
    available: false,
    reason: 'Push permission status could not be evaluated.',
  }));

  const databaseStatus: 'operational' | 'degraded' | 'unavailable' = firestoreReachable
    ? 'operational'
    : isQuotaIssue || options.localFallbackMode
    ? 'degraded'
    : 'unavailable';

  const pushStatus: 'available' | 'limited' | 'unconfigured' = !runtimeSummary.credentialsConfigured
    ? 'unconfigured'
    : fcmCheck.available
    ? 'available'
    : 'limited';

  const mediaStatus: 'configured' | 'unconfigured' = cloudinaryConfigured
    ? 'configured'
    : 'unconfigured';

  let overallStatus: 'HEALTHY' | 'DEGRADED' | 'LIMITED' | 'UNAVAILABLE' = 'HEALTHY';
  if (databaseStatus === 'unavailable' && !options.localFallbackMode) {
    overallStatus = 'LIMITED';
  } else if (databaseStatus === 'degraded' || mediaStatus === 'unconfigured' || pushStatus === 'limited') {
    overallStatus = 'DEGRADED';
  }

  const notices: string[] = [];
  if (isQuotaIssue) {
    notices.push('Database read quota reached; cached data remains available.');
  } else if (databaseStatus === 'unavailable') {
    notices.push('Database backend check did not complete; local-first cache fallback applies.');
  }
  if (mediaStatus === 'unconfigured') {
    notices.push('Cloud media storage credentials are incomplete in this runtime.');
  }
  if (pushStatus === 'limited') {
    notices.push('Server-side push delivery is currently limited.');
  }

  // Strictly sanitized payload for standard ADMIN role (no internal traces, IDs, memory telemetry, or runtime internals)
  if (options.role === 'ADMIN') {
    return {
      role: 'ADMIN' as const,
      overallStatus,
      checkedAt,
      services: {
        api: 'operational' as const,
        database: databaseStatus,
        mediaStorage: mediaStatus,
        pushDelivery: pushStatus,
      },
      notices,
    };
  }

  const mem = process.memoryUsage();
  const vercelRegion = (process.env.VERCEL_REGION || '').trim();
  return {
    role: 'TOP_ADMIN' as const,
    overallStatus,
    checkedAt,
    services: {
      api: 'operational' as const,
      database: databaseStatus,
      mediaStorage: mediaStatus,
      pushDelivery: pushStatus,
    },
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      uptimeSeconds: Math.round(process.uptime()),
      memoryRssMb: Math.round(mem.rss / (1024 * 1024)),
      heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
      heapTotalMb: Math.round(mem.heapTotal / (1024 * 1024)),
      environment: process.env.NODE_ENV || 'development',
      ...(vercelRegion ? { vercelRegion } : {}),
    },
    firebaseAdmin: {
      projectId: runtimeSummary.projectId,
      databaseId: runtimeSummary.databaseId,
      credentialsConfigured: runtimeSummary.credentialsConfigured,
      authReady: runtimeSummary.authReady,
      firestoreReady: runtimeSummary.firestoreReady,
      messagingReady: runtimeSummary.messagingReady,
      firestoreLatencyMs,
      firestoreReachable,
      firestoreErrorSummary,
      fcmPermissionAvailable: Boolean(fcmCheck.available),
      fcmStatusReason: fcmCheck.reason ? sanitizeServerErrorReason(fcmCheck.reason) : null,
    },
    cloudinary: {
      configured: cloudinaryConfigured,
      cloudNameConfigured,
      apiKeyConfigured,
      apiSecretConfigured,
    },
    notices,
  };
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['GET', 'POST', 'OPTIONS'])) return;

  try {
    const caller = await authenticateRequest(req);
    if (!isActiveAdminCaller(caller)) {
      sendJson(res, 403, { error: 'Administrator clearance is required to view system health.' });
      return;
    }

    if ((req.method || 'GET').toUpperCase() === 'POST') {
      if (!isTopAdminCaller(caller)) {
        sendJson(res, 403, { error: 'Only Top Admin can perform system health maintenance actions.' });
        return;
      }
      const body = await readJsonBody<{ action?: string; uid?: string; email?: string }>(req);
      const adminAuth = getAdminAuth();
      const db = hasServiceAccountCredentials() ? getAdminFirestore() : null;

      if (body.action === 'sync-custom-claim') {
        if (!adminAuth || !db) {
          sendJson(res, 503, { error: 'Firebase Admin SDK credentials are required to sync custom claims.' });
          return;
        }
        const outcome = await syncUserCustomClaimFromDatabase({
          auth: adminAuth,
          db,
          uid: typeof body.uid === 'string' ? body.uid : undefined,
          email: typeof body.email === 'string' ? body.email : undefined,
        });
        sendJson(res, 200, { success: true, ...outcome });
        return;
      }

      if (body.action === 'recover-users') {
        if (!adminAuth || !db) {
          sendJson(res, 503, { error: 'Firebase Admin SDK credentials are required to recover user metadata.' });
          return;
        }

        // 1. Collect all Firebase Auth users (holds original immutable creationTime & email; 0 Firestore reads)
        const authUsers: AuthUserEvidence[] = [];
        let pageToken: string | undefined = undefined;
        let authPages = 0;
        do {
          const listRes = await adminAuth.listUsers(1000, pageToken);
          for (const rec of listRes.users || []) {
            authUsers.push({
              uid: rec.uid,
              email: rec.email || null,
              creationTime: rec.metadata?.creationTime || null,
              displayName: rec.displayName || null,
            });
          }
          pageToken = listRes.pageToken;
          authPages += 1;
        } while (pageToken && authPages < 5);

        // 2. Load Firestore users, admins, and historical activity timestamps once
        const [usersSnap, adminsSnap, subsSnap, postsSnap] = await Promise.all([
          db.collection('users').limit(1000).get(),
          db.collection('admins').limit(200).get(),
          db
            .collection('submissions')
            .select('userId', 'userEmail', 'submittedAt')
            .limit(2000)
            .get(),
          db
            .collection('communityPosts')
            .select('userId', 'createdAt')
            .limit(1000)
            .get(),
        ]);

        const recovery = recoverUserAccountRecords({
          users: usersSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) })),
          authUsers,
          admins: adminsSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) })),
          submissions: subsSnap.docs.map((d) => d.data() || {}),
          communityPosts: postsSnap.docs.map((d) => d.data() || {}),
        });

        // 3. Apply updates in Firestore batches
        for (let i = 0; i < recovery.patches.length; i += 400) {
          const chunk = recovery.patches.slice(i, i + 400);
          const batch = db.batch();
          for (const patch of chunk) {
            batch.update(db.collection('users').doc(patch.docId), patch.updates);
          }
          await batch.commit();
        }

        sendJson(res, 200, {
          success: true,
          updatedCount: recovery.patches.length,
          emailsRecoveredCount: recovery.emailsRecoveredCount,
          datesRecoveredCount: recovery.datesRecoveredCount,
          recoveredUsers: recovery.recoveredUsers,
        });
        return;
      }

      if (body.action === 'restore-rankings') {
        if (!db) {
          sendJson(res, 503, { error: 'Firebase Admin SDK credentials are required on the server to restore rankings.' });
          return;
        }

        const [
          userDocs,
          subDocs,
          ledgerDocs,
          postDocs,
          challengesSnap,
          groupsSnap,
          regDocs,
          adminsSnap,
          impactSnap,
        ] = await Promise.all([
          fetchPaginatedCollection(db.collection('users'), 3000, 500),
          fetchPaginatedCollection(
            db
              .collection('submissions')
              .select(
                'submissionCategory',
                'challengeId',
                'userId',
                'userEmail',
                'userName',
                'userProfileImageUrl',
                'userMembershipCategory',
                'status',
                'actionType',
                'creditedPoints',
                'pointsAwarded',
                'calculatedPeerPoints',
                'originalChallengePoints',
                'bagsCountCredited',
                'bagsAvoided',
                'reusableUsesCredited',
                'co2eGramsMin',
                'co2eMinCredited',
                'co2eGramsMax',
                'co2eMaxCredited',
                'actionCredited',
                'masterContainerId',
                'parentMasterChallengeId',
                'masterGroupId',
                'masterGroupName'
              ),
            6000,
            1000
          ),
          fetchPaginatedCollection(
            db.collection('pointsLedger').select('userId', 'pointsDelta', 'deltaPoints'),
            6000,
            1000
          ),
          fetchPaginatedCollection(
            db
              .collection('communityPosts')
              .select('userId', 'userName', 'userProfileImageUrl', 'userAvatarUrl', 'userMembershipCategory'),
            1500,
            500
          ),
          db
            .collection('challenges')
            .select(
              'isMasterChallenge',
              'challengeType',
              'parentMasterChallengeId',
              'masterChallengeId',
              'pointsReward'
            )
            .limit(500)
            .get(),
          db
            .collection('masterChallengeGroups')
            .select('challengeId', 'groupName', 'status')
            .limit(500)
            .get(),
          fetchPaginatedCollection(
            db
              .collection('masterChallengeRegistrations')
              .select('challengeId', 'userId', 'groupRecordId', 'groupName'),
            3000,
            1000
          ),
          db.collection('admins').limit(200).get(),
          db.collection('settings').doc('impactSettings').get().catch(() => null),
        ]);

        const impactData = (impactSnap?.exists ? impactSnap.data() : undefined) as
          | { pointsPerApprovedAction?: number; co2eMinGramsPerBag?: number; co2eMaxGramsPerBag?: number }
          | undefined;
        const defaultPersonalPoints = Number(impactData?.pointsPerApprovedAction) || 10;
        const co2MinPerBag = Number(impactData?.co2eMinGramsPerBag) || 15;
        const co2MaxPerBag = Number(impactData?.co2eMaxGramsPerBag) || 33;

        const challenges = challengesSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
        const challengePointsMap = new Map<string, number>();
        challenges.forEach((ch: Record<string, any>) => {
          challengePointsMap.set(ch.id, Number(ch.pointsReward) || 15);
        });

        const subs = subDocs.map((d) => ({ id: d.id, ...(d.data() || {}) })) as Array<Record<string, any> & { id: string }>;
        const ledgerTxs = ledgerDocs.map((d) => ({ id: d.id, ...(d.data() || {}) })) as Array<Record<string, any>>;
        const posts = postDocs.map((d) => d.data() || {}) as Array<Record<string, any>>;

        const adminNameMap = new Map<string, string>();
        adminsSnap.docs.forEach((d) => {
          const a = d.data() || {};
          if (a.name && a.userId) adminNameMap.set(String(a.userId), String(a.name));
          if (a.name && a.email) adminNameMap.set(String(a.email).toLowerCase().trim(), String(a.name));
        });

        const userPatches: Array<{ ref: any; updates: Record<string, any> }> = [];
        const repairedUsersForRanking: Array<Record<string, any> & { id: string }> = [];

        for (const uDoc of userDocs) {
          const u: Record<string, any> & { id: string } = { id: uDoc.id, ...(uDoc.data() || {}) };
          const cleanEmail = String(u.email || '').toLowerCase().trim();
          const ids = new Set([u.id, u.firebaseUid].filter(Boolean).map(String));

          const userSubs = subs.filter(
            (s) =>
              ids.has(String(s.userId || '')) ||
              (cleanEmail && String(s.userEmail || '').toLowerCase().trim() === cleanEmail)
          );
          const approved = userSubs.filter((s) => s.status === 'APPROVED');
          const userPosts = posts.filter((p) => ids.has(String(p.userId || '')));
          const userLedgerNet = Number(
            ledgerTxs
              .filter((tx) => ids.has(String(tx.userId || '')))
              .reduce((sum, tx) => sum + Number(tx.pointsDelta ?? tx.deltaPoints ?? 0), 0)
              .toFixed(2)
          );

          let calcPoints = 0;
          let calcActions = 0;
          let calcReusable = 0;
          let calcBags = 0;
          let calcCo2Min = 0;
          let calcCo2Max = 0;

          for (const s of approved) {
            const isChallengeSub = s.submissionCategory === 'CHALLENGE' || Boolean(s.challengeId);
            const pts = Number(
              s.creditedPoints ??
                s.pointsAwarded ??
                s.calculatedPeerPoints ??
                (isChallengeSub
                  ? s.originalChallengePoints ?? challengePointsMap.get(String(s.challengeId || '')) ?? 15
                  : defaultPersonalPoints)
            );
            const bags = Number(s.bagsCountCredited ?? s.bagsAvoided ?? 1);
            const reusable = Number(
              s.reusableUsesCredited ?? (s.actionType === 'USED_REUSABLE_BAG' ? 1 : 0)
            );
            const co2Min = Number(s.co2eGramsMin ?? s.co2eMinCredited ?? bags * co2MinPerBag);
            const co2Max = Number(s.co2eGramsMax ?? s.co2eMaxCredited ?? bags * co2MaxPerBag);
            calcPoints += pts;
            calcActions += 1;
            calcReusable += reusable;
            calcBags += bags;
            calcCo2Min += co2Min;
            calcCo2Max += co2Max;
          }
          calcPoints = Number(calcPoints.toFixed(2));
          const authoritativePoints = Math.max(calcPoints, userLedgerNet > 0 ? userLedgerNet : 0);

          const updates: Record<string, any> = {};
          if (authoritativePoints > (Number(u.verifiedPoints) || 0)) {
            updates.verifiedPoints = authoritativePoints;
          }
          if (calcActions > (Number(u.verifiedActionsCount) || 0)) {
            updates.verifiedActionsCount = calcActions;
          }
          if (calcReusable > (Number(u.verifiedReusableBagUses) || 0)) {
            updates.verifiedReusableBagUses = calcReusable;
          }
          if (calcBags > (Number(u.verifiedBagsAvoided) || 0)) {
            updates.verifiedBagsAvoided = calcBags;
          }
          if (calcCo2Min > (Number(u.verifiedCo2eAvoidedGramsMin) || 0)) {
            updates.verifiedCo2eAvoidedGramsMin = calcCo2Min;
          }
          if (calcCo2Max > (Number(u.verifiedCo2eAvoidedGramsMax) || 0)) {
            updates.verifiedCo2eAvoidedGramsMax = calcCo2Max;
          }

          if (isGenericMemberName(u.fullName, cleanEmail)) {
            const bestName = [
              userSubs.find((s) => !isGenericMemberName(s.userName, cleanEmail))?.userName,
              userPosts.find((p) => !isGenericMemberName(p.userName, cleanEmail))?.userName,
              adminNameMap.get(u.id),
              cleanEmail ? adminNameMap.get(cleanEmail) : undefined,
            ].find((n) => n && !isGenericMemberName(n, cleanEmail));
            if (bestName) updates.fullName = String(bestName).trim().slice(0, 100);
          }
          if (!u.profileImageUrl && !u.avatarUrl) {
            const postImg = userPosts.find((p) => p.userProfileImageUrl || p.userAvatarUrl);
            if (postImg?.userProfileImageUrl || postImg?.userAvatarUrl) {
              const candidateImg = String(postImg.userProfileImageUrl || postImg.userAvatarUrl);
              if (!candidateImg.startsWith('data:') && candidateImg.length <= 1024) {
                updates.profileImageUrl = candidateImg;
              }
            }
          }
          if (!u.membershipCategory) {
            const postCat = userPosts.find((p) => p.userMembershipCategory)?.userMembershipCategory;
            if (postCat) updates.membershipCategory = postCat;
          }

          if (Object.keys(updates).length > 0) {
            updates.updatedAt = new Date().toISOString();
            userPatches.push({ ref: uDoc.ref, updates });
            repairedUsersForRanking.push({ ...u, ...updates });
          } else {
            repairedUsersForRanking.push(u);
          }
        }

        for (let i = 0; i < userPatches.length; i += 400) {
          const chunk = userPatches.slice(i, i + 400);
          const batch = db.batch();
          for (const patch of chunk) {
            batch.update(patch.ref, patch.updates);
          }
          await batch.commit();
        }

        const computed = computeRankingsPayloadFromCollections({
          users: repairedUsersForRanking,
          challenges,
          submissions: subs,
          registrations: regDocs.map((d) => ({ id: d.id, ...(d.data() || {}) })),
          groups: groupsSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) })),
          impactSettings: impactData,
        });

        const normalized = normalizeRankingsBoardsPayload({
          ...computed,
          source: 'RESTORED',
        });

        const nowMs = Date.now();
        let snapshotRecord: Record<string, any> = JSON.parse(
          JSON.stringify({
            ...normalized,
            contentDigest: computeRankingsContentDigest(normalized),
            computedAtMs: nowMs,
            updatedAt: new Date(nowMs).toISOString(),
          })
        );
        if (Buffer.byteLength(JSON.stringify(snapshotRecord), 'utf8') > 700_000) {
          const compact = (boards: Record<string, any[]>, limitCount: number) =>
            Object.fromEntries(
              Object.entries(boards || {}).map(([cid, list]) => [
                cid,
                Array.isArray(list) ? list.slice(0, limitCount) : [],
              ])
            );
          snapshotRecord = {
            ...snapshotRecord,
            globalLeaderboard: Array.isArray(snapshotRecord.globalLeaderboard)
              ? snapshotRecord.globalLeaderboard.slice(0, 200)
              : [],
            challengeLeaderboards: compact(snapshotRecord.challengeLeaderboards, 50),
            masterChallengeLeaderboards: compact(snapshotRecord.masterChallengeLeaderboards, 50),
            masterGroupScoreboards: compact(snapshotRecord.masterGroupScoreboards, 100),
          };
        }

        await db.collection('settings').doc('rankingsSnapshot').set(snapshotRecord);

        sendJson(res, 200, {
          success: true,
          repairedUsersCount: userPatches.length,
          totalUsersRanked: normalized.globalLeaderboard.length,
          rankings: normalized,
          savedToFirestore: true,
        });
        return;
      }

      sendJson(res, 400, { error: 'Unsupported system health action.' });
      return;
    }

    const payload = await buildSystemHealthPayload({
      role: caller.isTopAdmin ? 'TOP_ADMIN' : 'ADMIN',
    });
    sendJson(res, 200, payload);
  } catch (err: any) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[SystemHealthAPI] Unhandled error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Unable to evaluate system health.' });
  }
}
