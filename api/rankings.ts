import {
  getAdminFirestore,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
} from './_lib/firebaseAdmin.js';
import {
  allowMethods,
  authenticateRequest,
  sendJson,
  type ApiRequest,
  type ApiResponse,
} from './_lib/notificationAuth.js';

const RANKINGS_CACHE_TTL_MS = 10 * 60 * 1000;
const RANKINGS_FRESH_COOLDOWN_MS = 60_000;
const RANKINGS_ADMIN_FRESH_COOLDOWN_MS = 15_000;
const RANKINGS_SNAPSHOT_DOC_ID = 'rankingsSnapshot';
const MAX_SNAPSHOT_BYTES = 700_000;
const PAGE_BATCH_SIZE = 1000;
const MAX_USER_DOCS_SCAN = 3000;
const MAX_SUBMISSION_DOCS_SCAN = 4500;
const MAX_REG_DOCS_SCAN = 3000;

let cachedRankingsPayload: Record<string, unknown> | null = null;
let cachedRankingsExpiresAt = 0;
let cachedRankingsComputedAt = 0;
let cachedRankingsOrigin: 'COMPUTED' | 'SNAPSHOT' | null = null;
let inFlightRankingsPromise: Promise<Record<string, unknown>> | null = null;

function isMasterChallengeDoc(data: Record<string, any>): boolean {
  return data?.isMasterChallenge === true || data?.challengeType === 'MASTER';
}

function classifyAdminFirestoreError(err: unknown): 'QUOTA_EXCEEDED' | 'UNAVAILABLE' | 'UNKNOWN' {
  const rawCode = (err as any)?.code;
  const codeStr = String(rawCode || '').toLowerCase().trim();
  const msg = String((err as any)?.message || err || '').toLowerCase();

  if (
    rawCode === 8 ||
    codeStr === '8' ||
    codeStr === 'resource-exhausted' ||
    codeStr === 'firestore/resource-exhausted' ||
    msg.includes('resource_exhausted') ||
    msg.includes('resource-exhausted') ||
    msg.includes('quota limit exceeded') ||
    msg.includes('quota exceeded')
  ) {
    return 'QUOTA_EXCEEDED';
  }

  if (
    (err instanceof Error && err.message === 'UNAVAILABLE') ||
    rawCode === 14 ||
    rawCode === 4 ||
    codeStr === '14' ||
    codeStr === '4' ||
    codeStr === 'unavailable' ||
    codeStr === 'deadline-exceeded' ||
    msg.includes('unavailable') ||
    msg.includes('deadline exceeded') ||
    msg.includes('could not load the default credentials')
  ) {
    return 'UNAVAILABLE';
  }

  return 'UNKNOWN';
}

function sendCachedRankingsJson(
  res: ApiResponse,
  payload: Record<string, unknown>,
  bypassCdnCache: boolean,
  staleMeta?: {
    stale: true;
    staleReason: 'QUOTA_EXCEEDED' | 'UNAVAILABLE' | 'SNAPSHOT';
    snapshotSavedAt?: string;
  }
): void {
  const responseBody = staleMeta
    ? {
        ...payload,
        stale: true,
        staleReason: staleMeta.staleReason,
        ...(staleMeta.snapshotSavedAt ? { snapshotSavedAt: staleMeta.snapshotSavedAt } : {}),
      }
    : payload;

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader(
    'Cache-Control',
    bypassCdnCache || staleMeta
      ? 'no-store'
      : 'public, max-age=60, s-maxage=120, stale-while-revalidate=86400'
  );
  if (staleMeta) {
    res.setHeader('X-Rankings-Stale', '1');
  }
  res.end(JSON.stringify(responseBody));
}

async function isVerifiedAdminRequest(req: ApiRequest): Promise<boolean> {
  const authHeader = req.headers?.authorization;
  if (!authHeader) return false;
  try {
    const caller = await authenticateRequest(req);
    return caller.isAdmin || caller.isTopAdmin;
  } catch {
    return false;
  }
}

