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

const RANKINGS_CACHE_TTL_MS = 45_000;
const RANKINGS_FRESH_COOLDOWN_MS = 15_000;
let cachedRankingsPayload: Record<string, unknown> | null = null;
let cachedRankingsExpiresAt = 0;
let cachedRankingsComputedAt = 0;
let inFlightRankingsPromise: Promise<Record<string, unknown>> | null = null;

function isMasterChallengeDoc(data: Record<string, any>): boolean {
  return data?.isMasterChallenge === true || data?.challengeType === 'MASTER';
}

function sendCachedRankingsJson(
  res: ApiResponse,
  payload: Record<string, unknown>,
  bypassCdnCache: boolean
): void {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader(
    'Cache-Control',
    bypassCdnCache ? 'no-store' : 'public, max-age=15, s-maxage=30, stale-while-revalidate=60'
  );
  res.end(JSON.stringify(payload));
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

async function computeRankingsPayload(): Promise<Record<string, unknown>> {
  const db = getAdminFirestore();
  if (!db || !hasServiceAccountCredentials()) {
    throw new Error('UNAVAILABLE');
  }

  const [usersSnap, challengesSnap, approvedSubsSnap, challengeSubsSnap, masterRegsSnap, postsSnap] =
    await Promise.all([
      db.collection('users').limit(1000).get(),
      db.collection('challenges').limit(300).get(),
      db.collection('submissions').where('status', '==', 'APPROVED').limit(1500).get(),
      db.collection('submissions').where('submissionCategory', '==', 'CHALLENGE').limit(1500).get(),
      db.collection('masterChallengeRegistrations').limit(1500).get(),
      db.collection('communityPosts').limit(300).get(),
    ]);

  const userByAnyId = new Map<string, { id: string; data: Record<string, any> }>();
  const postAvatarByUser = new Map<string, string>();

  postsSnap.docs.forEach((d) => {
    const p = d.data() || {};
    const avatar = p.userProfileImageUrl || p.userAvatarUrl;
    if (p.userId && avatar && !postAvatarByUser.has(String(p.userId))) {
      postAvatarByUser.set(String(p.userId), String(avatar));
    }
  });

  const userRecords: Array<{ id: string; data: Record<string, any> }> = [];
  usersSnap.docs.forEach((d) => {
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
      profileImageUrl:
        data.profileImageUrl ||
        data.avatarUrl ||
        postAvatarByUser.get(id) ||
        (data.firebaseUid ? postAvatarByUser.get(String(data.firebaseUid)) : undefined),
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
  masterRegsSnap.docs.forEach((d) => {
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

  const mergedSubmissions = new Map<string, Record<string, any>>();
  approvedSubsSnap.docs.forEach((d) => mergedSubmissions.set(d.id, { id: d.id, ...(d.data() || {}) }));
  challengeSubsSnap.docs.forEach((d) => mergedSubmissions.set(d.id, { id: d.id, ...(d.data() || {}) }));

  const groupedScores = new Map<string, Map<string, any>>();

  mergedSubmissions.forEach((sub) => {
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
          sub.userProfileImageUrl ||
          postAvatarByUser.get(canonicalUid),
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
      sendJson(res, 503, { error: 'Rankings service is temporarily unavailable.' });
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
        const allowAdminBypass = await isVerifiedAdminRequest(req);
        if (!allowAdminBypass) {
          sendCachedRankingsJson(res, cachedRankingsPayload, true);
          return;
        }
      }
    }

    if (!inFlightRankingsPromise) {
      const promise = computeRankingsPayload()
        .then((payload) => {
          const finishedAt = Date.now();
          cachedRankingsPayload = payload;
          cachedRankingsComputedAt = finishedAt;
          cachedRankingsExpiresAt = finishedAt + RANKINGS_CACHE_TTL_MS;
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
    if (err?.message === 'UNAVAILABLE') {
      sendJson(res, 503, { error: 'Rankings service is temporarily unavailable.' });
      return;
    }
    console.warn('[RankingsAPI] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Unable to compute movement rankings.' });
  }
}
