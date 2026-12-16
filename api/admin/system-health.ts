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

      if (
        body.action === 'recover-users' ||
        body.action === 'restore-rankings' ||
        body.action === 'restore-system-roster'
      ) {
        if (!db) {
          sendJson(res, 503, { error: 'Firebase Admin SDK credentials are required on the server to restore system data.' });
          return;
        }
        if (body.action === 'recover-users' && !adminAuth) {
          sendJson(res, 503, { error: 'Firebase Admin SDK credentials are required to recover user metadata.' });
          return;
        }

        // 1. Collect all Firebase Auth users if adminAuth is available (holds original immutable creationTime & email)
        const authUsers: AuthUserEvidence[] = [];
        if (adminAuth) {
          let pageToken: string | undefined = undefined;
          let authPages = 0;
          do {
            const listRes: Awaited<ReturnType<typeof adminAuth.listUsers>> | null = await adminAuth
              .listUsers(1000, pageToken)
              .catch(() => null);
            if (!listRes) break;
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
        }

        // 2. Load Firestore collections in full (paginated where unbounded)
        const [
          userDocs,
          subDocs,
          ledgerDocs,
          postDocs,
          challengesSnap,
          prizesSnap,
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
                'submittedAt',
                'createdAt',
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
              .select('userId', 'userName', 'userProfileImageUrl', 'userAvatarUrl', 'userMembershipCategory', 'createdAt'),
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
              'pointsReward',
              'status'
            )
            .limit(500)
            .get(),
          db
            .collection('prizes')
            .select('status')
            .limit(500)
            .get()
            .catch(() => ({ docs: [] })),
          db
            .collection('masterChallengeGroups')
            .select('challengeId', 'groupName', 'status')
            .limit(500)
            .get(),
          fetchPaginatedCollection(
            db
              .collection('masterChallengeRegistrations')
              .select('challengeId', 'userId', 'groupRecordId', 'groupName', 'registeredAt'),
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

        const rawUsers = userDocs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
        const adminsList = adminsSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
        const subs = subDocs.map((d) => ({ id: d.id, ...(d.data() || {}) })) as Array<Record<string, any> & { id: string }>;
        const ledgerTxs = ledgerDocs.map((d) => ({ id: d.id, ...(d.data() || {}) })) as Array<Record<string, any>>;
        const posts = postDocs.map((d) => d.data() || {}) as Array<Record<string, any>>;
        const regs = regDocs.map((d) => ({ id: d.id, ...(d.data() || {}) })) as Array<Record<string, any>>;

        // 3. Recover missing emails & earliest creation timestamps (including registrations as date evidence)
        const subsAndRegsForDateRecovery = [
          ...subs,
          ...regs.map((r) => ({ userId: r.userId, submittedAt: r.registeredAt })),
        ];
        const dateEmailRecovery = recoverUserAccountRecords({
          users: rawUsers,
          authUsers,
          admins: adminsList,
          submissions: subsAndRegsForDateRecovery,
          communityPosts: posts,
        });
        const recoveryPatchByDocId = new Map<string, Record<string, any>>();
        for (const p of dateEmailRecovery.patches) {
          recoveryPatchByDocId.set(p.docId, p.updates);
        }

        const adminNameMap = new Map<string, string>();
        const adminRoleMap = new Map<string, 'TOP_ADMIN' | 'ADMIN'>();
        adminsList.forEach((a: Record<string, any>) => {
          if (a.name && a.userId) adminNameMap.set(String(a.userId), String(a.name));
          if (a.name && a.email) adminNameMap.set(String(a.email).toLowerCase().trim(), String(a.name));
          if (a.status === 'ACTIVE' && (a.role === 'TOP_ADMIN' || a.role === 'ADMIN')) {
            if (a.userId) adminRoleMap.set(String(a.userId), a.role);
            if (a.email) adminRoleMap.set(String(a.email).toLowerCase().trim(), a.role);
          }
        });

        const userPatches: Array<{ ref: any; updates: Record<string, any> }> = [];
        const repairedUsers: Array<Record<string, any> & { id: string }> = [];

        for (let idx = 0; idx < userDocs.length; idx++) {
          const uDoc = userDocs[idx];
          const baseUser: Record<string, any> & { id: string } = { id: uDoc.id, ...(uDoc.data() || {}) };
          const datePatch = recoveryPatchByDocId.get(uDoc.id);
          const mergedUser: Record<string, any> & { id: string } = datePatch
            ? { ...baseUser, ...datePatch }
            : { ...baseUser };

          const cleanEmail = String(mergedUser.email || '').toLowerCase().trim();
          const ids = new Set([mergedUser.id, mergedUser.firebaseUid].filter(Boolean).map(String));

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
            const bags = Number(s.bagsAvoided ?? s.bagsCountCredited ?? 1);
            const reusable = Number(
              s.reusableUsesCredited ?? (s.actionType === 'USED_REUSABLE_BAG' ? 1 : 0)
            );
            const co2Min = bags * co2MinPerBag;
            const co2Max = bags * co2MaxPerBag;
            calcPoints += pts;
            calcActions += 1;
            calcReusable += reusable;
            calcBags += bags;
            calcCo2Min += co2Min;
            calcCo2Max += co2Max;
          }
          calcPoints = Number(calcPoints.toFixed(2));
          const authoritativePoints = Math.max(calcPoints, userLedgerNet > 0 ? userLedgerNet : 0);

          const updates: Record<string, any> = datePatch ? { ...datePatch } : {};
          if (authoritativePoints > (Number(baseUser.verifiedPoints) || 0)) {
            updates.verifiedPoints = authoritativePoints;
          }
          if (calcActions > (Number(baseUser.verifiedActionsCount) || 0)) {
            updates.verifiedActionsCount = calcActions;
          }
          if (calcReusable > (Number(baseUser.verifiedReusableBagUses) || 0)) {
            updates.verifiedReusableBagUses = calcReusable;
          }
          if (calcBags > (Number(baseUser.verifiedBagsAvoided) || 0)) {
            updates.verifiedBagsAvoided = calcBags;
          }
          const resolvedBags =
            updates.verifiedBagsAvoided ??
            (Number(baseUser.verifiedBagsAvoided) > 0
              ? Number(baseUser.verifiedBagsAvoided)
              : updates.verifiedReusableBagUses ??
                (Number(baseUser.verifiedReusableBagUses) > 0
                  ? Number(baseUser.verifiedReusableBagUses)
                  : updates.verifiedActionsCount ?? (Number(baseUser.verifiedActionsCount) || 0)));
          const authoritativeCo2Min = Math.max(0, resolvedBags) * co2MinPerBag;
          const authoritativeCo2Max = Math.max(0, resolvedBags) * co2MaxPerBag;
          if (authoritativeCo2Min !== (Number(baseUser.verifiedCo2eAvoidedGramsMin) || 0)) {
            updates.verifiedCo2eAvoidedGramsMin = authoritativeCo2Min;
          }
          if (authoritativeCo2Max !== (Number(baseUser.verifiedCo2eAvoidedGramsMax) || 0)) {
            updates.verifiedCo2eAvoidedGramsMax = authoritativeCo2Max;
          }

          if (isGenericMemberName(baseUser.fullName, cleanEmail)) {
            const bestName = [
              userSubs.find((s) => !isGenericMemberName(s.userName, cleanEmail))?.userName,
              userPosts.find((p) => !isGenericMemberName(p.userName, cleanEmail))?.userName,
              adminNameMap.get(baseUser.id),
              cleanEmail ? adminNameMap.get(cleanEmail) : undefined,
            ].find((n) => n && !isGenericMemberName(n, cleanEmail));
            if (bestName) updates.fullName = String(bestName).trim().slice(0, 100);
          }
          if (!baseUser.profileImageUrl && !baseUser.avatarUrl) {
            const postImg = userPosts.find((p) => p.userProfileImageUrl || p.userAvatarUrl);
            if (postImg?.userProfileImageUrl || postImg?.userAvatarUrl) {
              const candidateImg = String(postImg.userProfileImageUrl || postImg.userAvatarUrl);
              if (!candidateImg.startsWith('data:') && candidateImg.length <= 1024) {
                updates.profileImageUrl = candidateImg;
              }
            }
          }
          if (!baseUser.membershipCategory) {
            const postCat = userPosts.find((p) => p.userMembershipCategory)?.userMembershipCategory;
            if (postCat) updates.membershipCategory = postCat;
          }
          if (
            !baseUser.role ||
            (baseUser.role !== 'TOP_ADMIN' &&
              baseUser.role !== 'ADMIN' &&
              baseUser.role !== 'REGISTERED_USER')
          ) {
            updates.role =
              adminRoleMap.get(baseUser.id) ||
              (cleanEmail ? adminRoleMap.get(cleanEmail) : undefined) ||
              'REGISTERED_USER';
          }
          if (!baseUser.accountStatus) {
            updates.accountStatus = 'ACTIVE';
          }

          if (Object.keys(updates).length > 0) {
            updates.updatedAt = new Date().toISOString();
            userPatches.push({ ref: uDoc.ref, updates });
            repairedUsers.push({ ...mergedUser, ...updates });
          } else {
            repairedUsers.push(mergedUser);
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

        const subPatches: Array<{ ref: FirebaseFirestore.DocumentReference; updates: Record<string, any> }> = [];
        for (let i = 0; i < subDocs.length; i++) {
          const sDoc = subDocs[i];
          const s = subs[i];
          if (!s || s.status !== 'APPROVED') continue;
          const b = Math.max(0, Number(s.bagsAvoided ?? s.bagsCountCredited ?? 1) || 1);
          const targetCo2Min = b * co2MinPerBag;
          const targetCo2Max = b * co2MaxPerBag;
          if (
            Number(s.co2eGramsMin) !== targetCo2Min ||
            Number(s.co2eGramsMax) !== targetCo2Max ||
            Number(s.co2eMinCredited) !== targetCo2Min ||
            Number(s.co2eMaxCredited) !== targetCo2Max
          ) {
            subs[i] = {
              ...s,
              co2eGramsMin: targetCo2Min,
              co2eGramsMax: targetCo2Max,
              co2eMinCredited: targetCo2Min,
              co2eMaxCredited: targetCo2Max,
            };
            subPatches.push({
              ref: sDoc.ref,
              updates: {
                co2eGramsMin: targetCo2Min,
                co2eGramsMax: targetCo2Max,
                co2eMinCredited: targetCo2Min,
                co2eMaxCredited: targetCo2Max,
              },
            });
          }
        }
        for (let i = 0; i < subPatches.length; i += 400) {
          const chunk = subPatches.slice(i, i + 400);
          const batch = db.batch();
          for (const patch of chunk) {
            batch.update(patch.ref, patch.updates);
          }
          await batch.commit();
        }

        const computed = computeRankingsPayloadFromCollections({
          users: repairedUsers,
          challenges,
          submissions: subs,
          registrations: regs,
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

        const approvedSubs = subs.filter((s) => s.status === 'APPROVED');
        const pendingCount = subs.filter((s) => s.status === 'PENDING').length;
        const rejectedCount = subs.filter((s) => s.status === 'REJECTED').length;
        const bagsFromSubs = approvedSubs.reduce(
          (sum, s) => sum + Number(s.bagsAvoided ?? s.bagsCountCredited ?? 1),
          0
        );
        const bagsFromUsers = repairedUsers.reduce(
          (sum, u) => sum + (Number(u.verifiedBagsAvoided) || 0),
          0
        );
        const totalBagsVerified = Math.max(bagsFromSubs, bagsFromUsers);
        const co2MinSubs = approvedSubs.reduce((sum, s) => {
          const b = Number(s.bagsAvoided ?? s.bagsCountCredited ?? 1);
          return sum + Math.max(0, b) * co2MinPerBag;
        }, 0);
        const co2MinUsers = repairedUsers.reduce((sum, u) => {
          const b = Math.max(
            0,
            Number(u.verifiedBagsAvoided) || Number(u.verifiedReusableBagUses) || Number(u.verifiedActionsCount) || 0
          );
          return sum + b * co2MinPerBag;
        }, 0);
        const co2MaxSubs = approvedSubs.reduce((sum, s) => {
          const b = Number(s.bagsAvoided ?? s.bagsCountCredited ?? 1);
          return sum + Math.max(0, b) * co2MaxPerBag;
        }, 0);
        const co2MaxUsers = repairedUsers.reduce((sum, u) => {
          const b = Math.max(
            0,
            Number(u.verifiedBagsAvoided) || Number(u.verifiedReusableBagUses) || Number(u.verifiedActionsCount) || 0
          );
          return sum + b * co2MaxPerBag;
        }, 0);
        const totalCo2MinGrams = Math.max(co2MinSubs, co2MinUsers, totalBagsVerified * co2MinPerBag);
        const totalCo2MaxGrams = Math.max(co2MaxSubs, co2MaxUsers, totalBagsVerified * co2MaxPerBag, totalCo2MinGrams);

        const systemStats = {
          registeredUsersCount: repairedUsers.length,
          pendingSubmissionsCount: pendingCount,
          approvedSubmissionsCount: approvedSubs.length,
          rejectedSubmissionsCount: rejectedCount,
          totalVerifiedActions: Math.max(
            approvedSubs.length,
            repairedUsers.reduce((sum, u) => sum + (Number(u.verifiedActionsCount) || 0), 0)
          ),
          totalVerifiedBagsAvoided: Math.max(bagsFromSubs, bagsFromUsers),
          totalCo2eAvoidedKgMin: Number((totalCo2MinGrams / 1000).toFixed(3)),
          totalCo2eAvoidedKgMax: Number((totalCo2MaxGrams / 1000).toFixed(3)),
          activeChallengesCount: challenges.filter((c: Record<string, any>) => c.status === 'ACTIVE').length,
          activePrizesCount: prizesSnap.docs.filter((d) => (d.data() || {}).status === 'ACTIVE').length,
        };

        sendJson(res, 200, {
          success: true,
          updatedCount: userPatches.length,
          repairedUsersCount: userPatches.length,
          emailsRecoveredCount: dateEmailRecovery.emailsRecoveredCount,
          datesRecoveredCount: dateEmailRecovery.datesRecoveredCount,
          recoveredUsers: repairedUsers,
          users: repairedUsers,
          stats: systemStats,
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