async function fetchBoundedCollectionPages(
  baseQuery: { startAfter: (doc: any) => any; limit: (n: number) => { get: () => Promise<{ empty: boolean; docs: any[] }> } },
  maxDocs: number
): Promise<Array<{ id: string; data: () => Record<string, any> | undefined }>> {
  const docs: Array<{ id: string; data: () => Record<string, any> | undefined }> = [];
  let cursor: any = null;

  while (docs.length < maxDocs) {
    const remaining = maxDocs - docs.length;
    const batchLimit = Math.min(PAGE_BATCH_SIZE, remaining);
    const limitedQuery: { get: () => Promise<{ empty: boolean; docs: any[] }> } = cursor
      ? baseQuery.startAfter(cursor).limit(batchLimit)
      : baseQuery.limit(batchLimit);
    const snap = await limitedQuery.get();
    if (snap.empty) break;
    docs.push(...snap.docs);
    if (snap.docs.length < batchLimit) break;
    cursor = snap.docs[snap.docs.length - 1];
  }

  return docs;
}

async function readPersistentRankingsSnapshot(
  db: NonNullable<ReturnType<typeof getAdminFirestore>>
): Promise<{ payload: Record<string, unknown>; computedAtMs: number } | null> {
  const snap = await db.collection('settings').doc(RANKINGS_SNAPSHOT_DOC_ID).get();
  if (!snap.exists) return null;
  const data = snap.data() as Record<string, any> | undefined;
  if (!data || !Array.isArray(data.globalLeaderboard)) return null;
  const computedAtMs =
    typeof data.computedAtMs === 'number' && Number.isFinite(data.computedAtMs)
      ? data.computedAtMs
      : Date.parse(String(data.generatedAt || '')) || 0;
  if (!computedAtMs) return null;

  return {
    computedAtMs,
    payload: {
      globalLeaderboard: data.globalLeaderboard,
      challengeLeaderboards: data.challengeLeaderboards || {},
      masterChallengeLeaderboards: data.masterChallengeLeaderboards || {},
      participantCounts: data.participantCounts || {},
      generatedAt: data.generatedAt || new Date(computedAtMs).toISOString(),
    },
  };
}

function compactSnapshotBoards(
  boards: Record<string, any[]>,
  maxEntriesPerChallenge: number
): Record<string, any[]> {
  const next: Record<string, any[]> = {};
  for (const [cid, list] of Object.entries(boards || {})) {
    next[cid] = Array.isArray(list) ? list.slice(0, maxEntriesPerChallenge) : [];
  }
  return next;
}

async function writePersistentRankingsSnapshot(
  db: NonNullable<ReturnType<typeof getAdminFirestore>>,
  payload: Record<string, unknown>,
  computedAtMs: number
): Promise<void> {
  try {
    let record: Record<string, any> = {
      ...payload,
      computedAtMs,
      updatedAt: new Date(computedAtMs).toISOString(),
    };
    let serializedBytes = Buffer.byteLength(JSON.stringify(record), 'utf8');
    if (serializedBytes > MAX_SNAPSHOT_BYTES) {
      record = {
        ...record,
        globalLeaderboard: Array.isArray(record.globalLeaderboard)
          ? record.globalLeaderboard.slice(0, 200)
          : [],
        challengeLeaderboards: compactSnapshotBoards(record.challengeLeaderboards, 50),
        masterChallengeLeaderboards: compactSnapshotBoards(record.masterChallengeLeaderboards, 50),
      };
      serializedBytes = Buffer.byteLength(JSON.stringify(record), 'utf8');
      if (serializedBytes > MAX_SNAPSHOT_BYTES) {
        console.warn(`[RankingsAPI] Snapshot skipped: payload size (${serializedBytes} bytes) exceeds ${MAX_SNAPSHOT_BYTES}.`);
        return;
      }
    }
    await db.collection('settings').doc(RANKINGS_SNAPSHOT_DOC_ID).set(record);
  } catch (err) {
    console.warn('[RankingsAPI] Snapshot write note:', sanitizeServerErrorReason(err));
  }
}

