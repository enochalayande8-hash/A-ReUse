import { createHash } from 'node:crypto';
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

import {
  assignCompetitionRanks,
  normalizeComparableScore,
  normalizeRankingsBoardsPayload,
} from './_lib/rankingTieUtils.js';

export const RANKINGS_CACHE_TTL_MS = 30 * 60 * 1000;
export const RANKINGS_FRESH_COOLDOWN_MS = 5 * 60 * 1000;
export const RANKINGS_ADMIN_FRESH_COOLDOWN_MS = 2 * 60 * 1000;
export const RANKINGS_AUTO_FRESH_COOLDOWN_MS = 10 * 60 * 1000;
const RANKINGS_SNAPSHOT_DOC_ID = 'rankingsSnapshot';
const MAX_SNAPSHOT_BYTES = 700_000;
const PAGE_BATCH_SIZE = 1000;
const MAX_USER_DOCS_SCAN = 3000;
const MAX_SUBMISSION_DOCS_SCAN = 6000;
const MAX_REG_DOCS_SCAN = 3000;

let cachedRankingsPayload: Record<string, unknown> | null = null;
let cachedRankingsExpiresAt = 0;
let cachedRankingsComputedAt = 0;
let cachedRankingsOrigin: 'COMPUTED' | 'SNAPSHOT' | null = null;
let cachedSnapshotDigest: string | null = null;
let cachedSnapshotSavedAtMs = 0;
let inFlightRankingsPromise: Promise<Record<string, unknown>> | null = null;

export const RANKINGS_SNAPSHOT_HEARTBEAT_MS = 15 * 60 * 1000;

export function computeRankingsContentDigest(payload: Record<string, unknown>): string {
  const stableBody = {
    globalLeaderboard: payload.globalLeaderboard ?? [],
    challengeLeaderboards: payload.challengeLeaderboards ?? {},
    masterChallengeLeaderboards: payload.masterChallengeLeaderboards ?? {},
    masterGroupScoreboards: payload.masterGroupScoreboards ?? {},
    participantCounts: payload.participantCounts ?? {},
  };
  return createHash('sha256').update(JSON.stringify(stableBody)).digest('hex');
}

export function decideSnapshotWriteAction(params: {
  nextDigest: string;
  previousDigest: string | null;
  nowMs: number;
  lastSavedAtMs: number;
  heartbeatIntervalMs?: number;
}): 'SKIP' | 'TOUCH_META' | 'FULL_WRITE' {
  const {
    nextDigest,
    previousDigest,
    nowMs,
    lastSavedAtMs,
    heartbeatIntervalMs = RANKINGS_SNAPSHOT_HEARTBEAT_MS,
  } = params;
  if (previousDigest && nextDigest === previousDigest) {
    if (lastSavedAtMs > 0 && nowMs - lastSavedAtMs < heartbeatIntervalMs) {
      return 'SKIP';
    }
    return 'TOUCH_META';
  }
  return 'FULL_WRITE';
}

export function canServeRankingsWithinCooldown(params: {
  ageMs: number;
  forceFresh: boolean;
  isAdminCaller?: boolean;
  manualBypass?: boolean;
}): boolean {
  const { ageMs, forceFresh, isAdminCaller = false, manualBypass = true } = params;
  if (!Number.isFinite(ageMs) || ageMs < 0) return false;
  if (!forceFresh) {
    return ageMs < RANKINGS_CACHE_TTL_MS;
  }
  if (!manualBypass) {
    return ageMs < RANKINGS_AUTO_FRESH_COOLDOWN_MS;
  }
  const threshold = isAdminCaller
    ? RANKINGS_ADMIN_FRESH_COOLDOWN_MS
    : RANKINGS_FRESH_COOLDOWN_MS;
  return ageMs < threshold;
}

function isMasterChallengeDoc(data: Record<string, any>): boolean {
  if (!data) return false;
  if (data.challengeType === 'MASTER_CHILD' || data.parentMasterChallengeId) return false;
  return data.isMasterChallenge === true || data.challengeType === 'MASTER';
}

function sanitizeRankingAvatarUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.length > 1024) return undefined;
  return trimmed;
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
  sourceHeader: 'MEMORY' | 'SNAPSHOT' | 'COMPUTED' = 'MEMORY',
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
  res.setHeader('X-Rankings-Source', sourceHeader);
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
): Promise<{ payload: Record<string, unknown>; computedAtMs: number; contentDigest: string } | null> {
  const snap = await db.collection('settings').doc(RANKINGS_SNAPSHOT_DOC_ID).get();
  if (!snap.exists) return null;
  const data = snap.data() as Record<string, any> | undefined;
  if (!data || !Array.isArray(data.globalLeaderboard)) return null;
  const computedAtMs =
    typeof data.computedAtMs === 'number' && Number.isFinite(data.computedAtMs)
      ? data.computedAtMs
      : Date.parse(String(data.generatedAt || '')) || 0;
  if (!computedAtMs) return null;

  const payload: Record<string, unknown> = normalizeRankingsBoardsPayload({
    globalLeaderboard: data.globalLeaderboard,
    challengeLeaderboards: data.challengeLeaderboards || {},
    masterChallengeLeaderboards: data.masterChallengeLeaderboards || {},
    masterGroupScoreboards: data.masterGroupScoreboards || {},
    participantCounts: data.participantCounts || {},
    generatedAt: data.generatedAt || new Date(computedAtMs).toISOString(),
  });
  const contentDigest =
    typeof data.contentDigest === 'string' && data.contentDigest
      ? data.contentDigest
      : computeRankingsContentDigest(payload);
  cachedSnapshotDigest = contentDigest;
  cachedSnapshotSavedAtMs = computedAtMs;

  return {
    computedAtMs,
    payload,
    contentDigest,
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
    const snapshotRef = db.collection('settings').doc(RANKINGS_SNAPSHOT_DOC_ID);
    const nextDigest = computeRankingsContentDigest(payload);

    if (!cachedSnapshotDigest) {
      const existingMeta = await db
        .collection('settings')
        .where('__name__', '==', RANKINGS_SNAPSHOT_DOC_ID)
        .select('contentDigest', 'computedAtMs')
        .limit(1)
        .get()
        .catch(() => null);
      const docData = existingMeta?.docs?.[0]?.data() as Record<string, any> | undefined;
      if (docData?.contentDigest) {
        cachedSnapshotDigest = String(docData.contentDigest);
        cachedSnapshotSavedAtMs = Number(docData.computedAtMs || 0);
      }
    }

    const action = decideSnapshotWriteAction({
      nextDigest,
      previousDigest: cachedSnapshotDigest,
      nowMs: computedAtMs,
      lastSavedAtMs: cachedSnapshotSavedAtMs,
    });

    if (action === 'SKIP') {
      return;
    }

    if (action === 'TOUCH_META') {
      await snapshotRef.update({
        computedAtMs,
        updatedAt: new Date(computedAtMs).toISOString(),
      });
      cachedSnapshotSavedAtMs = computedAtMs;
      return;
    }

    let record: Record<string, any> = {
      ...payload,
      contentDigest: nextDigest,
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
        masterGroupScoreboards: compactSnapshotBoards(record.masterGroupScoreboards, 100),
      };
      serializedBytes = Buffer.byteLength(JSON.stringify(record), 'utf8');
      if (serializedBytes > MAX_SNAPSHOT_BYTES) {
        console.warn(`[RankingsAPI] Snapshot skipped: payload size (${serializedBytes} bytes) exceeds ${MAX_SNAPSHOT_BYTES}.`);
        return;
      }
    }
    await snapshotRef.set(record);
    cachedSnapshotDigest = nextDigest;
    cachedSnapshotSavedAtMs = computedAtMs;
  } catch (err) {
    console.warn('[RankingsAPI] Snapshot write note:', sanitizeServerErrorReason(err));
  }
}

async function computeRankingsPayload(): Promise<Record<string, unknown>> {
  const db = getAdminFirestore();
  if (!db || !hasServiceAccountCredentials()) {
    throw new Error('UNAVAILABLE');
  }

  // Optimized projection scan with bounded pagination across ALL submissions (challenge + personal)
  const [userDocs, challengesSnap, allSubDocs, masterRegDocs, masterGroupsSnap, impactSnap] =
    await Promise.all([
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
        .select(
          'isMasterChallenge',
          'challengeType',
          'parentMasterChallengeId',
          'masterChallengeId',
          'pointsReward'
        )
        .limit(500)
        .get(),
      fetchBoundedCollectionPages(
        db
          .collection('submissions')
          .select(
            'submissionCategory',
            'challengeId',
            'userId',
            'status',
            'creditedPoints',
            'pointsAwarded',
            'calculatedPeerPoints',
            'originalChallengePoints',
            'bagsCountCredited',
            'bagsAvoided',
            'actionCredited',
            'userName',
            'userProfileImageUrl',
            'userMembershipCategory',
            'masterContainerId',
            'parentMasterChallengeId',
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
      db
        .collection('masterChallengeGroups')
        .select('challengeId', 'groupName', 'status')
        .limit(500)
        .get(),
      db.collection('settings').doc('impactSettings').get().catch(() => null),
    ]);

  const totalDocsRead =
    userDocs.length +
    challengesSnap.docs.length +
    allSubDocs.length +
    masterRegDocs.length +
    masterGroupsSnap.docs.length +
    1;
  console.info(
    `[RankingsAPI] Computed full rankings scan: users=${userDocs.length}, challenges=${challengesSnap.docs.length}, submissions=${allSubDocs.length}, registrations=${masterRegDocs.length}, groups=${masterGroupsSnap.docs.length}, totalDocsRead=${totalDocsRead}`
  );

  return computeRankingsPayloadFromCollections({
    users: userDocs.map((d) => ({ id: d.id, ...(d.data() || {}) })),
    challenges: challengesSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) })),
    submissions: allSubDocs.map((d) => ({ id: d.id, ...(d.data() || {}) })),
    registrations: masterRegDocs.map((d) => ({ id: d.id, ...(d.data() || {}) })),
    groups: masterGroupsSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) })),
    impactSettings: (impactSnap?.exists ? impactSnap.data() : undefined) as
      | { pointsPerApprovedAction?: number }
      | undefined,
  });
}