async function computeRankingsPayload(): Promise<Record<string, unknown>> {
  const db = getAdminFirestore();
  if (!db || !hasServiceAccountCredentials()) {
    throw new Error('UNAVAILABLE');
  }

  // Optimized 4-query projection scan with bounded pagination (never silently drops >1000/1500 records)
  const [userDocs, challengesSnap, challengeSubDocs, masterRegDocs] = await Promise.all([
    fetchBoundedCollectionPages(
      db
        .collection('users')
        .select(
          'fullName',
          'verifiedPoints',
          'verifiedActionsCount',
          'verifiedBagsAvoided',
          'profileImageUrl',
          'avatarUrl',
          'bio',
          'membershipCategory',
          'firebaseUid'
        ),
      MAX_USER_DOCS_SCAN
    ),
    db
      .collection('challenges')
      .select('isMasterChallenge', 'challengeType')
      .limit(300)
      .get(),
    fetchBoundedCollectionPages(
      db
        .collection('submissions')
        .where('challengeId', '>', '')
        .select(
          'challengeId',
          'userId',
          'status',
          'creditedPoints',
          'pointsAwarded',
          'bagsCountCredited',
          'bagsAvoided',
          'actionCredited',
          'userName',
          'userProfileImageUrl',
          'masterGroupId',
          'masterGroupName'
        ),
      MAX_SUBMISSION_DOCS_SCAN
    ),
    fetchBoundedCollectionPages(
      db
        .collection('masterChallengeRegistrations')
        .select('challengeId', 'userId', 'groupRecordId', 'groupName'),
      MAX_REG_DOCS_SCAN
    ),
  ]);

  const userByAnyId = new Map<string, { id: string; data: Record<string, any> }>();
  const userRecords: Array<{ id: string; data: Record<string, any> }> = [];
  userDocs.forEach((d) => {
    const data = (d.data() || {}) as Record<string, any>;
    const record = { id: d.id, data };
    userRecords.push(record);
    userByAnyId.set(d.id, record);
    if (data.firebaseUid) {
      userByAnyId.set(String(data.firebaseUid), record);
    }
  });

  const globalLeaderboard = userRecords
    .filter(({ data }) => (Number(data.verifiedPoints) || 0) > 0 || (Number(data.verifiedActionsCount) || 0) > 0)
    .sort(
      (a, b) =>
        (Number(b.data.verifiedPoints) || 0) - (Number(a.data.verifiedPoints) || 0) ||
        (Number(b.data.verifiedActionsCount) || 0) - (Number(a.data.verifiedActionsCount) || 0)
    )
    .map(({ id, data }, idx) => ({
      userId: id,
      userName: String(data.fullName || 'Movement Member'),
      position: idx + 1,
      verifiedPoints: Number(data.verifiedPoints) || 0,
      verifiedActionsCount: Number(data.verifiedActionsCount) || 0,
      verifiedBagsAvoided: Number(data.verifiedBagsAvoided) || 0,
      profileImageUrl: data.profileImageUrl || data.avatarUrl,
      bio: data.bio || '',
      membershipCategory: data.membershipCategory,
    }));

  const challenges = challengesSnap.docs.map((d) => ({
    id: d.id,
    ...(d.data() as Record<string, any>),
  }));

  const masterChallengesById = new Set<string>();
  const challengeLeaderboards: Record<string, any[]> = {};
  const masterChallengeLeaderboards: Record<string, any[]> = {};
  const participantSets = new Map<string, Set<string>>();

  challenges.forEach((c) => {
    participantSets.set(c.id, new Set<string>());
    if (isMasterChallengeDoc(c)) {
      masterChallengesById.add(c.id);
      masterChallengeLeaderboards[c.id] = [];
    } else {
      challengeLeaderboards[c.id] = [];
    }
  });

  const masterRegLookup = new Map<string, { groupRecordId?: string; groupName?: string }>();
  masterRegDocs.forEach((d) => {
    const reg = (d.data() || {}) as Record<string, any>;
    const cid = String(reg.challengeId || '').trim();
    const rawUid = String(reg.userId || '').trim();
    if (!cid || !rawUid) return;
    const canonicalUserId = userByAnyId.get(rawUid)?.id || rawUid;
    if (!participantSets.has(cid)) participantSets.set(cid, new Set<string>());
    participantSets.get(cid)!.add(canonicalUserId);
    masterRegLookup.set(`${cid}::${canonicalUserId}`, {
      groupRecordId: reg.groupRecordId ? String(reg.groupRecordId) : undefined,
      groupName: reg.groupName ? String(reg.groupName) : undefined,
    });
  });

  const groupedScores = new Map<string, Map<string, any>>();

  challengeSubDocs.forEach((d) => {
    const sub = (d.data() || {}) as Record<string, any>;
    const cid = String(sub.challengeId || '').trim();
    const rawUid = String(sub.userId || '').trim();
    if (!cid || !rawUid) return;
    const canonicalUser = userByAnyId.get(rawUid);
    const canonicalUid = canonicalUser?.id || rawUid;

    if (!participantSets.has(cid)) participantSets.set(cid, new Set<string>());
    if (sub.status !== 'REJECTED') {
      participantSets.get(cid)!.add(canonicalUid);
    }

    if (sub.status !== 'APPROVED') return;

    const pts = Number(sub.creditedPoints ?? sub.pointsAwarded ?? 0);
    const bags = Number(sub.bagsCountCredited ?? sub.bagsAvoided ?? 0);
    if (pts <= 0 && (sub.actionCredited ?? 1) <= 0) return;

    if (!groupedScores.has(cid)) groupedScores.set(cid, new Map<string, any>());
    const byUser = groupedScores.get(cid)!;
    const regMeta = masterRegLookup.get(`${cid}::${canonicalUid}`);
    const groupName = sub.masterGroupName || regMeta?.groupName;
    const groupId = sub.masterGroupId || regMeta?.groupRecordId;

    const existing = byUser.get(canonicalUid);
    if (existing) {
      existing.challengePoints = Number((existing.challengePoints + pts).toFixed(2));
      existing.approvedActionsCount += 1;
      existing.bagsAvoided += bags;
      if (!existing.masterGroupName && groupName) {
        existing.masterGroupName = groupName;
        existing.masterGroupId = groupId;
      }
    } else {
      const uData = canonicalUser?.data || {};
      byUser.set(canonicalUid, {
        userId: canonicalUid,
        userName: String(uData.fullName || sub.userName || 'Movement Member'),
        position: 0,
        challengeId: cid,
        challengePoints: Number(pts.toFixed(2)),
        approvedActionsCount: 1,
        bagsAvoided: bags,
        profileImageUrl:
          uData.profileImageUrl ||
          uData.avatarUrl ||
          sub.userProfileImageUrl,
        bio: uData.bio || '',
        membershipCategory: uData.membershipCategory,
        ...(groupId ? { masterGroupId: groupId } : {}),
        ...(groupName ? { masterGroupName: groupName } : {}),
      });
    }
  });

  groupedScores.forEach((byUser, cid) => {
    const sorted = Array.from(byUser.values())
      .filter((entry) => entry.challengePoints > 0 || entry.approvedActionsCount > 0)
      .sort(
        (a, b) =>
          b.challengePoints - a.challengePoints ||
          b.approvedActionsCount - a.approvedActionsCount ||
          b.bagsAvoided - a.bagsAvoided
      )
      .map((entry, idx) => ({ ...entry, position: idx + 1 }));

    if (masterChallengesById.has(cid)) {
      masterChallengeLeaderboards[cid] = sorted;
    } else {
      challengeLeaderboards[cid] = sorted;
    }
  });

  const participantCounts: Record<string, number> = {};
  participantSets.forEach((set, cid) => {
    participantCounts[cid] = set.size;
  });

  return {
    globalLeaderboard,
    challengeLeaderboards,
    masterChallengeLeaderboards,
    participantCounts,
    generatedAt: new Date().toISOString(),
  };
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['GET'])) return;

  try {
    const db = getAdminFirestore();
    if (!db || !hasServiceAccountCredentials()) {
      sendJson(res, 503, { error: 'Rankings service is temporarily unavailable.', code: 'UNAVAILABLE' });
      return;
    }

    const requestUrl = new URL(req.url || '/api/rankings', 'http://localhost');
    const forceFresh = requestUrl.searchParams.get('fresh') === '1';
    const now = Date.now();

    if (cachedRankingsPayload) {
      if (!forceFresh && cachedRankingsExpiresAt > now) {
        sendCachedRankingsJson(res, cachedRankingsPayload, false);
        return;
      }
      if (forceFresh && now - cachedRankingsComputedAt < RANKINGS_FRESH_COOLDOWN_MS) {
        const allowAdminBypass =
          now - cachedRankingsComputedAt >= RANKINGS_ADMIN_FRESH_COOLDOWN_MS &&
          (await isVerifiedAdminRequest(req));
        if (!allowAdminBypass) {
          sendCachedRankingsJson(res, cachedRankingsPayload, true);
          return;
        }
      }
    }

    // Cold serverless instances read the single materialized snapshot doc first (1 read vs full scan)
    if (!cachedRankingsPayload || (forceFresh && now - cachedRankingsComputedAt >= RANKINGS_ADMIN_FRESH_COOLDOWN_MS)) {
      const snapshot = await readPersistentRankingsSnapshot(db);
      if (snapshot) {
        const ageMs = now - snapshot.computedAtMs;
        const canServeSnapshot = !forceFresh
          ? ageMs < RANKINGS_CACHE_TTL_MS
          : ageMs < RANKINGS_FRESH_COOLDOWN_MS &&
            !(ageMs >= RANKINGS_ADMIN_FRESH_COOLDOWN_MS && (await isVerifiedAdminRequest(req)));

        cachedRankingsPayload = snapshot.payload;
        cachedRankingsComputedAt = snapshot.computedAtMs;
        cachedRankingsExpiresAt = snapshot.computedAtMs + RANKINGS_CACHE_TTL_MS;
        cachedRankingsOrigin = 'SNAPSHOT';

        if (canServeSnapshot) {
          sendCachedRankingsJson(res, snapshot.payload, forceFresh);
          return;
        }
      }
    }

    if (!inFlightRankingsPromise) {
      const promise = computeRankingsPayload()
        .then(async (payload) => {
          const finishedAt = Date.now();
          cachedRankingsPayload = payload;
          cachedRankingsComputedAt = finishedAt;
          cachedRankingsExpiresAt = finishedAt + RANKINGS_CACHE_TTL_MS;
          cachedRankingsOrigin = 'COMPUTED';
          await writePersistentRankingsSnapshot(db, payload, finishedAt);
          return payload;
        })
        .finally(() => {
          if (inFlightRankingsPromise === promise) {
            inFlightRankingsPromise = null;
          }
        });
      inFlightRankingsPromise = promise;
    }

    const payload = await inFlightRankingsPromise;
    sendCachedRankingsJson(res, payload, forceFresh);
  } catch (err: any) {
    const kind = classifyAdminFirestoreError(err);
    const reason = sanitizeServerErrorReason(err);
    if (cachedRankingsPayload) {
      console.warn(`[RankingsAPI] Serving stale ${cachedRankingsOrigin || 'CACHED'} rankings (${kind}):`, reason);
      sendCachedRankingsJson(res, cachedRankingsPayload, true, {
        stale: true,
        staleReason: kind === 'UNKNOWN' ? 'SNAPSHOT' : kind,
        ...(cachedRankingsComputedAt > 0
          ? { snapshotSavedAt: new Date(cachedRankingsComputedAt).toISOString() }
          : {}),
      });
      return;
    }
    if (kind === 'QUOTA_EXCEEDED' || kind === 'UNAVAILABLE') {
      console.warn(`[RankingsAPI] Firestore ${kind}:`, reason);
      sendJson(res, 503, {
        error:
          kind === 'QUOTA_EXCEEDED'
            ? 'Rankings service is temporarily unavailable due to database capacity limits.'
            : 'Rankings service is temporarily unavailable.',
        code: kind,
      });
      return;
    }
    console.warn('[RankingsAPI] Unexpected Error:', reason);
    sendJson(res, 500, {
      error: 'Unable to compute movement rankings.',
      code: String(err?.code || 'INTERNAL_ERROR').slice(0, 64),
    });
  }
}