export function computeRankingsPayloadFromCollections(input: {
  users: Array<Record<string, any> & { id: string }>;
  challenges: Array<Record<string, any> & { id: string }>;
  submissions: Array<Record<string, any> & { id?: string }>;
  registrations: Array<Record<string, any> & { id?: string }>;
  groups: Array<Record<string, any> & { id: string }>;
  impactSettings?: { pointsPerApprovedAction?: number };
}) {
  const defaultPersonalPoints = Number(input.impactSettings?.pointsPerApprovedAction) || 10;
  const userByAnyId = new Map<string, { id: string; data: Record<string, any> }>();
  const userRecords: Array<{ id: string; data: Record<string, any> }> = [];
  input.users.forEach((data) => {
    const record = { id: data.id, data };
    userRecords.push(record);
    userByAnyId.set(data.id, record);
    if (data.firebaseUid) {
      userByAnyId.set(String(data.firebaseUid), record);
    }
  });

  const challenges: Array<Record<string, any> & { id: string }> = input.challenges;
  const challengePointsById = new Map<string, number>();
  challenges.forEach((c) => {
    challengePointsById.set(c.id, Number(c.pointsReward) || 15);
  });

  const masterChallengesById = new Set<string>();
  const childToContainerId = new Map<string, string>();
  const challengeLeaderboards: Record<string, any[]> = {};
  const masterChallengeLeaderboards: Record<string, any[]> = {};
  const masterGroupScoreboards: Record<string, any[]> = {};
  const participantSets = new Map<string, Set<string>>();

  challenges.forEach((c) => {
    participantSets.set(c.id, new Set<string>());
    if (isMasterChallengeDoc(c)) {
      masterChallengesById.add(c.id);
      masterChallengeLeaderboards[c.id] = [];
      masterGroupScoreboards[c.id] = [];
    } else {
      challengeLeaderboards[c.id] = [];
      const parentId = String(c.parentMasterChallengeId || c.masterChallengeId || '').trim();
      if (parentId) {
        childToContainerId.set(c.id, parentId);
      }
    }
  });

  // Track group metadata & distinct registered members per Master Challenge container
  const groupAggregateByContainer = new Map<
    string,
    Map<
      string,
      {
        groupRecordId: string;
        groupName: string;
        status: 'ACTIVE' | 'INACTIVE';
        totalPoints: number;
        approvedSubmissionsCount: number;
        bagsAvoided: number;
        memberIds: Set<string>;
      }
    >
  >();

  const ensureGroupAgg = (
    containerId: string,
    groupRecordId: string,
    groupName: string,
    status: 'ACTIVE' | 'INACTIVE' = 'ACTIVE'
  ) => {
    if (!groupAggregateByContainer.has(containerId)) {
      groupAggregateByContainer.set(containerId, new Map());
    }
    const byGroup = groupAggregateByContainer.get(containerId)!;
    let entry = byGroup.get(groupRecordId);
    if (!entry) {
      entry = {
        groupRecordId,
        groupName: groupName || 'Registered Group',
        status,
        totalPoints: 0,
        approvedSubmissionsCount: 0,
        bagsAvoided: 0,
        memberIds: new Set<string>(),
      };
      byGroup.set(groupRecordId, entry);
    }
    return entry;
  };

  input.groups.forEach((g) => {
    const containerId = String(g.challengeId || '').trim();
    if (!containerId) return;
    masterChallengesById.add(containerId);
    if (!masterChallengeLeaderboards[containerId]) masterChallengeLeaderboards[containerId] = [];
    ensureGroupAgg(
      containerId,
      g.id,
      String(g.groupName || 'Registered Group'),
      g.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE'
    );
  });

  const masterRegLookup = new Map<string, { groupRecordId?: string; groupName?: string }>();
  input.registrations.forEach((reg) => {
    const cid = String(reg.challengeId || '').trim();
    const rawUid = String(reg.userId || '').trim();
    if (!cid || !rawUid) return;
    const canonicalUserId = userByAnyId.get(rawUid)?.id || rawUid;
    if (!participantSets.has(cid)) participantSets.set(cid, new Set<string>());
    participantSets.get(cid)!.add(canonicalUserId);
    const groupRecordId = reg.groupRecordId ? String(reg.groupRecordId) : '';
    const groupName = reg.groupName ? String(reg.groupName) : '';
    masterRegLookup.set(`${cid}::${canonicalUserId}`, {
      groupRecordId: groupRecordId || undefined,
      groupName: groupName || undefined,
    });
    if (groupRecordId) {
      const agg = ensureGroupAgg(cid, groupRecordId, groupName);
      agg.memberIds.add(canonicalUserId);
    }
  });

  const groupedScores = new Map<string, Map<string, any>>();
  const masterRollupScores = new Map<string, Map<string, any>>();

  const upsertUserScore = (
    targetMap: Map<string, any>,
    scoreChallengeId: string,
    canonicalUid: string,
    canonicalUser: { id: string; data: Record<string, any> } | undefined,
    sub: Record<string, any>,
    pts: number,
    bags: number,
    groupId?: string,
    groupName?: string
  ) => {
    const existing = targetMap.get(canonicalUid);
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
      targetMap.set(canonicalUid, {
        userId: canonicalUid,
        userName: String(uData.fullName || sub.userName || 'Movement Member'),
        position: 0,
        challengeId: scoreChallengeId,
        challengePoints: Number(pts.toFixed(2)),
        approvedActionsCount: 1,
        bagsAvoided: bags,
        profileImageUrl: sanitizeRankingAvatarUrl(
          uData.profileImageUrl || uData.avatarUrl || sub.userProfileImageUrl
        ),
        bio: uData.bio || '',
        membershipCategory: uData.membershipCategory || sub.userMembershipCategory,
        ...(groupId ? { masterGroupId: groupId } : {}),
        ...(groupName ? { masterGroupName: groupName } : {}),
      });
    }
  };

  const approvedGlobalTotalsByUid = new Map<
    string,
    {
      points: number;
      actionsCount: number;
      bagsAvoided: number;
      userName?: string;
      profileImageUrl?: string;
      membershipCategory?: string;
    }
  >();

  input.submissions.forEach((sub) => {
    const cid = String(sub.challengeId || '').trim();
    const rawUid = String(sub.userId || '').trim();
    if (!rawUid) return;
    const canonicalUser = userByAnyId.get(rawUid);
    const canonicalUid = canonicalUser?.id || rawUid;
    const containerId = cid
      ? String(sub.masterContainerId || sub.parentMasterChallengeId || '').trim() ||
        childToContainerId.get(cid) ||
        (masterChallengesById.has(cid) ? cid : '')
      : '';

    if (cid) {
      if (!participantSets.has(cid)) participantSets.set(cid, new Set<string>());
      if (sub.status !== 'REJECTED') {
        participantSets.get(cid)!.add(canonicalUid);
        if (containerId) {
          if (!participantSets.has(containerId)) participantSets.set(containerId, new Set<string>());
          participantSets.get(containerId)!.add(canonicalUid);
        }
      }
    }

    if (sub.status !== 'APPROVED') return;

    const isChallengeSub = sub.submissionCategory === 'CHALLENGE' || Boolean(cid);
    const pts = Number(
      sub.creditedPoints ??
        sub.pointsAwarded ??
        sub.calculatedPeerPoints ??
        (isChallengeSub
          ? sub.originalChallengePoints ?? challengePointsById.get(cid) ?? 15
          : defaultPersonalPoints)
    );
    const bags = Number(sub.bagsCountCredited ?? sub.bagsAvoided ?? 0);
    if (pts <= 0 && (sub.actionCredited ?? 1) <= 0) return;

    const globalAgg = approvedGlobalTotalsByUid.get(canonicalUid) || {
      points: 0,
      actionsCount: 0,
      bagsAvoided: 0,
      userName: typeof sub.userName === 'string' && sub.userName.trim() ? sub.userName.trim() : undefined,
      profileImageUrl: sanitizeRankingAvatarUrl(sub.userProfileImageUrl),
      membershipCategory: sub.userMembershipCategory,
    };
    globalAgg.points = Number((globalAgg.points + pts).toFixed(2));
    globalAgg.actionsCount += 1;
    globalAgg.bagsAvoided += bags;
    if (!globalAgg.userName && typeof sub.userName === 'string' && sub.userName.trim()) {
      globalAgg.userName = sub.userName.trim();
    }
    if (!globalAgg.profileImageUrl) {
      globalAgg.profileImageUrl = sanitizeRankingAvatarUrl(sub.userProfileImageUrl);
    }
    approvedGlobalTotalsByUid.set(canonicalUid, globalAgg);

    if (!cid) return;

    const regMeta = masterRegLookup.get(`${containerId || cid}::${canonicalUid}`);
    const groupName = sub.masterGroupName || regMeta?.groupName;
    const groupId = sub.masterGroupId || regMeta?.groupRecordId;

    if (!groupedScores.has(cid)) groupedScores.set(cid, new Map<string, any>());
    upsertUserScore(
      groupedScores.get(cid)!,
      cid,
      canonicalUid,
      canonicalUser,
      sub,
      pts,
      bags,
      groupId,
      groupName
    );

    if (containerId) {
      if (!masterRollupScores.has(containerId)) masterRollupScores.set(containerId, new Map<string, any>());
      upsertUserScore(
        masterRollupScores.get(containerId)!,
        containerId,
        canonicalUid,
        canonicalUser,
        sub,
        pts,
        bags,
        groupId,
        groupName
      );

      const gKey = groupId || (groupName ? `name:${String(groupName).toLowerCase()}` : 'unassigned');
      const gAgg = ensureGroupAgg(containerId, gKey, String(groupName || 'Unassigned Group'));
      gAgg.totalPoints = Number((gAgg.totalPoints + pts).toFixed(2));
      gAgg.approvedSubmissionsCount += 1;
      gAgg.bagsAvoided += bags;
      gAgg.memberIds.add(canonicalUid);
    }
  });

  const globalEntriesMap = new Map<string, any>();
  userRecords.forEach(({ id, data }) => {
    const agg = approvedGlobalTotalsByUid.get(id);
    const effectivePoints = normalizeComparableScore(
      Math.max(Number(data.verifiedPoints) || 0, agg?.points || 0)
    );
    const effectiveActions = Math.max(Number(data.verifiedActionsCount) || 0, agg?.actionsCount || 0);
    const effectiveBags = Math.max(Number(data.verifiedBagsAvoided) || 0, agg?.bagsAvoided || 0);
    if (effectivePoints <= 0 && effectiveActions <= 0) return;

    globalEntriesMap.set(id, {
      userId: id,
      userName: String(data.fullName || agg?.userName || 'Movement Member'),
      position: 0,
      verifiedPoints: effectivePoints,
      verifiedActionsCount: effectiveActions,
      verifiedBagsAvoided: effectiveBags,
      profileImageUrl: sanitizeRankingAvatarUrl(
        data.profileImageUrl || data.avatarUrl || agg?.profileImageUrl
      ),
      bio: data.bio || '',
      membershipCategory: data.membershipCategory || agg?.membershipCategory,
    });
  });

  approvedGlobalTotalsByUid.forEach((agg, uid) => {
    if (globalEntriesMap.has(uid)) return;
    const effectivePoints = normalizeComparableScore(agg.points);
    if (effectivePoints <= 0 && agg.actionsCount <= 0) return;
    globalEntriesMap.set(uid, {
      userId: uid,
      userName: agg.userName || 'Movement Member',
      position: 0,
      verifiedPoints: effectivePoints,
      verifiedActionsCount: agg.actionsCount,
      verifiedBagsAvoided: agg.bagsAvoided,
      profileImageUrl: agg.profileImageUrl,
      bio: '',
      membershipCategory: agg.membershipCategory,
    });
  });

  const globalLeaderboardSorted = Array.from(globalEntriesMap.values()).sort(
    (a, b) =>
      normalizeComparableScore(b.verifiedPoints) - normalizeComparableScore(a.verifiedPoints) ||
      (Number(b.verifiedActionsCount) || 0) - (Number(a.verifiedActionsCount) || 0)
  );
  const globalLeaderboard = assignCompetitionRanks(
    globalLeaderboardSorted,
    (entry) => entry.verifiedPoints,
    (entry, position) => ({ ...entry, position })
  );

  groupedScores.forEach((byUser, cid) => {
    const sortedBase = Array.from(byUser.values())
      .filter((entry) => entry.challengePoints > 0 || entry.approvedActionsCount > 0)
      .sort(
        (a, b) =>
          normalizeComparableScore(b.challengePoints) -
            normalizeComparableScore(a.challengePoints) ||
          b.approvedActionsCount - a.approvedActionsCount ||
          b.bagsAvoided - a.bagsAvoided
      );
    const sorted = assignCompetitionRanks(
      sortedBase,
      (entry) => entry.challengePoints,
      (entry, position) => ({ ...entry, position })
    );

    if (masterChallengesById.has(cid)) {
      masterChallengeLeaderboards[cid] = sorted;
    } else {
      challengeLeaderboards[cid] = sorted;
    }
  });

  masterRollupScores.forEach((byUser, containerId) => {
    const sortedBase = Array.from(byUser.values())
      .filter((entry) => entry.challengePoints > 0 || entry.approvedActionsCount > 0)
      .sort(
        (a, b) =>
          normalizeComparableScore(b.challengePoints) -
            normalizeComparableScore(a.challengePoints) ||
          b.approvedActionsCount - a.approvedActionsCount ||
          b.bagsAvoided - a.bagsAvoided
      );
    const sorted = assignCompetitionRanks(
      sortedBase,
      (entry) => entry.challengePoints,
      (entry, position) => ({ ...entry, position })
    );
    masterChallengeLeaderboards[containerId] = sorted;
  });

  groupAggregateByContainer.forEach((byGroup, containerId) => {
    const sortedGroups = Array.from(byGroup.values())
      .sort(
        (a, b) =>
          normalizeComparableScore(b.totalPoints) - normalizeComparableScore(a.totalPoints) ||
          b.approvedSubmissionsCount - a.approvedSubmissionsCount ||
          b.bagsAvoided - a.bagsAvoided ||
          a.groupName.localeCompare(b.groupName)
      )
      .map((g) => ({
        groupRecordId: g.groupRecordId,
        groupName: g.groupName,
        totalPoints: Number(g.totalPoints.toFixed(2)),
        approvedSubmissionsCount: g.approvedSubmissionsCount,
        participatingMembersCount: g.memberIds.size,
        bagsAvoided: g.bagsAvoided,
        rank: 0,
        status: g.status,
      }));
    const rankedGroups = assignCompetitionRanks(
      sortedGroups,
      (g) => g.totalPoints,
      (g, rank) => ({ ...g, rank })
    );
    masterGroupScoreboards[containerId] = rankedGroups;
  });

  const participantCounts: Record<string, number> = {};
  participantSets.forEach((set, cid) => {
    participantCounts[cid] = set.size;
  });

  return {
    globalLeaderboard,
    challengeLeaderboards,
    masterChallengeLeaderboards,
    masterGroupScoreboards,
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
    const manualBypass = requestUrl.searchParams.get('manual') === '1';
    const now = Date.now();

    if (cachedRankingsPayload) {
      const memAgeMs = now - cachedRankingsComputedAt;
      if (!forceFresh && cachedRankingsExpiresAt > now) {
        sendCachedRankingsJson(res, cachedRankingsPayload, false, 'MEMORY');
        return;
      }
      if (forceFresh) {
        const withinNonAdminOrAutoCooldown = canServeRankingsWithinCooldown({
          ageMs: memAgeMs,
          forceFresh: true,
          isAdminCaller: false,
          manualBypass,
        });
        if (withinNonAdminOrAutoCooldown) {
          const allowAdminManualBypass =
            manualBypass &&
            !canServeRankingsWithinCooldown({
              ageMs: memAgeMs,
              forceFresh: true,
              isAdminCaller: true,
              manualBypass: true,
            }) &&
            (await isVerifiedAdminRequest(req));
          if (!allowAdminManualBypass) {
            sendCachedRankingsJson(res, cachedRankingsPayload, true, 'MEMORY');
            return;
          }
        }
      }
    }

    // Cold serverless instances read the single materialized snapshot doc first (1 read vs full scan)
    const minCooldownMs = manualBypass
      ? RANKINGS_ADMIN_FRESH_COOLDOWN_MS
      : RANKINGS_AUTO_FRESH_COOLDOWN_MS;
    if (!cachedRankingsPayload || (forceFresh && now - cachedRankingsComputedAt >= minCooldownMs)) {
      const snapshot = await readPersistentRankingsSnapshot(db);
      if (snapshot) {
        const ageMs = now - snapshot.computedAtMs;
        const canServeWithoutAdmin = canServeRankingsWithinCooldown({
          ageMs,
          forceFresh,
          isAdminCaller: false,
          manualBypass,
        });
        const isAdminBypassAllowed =
          forceFresh &&
          manualBypass &&
          !canServeRankingsWithinCooldown({
            ageMs,
            forceFresh: true,
            isAdminCaller: true,
            manualBypass: true,
          }) &&
          (await isVerifiedAdminRequest(req));
        const canServeSnapshot = canServeWithoutAdmin && !isAdminBypassAllowed;

        cachedRankingsPayload = snapshot.payload;
        cachedRankingsComputedAt = snapshot.computedAtMs;
        cachedRankingsExpiresAt = snapshot.computedAtMs + RANKINGS_CACHE_TTL_MS;
        cachedRankingsOrigin = 'SNAPSHOT';

        if (canServeSnapshot) {
          sendCachedRankingsJson(res, snapshot.payload, forceFresh, 'SNAPSHOT');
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
    sendCachedRankingsJson(res, payload, forceFresh, 'COMPUTED');
  } catch (err: any) {
    const kind = classifyAdminFirestoreError(err);
    const reason = sanitizeServerErrorReason(err);
    if (cachedRankingsPayload) {
      console.warn(`[RankingsAPI] Serving stale ${cachedRankingsOrigin || 'CACHED'} rankings (${kind}):`, reason);
      sendCachedRankingsJson(res, cachedRankingsPayload, true, 'SNAPSHOT', {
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
