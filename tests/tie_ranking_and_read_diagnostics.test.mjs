import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  assignCompetitionRanks,
  normalizeComparableScore,
  normalizeRankingsBoardsPayload,
  sortAndRankChallengeLeaderboard,
  sortAndRankGlobalLeaderboard,
  sortAndRankMasterGroupScoreboard,
} from '../src/utils/rankingUtils.ts';
import {
  normalizeComparableScore as apiNormalizeComparableScore,
  normalizeRankingsBoardsPayload as apiNormalizeRankingsBoardsPayload,
} from '../api/_lib/rankingTieUtils.ts';
import { computeRankingsPayloadFromCollections } from '../api/rankings.ts';
import { FirestoreReadThroughCache } from '../src/services/firebase/firestorePersistenceClient.ts';
import {
  getLocalFirstDiagnostics,
  recordFirestoreReadDocs,
  recordFirestoreReadOrigin,
  recordFirestoreRequest,
  recordFirestoreWriteOrigin,
  resetLocalFirstDiagnostics,
} from '../src/services/localFirst/observability.ts';

test('normalizeComparableScore handles -0, float noise, and non-finite inputs cleanly', () => {
  assert.equal(Object.is(normalizeComparableScore(-0), 0), true);
  assert.equal(Object.is(apiNormalizeComparableScore(-0.0001), 0), true);
  assert.equal(normalizeComparableScore(0.1 + 0.2), 0.3);
  assert.equal(normalizeComparableScore(10.300000000000002), 10.3);
  assert.equal(normalizeComparableScore('not-a-number'), 0);
  assert.equal(normalizeComparableScore(undefined), 0);
});

test('assignCompetitionRanks enforces standard 1224 competition ranking for all-tied, mid-tied, single, and empty boards', () => {
  assert.deepEqual(
    assignCompetitionRanks([], (x) => x, (x) => x),
    []
  );
  assert.deepEqual(
    assignCompetitionRanks(
      [{ pts: 25 }],
      (x) => x.pts,
      (x, rank) => ({ ...x, rank })
    ).map((x) => x.rank),
    [1]
  );
  assert.deepEqual(
    assignCompetitionRanks(
      [{ pts: 15 }, { pts: 15 }, { pts: 15 }],
      (x) => x.pts,
      (x, rank) => ({ ...x, rank })
    ).map((x) => x.rank),
    [1, 1, 1]
  );
  assert.deepEqual(
    assignCompetitionRanks(
      [{ pts: 40 }, { pts: 10 }, { pts: 10 }, { pts: 5 }],
      (x) => x.pts,
      (x, rank) => ({ ...x, rank })
    ).map((x) => x.rank),
    [1, 2, 2, 4]
  );
});

test('board sorters keep tied entries on same rank across global, challenge, and Master Group scoreboards even with float drift', () => {
  const globalRanked = sortAndRankGlobalLeaderboard([
    { userId: 'u4', verifiedPoints: 5, verifiedActionsCount: 1, position: 9 },
    { userId: 'u2', verifiedPoints: 10.3, verifiedActionsCount: 1, position: 9 },
    { userId: 'u3', verifiedPoints: 10 + 0.1 + 0.2, verifiedActionsCount: 2, position: 9 },
    { userId: 'u1', verifiedPoints: 40, verifiedActionsCount: 4, position: 9 },
  ]);
  assert.deepEqual(
    globalRanked.map((e) => ({ id: e.userId, position: e.position })),
    [
      { id: 'u1', position: 1 },
      { id: 'u3', position: 2 },
      { id: 'u2', position: 2 },
      { id: 'u4', position: 4 },
    ]
  );

  const challengeRanked = sortAndRankChallengeLeaderboard([
    { userId: 'c3', challengePoints: 15, approvedActionsCount: 1, bagsAvoided: 2, position: 3 },
    { userId: 'c1', challengePoints: 30, approvedActionsCount: 2, bagsAvoided: 4, position: 1 },
    { userId: 'c2', challengePoints: 30, approvedActionsCount: 1, bagsAvoided: 1, position: 2 },
  ]);
  assert.deepEqual(
    challengeRanked.map((e) => ({ id: e.userId, position: e.position })),
    [
      { id: 'c1', position: 1 },
      { id: 'c2', position: 1 },
      { id: 'c3', position: 3 },
    ]
  );

  const groupRanked = sortAndRankMasterGroupScoreboard([
    { groupRecordId: 'g-b', groupName: 'Beta', totalPoints: 20, approvedSubmissionsCount: 2, bagsAvoided: 2, rank: 2 },
    { groupRecordId: 'g-c', groupName: 'Gamma', totalPoints: 10, approvedSubmissionsCount: 1, bagsAvoided: 1, rank: 3 },
    { groupRecordId: 'g-a', groupName: 'Alpha', totalPoints: 20, approvedSubmissionsCount: 3, bagsAvoided: 3, rank: 1 },
  ]);
  assert.deepEqual(
    groupRanked.map((g) => ({ id: g.groupRecordId, rank: g.rank })),
    [
      { id: 'g-a', rank: 1 },
      { id: 'g-b', rank: 1 },
      { id: 'g-c', rank: 3 },
    ]
  );
});

test('normalizeRankingsBoardsPayload upgrades legacy sequential snapshot ranks on both client and server', () => {
  const legacySnapshot = {
    globalLeaderboard: [
      { userId: 'u1', verifiedPoints: 50, verifiedActionsCount: 5, position: 1 },
      { userId: 'u2', verifiedPoints: 20, verifiedActionsCount: 2, position: 2 },
      { userId: 'u3', verifiedPoints: 20, verifiedActionsCount: 1, position: 3 },
      { userId: 'u4', verifiedPoints: 10, verifiedActionsCount: 1, position: 4 },
    ],
    challengeLeaderboards: {
      ch1: [
        { userId: 'u1', challengePoints: 15, approvedActionsCount: 1, position: 1 },
        { userId: 'u2', challengePoints: 15, approvedActionsCount: 1, position: 2 },
      ],
    },
    masterChallengeLeaderboards: {
      mc1: [
        { userId: 'u1', challengePoints: 40, approvedActionsCount: 2, position: 1 },
        { userId: 'u2', challengePoints: 25, approvedActionsCount: 1, position: 2 },
        { userId: 'u3', challengePoints: 25, approvedActionsCount: 1, position: 3 },
      ],
    },
    masterGroupScoreboards: {
      mc1: [
        { groupRecordId: 'g1', groupName: 'Alpha', totalPoints: 60, rank: 1 },
        { groupRecordId: 'g2', groupName: 'Beta', totalPoints: 60, rank: 2 },
        { groupRecordId: 'g3', groupName: 'Gamma', totalPoints: 15, rank: 3 },
      ],
    },
  };

  for (const fn of [normalizeRankingsBoardsPayload, apiNormalizeRankingsBoardsPayload]) {
    const normalized = fn(legacySnapshot);
    assert.deepEqual(
      normalized.globalLeaderboard.map((e) => e.position),
      [1, 2, 2, 4]
    );
    assert.deepEqual(
      normalized.challengeLeaderboards.ch1.map((e) => e.position),
      [1, 1]
    );
    assert.deepEqual(
      normalized.masterChallengeLeaderboards.mc1.map((e) => e.position),
      [1, 2, 2]
    );
    assert.deepEqual(
      normalized.masterGroupScoreboards.mc1.map((g) => g.rank),
      [1, 1, 3]
    );
  }
});

test('computeRankingsPayloadFromCollections assigns tied Master Group 1,1,3 ranks cleanly', () => {
  const payload = computeRankingsPayloadFromCollections({
    users: [
      { id: 'u1', fullName: 'One', verifiedPoints: 10, verifiedActionsCount: 1 },
      { id: 'u2', fullName: 'Two', verifiedPoints: 10, verifiedActionsCount: 1 },
      { id: 'u3', fullName: 'Three', verifiedPoints: 5, verifiedActionsCount: 1 },
    ],
    challenges: [
      { id: 'mc-1', isMasterChallenge: true, challengeType: 'MASTER' },
      { id: 'ch-child', challengeType: 'MASTER_CHILD', parentMasterChallengeId: 'mc-1' },
    ],
    groups: [
      { id: 'g1', challengeId: 'mc-1', groupName: 'Alpha', status: 'ACTIVE' },
      { id: 'g2', challengeId: 'mc-1', groupName: 'Beta', status: 'ACTIVE' },
      { id: 'g3', challengeId: 'mc-1', groupName: 'Gamma', status: 'ACTIVE' },
    ],
    registrations: [
      { challengeId: 'mc-1', userId: 'u1', groupRecordId: 'g1', groupName: 'Alpha' },
      { challengeId: 'mc-1', userId: 'u2', groupRecordId: 'g2', groupName: 'Beta' },
      { challengeId: 'mc-1', userId: 'u3', groupRecordId: 'g3', groupName: 'Gamma' },
    ],
    submissions: [
      { challengeId: 'ch-child', masterContainerId: 'mc-1', userId: 'u1', status: 'APPROVED', creditedPoints: 3.33 },
      { challengeId: 'ch-child', masterContainerId: 'mc-1', userId: 'u1', status: 'APPROVED', creditedPoints: 6.67 },
      { challengeId: 'ch-child', masterContainerId: 'mc-1', userId: 'u2', status: 'APPROVED', creditedPoints: 10 },
      { challengeId: 'ch-child', masterContainerId: 'mc-1', userId: 'u3', status: 'APPROVED', creditedPoints: 5 },
    ],
  });

  assert.deepEqual(
    payload.masterGroupScoreboards['mc-1'].map((g) => ({ id: g.groupRecordId, rank: g.rank, pts: g.totalPoints })),
    [
      { id: 'g1', rank: 1, pts: 10 },
      { id: 'g2', rank: 1, pts: 10 },
      { id: 'g3', rank: 3, pts: 5 },
    ]
  );
});

test('batchResolveByIds deduplicates in-flight network fetches and skips read-diagnostics callback on L1 cache hits', async () => {
  resetLocalFirstDiagnostics();
  const cache = new FirestoreReadThroughCache();
  let networkCalls = 0;

  const fakeFetchChunk = async (chunkIds) => {
    networkCalls += 1;
    await new Promise((r) => setTimeout(r, 15));
    return chunkIds.map((id) => ({
      id,
      data: id === 'missing-doc' ? null : { name: `User ${id}` },
    }));
  };

  const trackChunk = ({ returnedDocsCount }) => {
    recordFirestoreRequest('batchUsers');
    recordFirestoreReadDocs(returnedDocsCount, 'batchUsers');
  };

  // Concurrent callers for the same IDs must coalesce into 1 network fetch
  const [resA, resB] = await Promise.all([
    cache.batchResolveByIds(null, 'users', ['u1', 'u2', 'missing-doc'], {
      fetchChunk: fakeFetchChunk,
      onNetworkChunkFetched: trackChunk,
    }),
    cache.batchResolveByIds(null, 'users', ['u1', 'u2', 'missing-doc'], {
      fetchChunk: fakeFetchChunk,
      onNetworkChunkFetched: trackChunk,
    }),
  ]);

  assert.equal(networkCalls, 1);
  assert.equal(resA.get('u1')?.name, 'User u1');
  assert.equal(resB.get('u2')?.name, 'User u2');

  // Subsequent L1 hit must perform 0 network calls and record 0 additional Firestore reads
  const resC = await cache.batchResolveByIds(null, 'users', ['u1', 'u2'], {
    fetchChunk: fakeFetchChunk,
    onNetworkChunkFetched: trackChunk,
  });
  assert.equal(resC.get('u1')?.name, 'User u1');
  assert.equal(networkCalls, 1);

  const diag = getLocalFirstDiagnostics();
  assert.deepEqual(diag.firestoreReadsByOrigin.batchUsers, { requests: 1, docs: 2 });
  assert.equal(diag.firestoreReadDocsEstimated, 2);
});

test('observability tracks zero-doc probes and write origins without corrupting read totals', () => {
  resetLocalFirstDiagnostics();

  recordFirestoreReadOrigin('verifyFirestoreConnection', 0, true);
  recordFirestoreReadOrigin('AuthContext.userListener', 1, true);
  recordFirestoreWriteOrigin('adminRosterMutation', 2);

  const diag = getLocalFirstDiagnostics();
  assert.deepEqual(diag.firestoreReadsByOrigin.verifyFirestoreConnection, { requests: 1, docs: 0 });
  assert.deepEqual(diag.firestoreReadsByOrigin['AuthContext.userListener'], { requests: 1, docs: 1 });
  assert.equal(diag.firestoreReadDocsEstimated, 1);
  assert.deepEqual(diag.firestoreWritesByOrigin.adminRosterMutation, { requests: 1, docs: 2 });
  assert.equal(diag.firestoreWriteDocsEstimated, 2);
});

test('reload-loop and read-spike regression guards remain enforced in AuthContext, App, and firestoreService', () => {
  const authSrc = fs.readFileSync(path.resolve('src/services/auth/AuthContext.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
  const fsSrc = fs.readFileSync(path.resolve('src/services/firebase/firestoreService.ts'), 'utf8');

  // AuthContext: must defer user onSnapshot until !isOptimisticSession and exclude user?.email from its deps
  assert.match(authSrc, /if\s*\(\s*!user\s*\|\|\s*!db\s*\|\|\s*isOptimisticSession\s*\)\s*return;/);
  assert.match(authSrc, /\},\s*\[user\?\.id,\s*isOptimisticSession,\s*firestoreEpoch\]\)/);

  // App: must NOT invoke redundant api.getLeaderboard() when api.getRankings() is used
  assert.equal(appSrc.includes('api.getLeaderboard('), false);
  // App: valid empty HTTP 200 rankings array must prevent client-side full leaderboard fallback
  assert.match(appSrc, /const hasApiGlobalRank = Boolean\(\s*rankingsRes && Array\.isArray\(rankingsRes\.globalLeaderboard\)/);
  // App: Connect resume handler must be debounced
  assert.match(appSrc, /lastConnectResumeAtRef\.current/);

  // firestoreService: must skip challenge expiration sweeps when cached adminCheck confirms non-admin
  assert.match(fsSrc, /cachedAdmin\?\.data\?\.isAdmin !== false/);
  assert.match(fsSrc, /nonAdminDeferredSweepKeys/);

  // localFallbackMode & Firestore snapshot recovery guards
  const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');
  const sysHealthSrc = fs.readFileSync(path.resolve('api/admin/system-health.ts'), 'utf8');
  assert.match(serverSrc, /localFallbackMode:\s*true/);
  assert.match(appSrc, /isLocalStoreRankings\s*=\s*Boolean\(rankingsRes\?\.localFallbackMode\)/);
  assert.match(fsSrc, /export async function fetchRankingsSnapshotFromFirestore/);
  assert.match(fsSrc, /export async function restoreRankingsDataInFirestore/);
  assert.match(sysHealthSrc, /body\.action === 'restore-rankings'/);
});

test('computeRankingsPayloadFromCollections restores lost user stats from personal + challenge approvals, preserves orphaned authors, and strips data URLs', () => {
  const hugeDataUrl = `data:image/png;base64,${'A'.repeat(2048)}`;
  const payload = computeRankingsPayloadFromCollections({
    users: [
      // Wiped user doc: verifiedPoints reset to 0 even though approved submissions exist
      {
        id: 'u-wiped',
        fullName: 'Restored Member',
        verifiedPoints: 0,
        verifiedActionsCount: 0,
        verifiedBagsAvoided: 0,
        profileImageUrl: hugeDataUrl,
      },
      // Historical member whose user doc retained higher verifiedPoints than remaining scanned subs
      {
        id: 'u-retained',
        fullName: 'Retained Leader',
        verifiedPoints: 85,
        verifiedActionsCount: 6,
        verifiedBagsAvoided: 6,
        profileImageUrl: 'https://cdn.example.com/avatar.jpg',
      },
    ],
    challenges: [
      { id: 'ch-1', title: 'Weekly Bag Challenge', pointsReward: 20 },
    ],
    submissions: [
      // Personal approved submission using defaultPersonalPoints fallback
      {
        id: 'sub-personal',
        userId: 'u-wiped',
        submissionCategory: 'PERSONAL',
        status: 'APPROVED',
        bagsAvoided: 1,
      },
      // Challenge approved submission using calculatedPeerPoints fallback
      {
        id: 'sub-peer',
        userId: 'u-wiped',
        challengeId: 'ch-1',
        submissionCategory: 'CHALLENGE',
        status: 'APPROVED',
        calculatedPeerPoints: 18,
        bagsAvoided: 2,
      },
      // Orphaned approved submission whose user doc is missing from users collection
      {
        id: 'sub-orphan',
        userId: 'u-orphan',
        userName: 'Recovered Orphan',
        challengeId: 'ch-1',
        submissionCategory: 'CHALLENGE',
        status: 'APPROVED',
        userProfileImageUrl: hugeDataUrl,
        bagsAvoided: 1,
      },
    ],
    registrations: [],
    groups: [],
    impactSettings: { pointsPerApprovedAction: 12 },
  });

  // 12 (personal default) + 18 (peer points) = 30 pts restored for u-wiped; 20 (challengeReward) for u-orphan
  assert.deepEqual(
    payload.globalLeaderboard.map((e) => ({
      userId: e.userId,
      verifiedPoints: e.verifiedPoints,
      position: e.position,
      hasAvatar: Boolean(e.profileImageUrl),
    })),
    [
      { userId: 'u-retained', verifiedPoints: 85, position: 1, hasAvatar: true },
      { userId: 'u-wiped', verifiedPoints: 30, position: 2, hasAvatar: false },
      { userId: 'u-orphan', verifiedPoints: 20, position: 3, hasAvatar: false },
    ]
  );

  // Challenge board includes both u-orphan (20) and u-wiped (18) cleanly
  assert.deepEqual(
    payload.challengeLeaderboards['ch-1'].map((e) => ({
      userId: e.userId,
      challengePoints: e.challengePoints,
      position: e.position,
    })),
    [
      { userId: 'u-orphan', challengePoints: 20, position: 1 },
      { userId: 'u-wiped', challengePoints: 18, position: 2 },
    ]
  );
});

test('System Stats & Member Roster restoration guards enforce pagination, localFallbackMode filtering, and legacy bag/CO2 fallbacks', () => {
  const fsSrc = fs.readFileSync(path.resolve('src/services/firebase/firestoreService.ts'), 'utf8');
  const topAdminSrc = fs.readFileSync(path.resolve('src/pages/TopAdminPanel.tsx'), 'utf8');
  const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');
  const sysHealthSrc = fs.readFileSync(path.resolve('api/admin/system-health.ts'), 'utf8');

  // 1. fetchAdminSubmissionsFromFirestore must paginate instead of truncating at limit(250)
  const adminSubsMatch = fsSrc.match(/export async function fetchAdminSubmissionsFromFirestore[\s\S]*?catch \(err\) \{/);
  assert.ok(adminSubsMatch, 'fetchAdminSubmissionsFromFirestore must exist');
  assert.match(adminSubsMatch[0], /fetchQueryDocsPaginated\(collection\(db!,\s*'submissions'\)/);
  assert.equal(adminSubsMatch[0].includes('limit(250)'), false);

  // 2. reconcileAndRecoverUsersInFirestore & restoreSystemAndRosterInFirestore exist and recover emails, dates, roles, and orphan authors
  assert.match(fsSrc, /export async function reconcileAndRecoverUsersInFirestore/);
  assert.match(fsSrc, /export async function restoreSystemAndRosterInFirestore/);
  assert.match(fsSrc, /masterChallengeRegistrations/);
  assert.match(fsSrc, /recoverOrphanUser/);

  // 3. computeAuthoritativeSystemStats computes legacy bagsAvoided/bagsCountCredited/1-bag and co2eMinCredited/Max fallback cleanly
  assert.match(fsSrc, /export function computeAuthoritativeSystemStats/);
  assert.match(fsSrc, /s\.bagsAvoided \?\? s\.bagsCountCredited \?\? BAGS_AVOIDED_PER_TRIP/);
  assert.match(fsSrc, /s\.co2eGramsMin \?\? s\.co2eMinCredited \?\? bags \* effectiveImpact\.co2eMinGramsPerBag/);

  // 4. server.ts marks local-store admin users, submissions, stats, and recover-users with localFallbackMode: true
  const localFallbacks = serverSrc.match(/localFallbackMode:\s*true/g) || [];
  assert.ok(localFallbacks.length >= 6, 'All Express local-store fallback responses must flag localFallbackMode: true');

  // 5. TopAdminPanel ignores localFallbackMode payloads and falls back to client-side Firestore restoration
  assert.match(topAdminSrc, /statsRes\.localFallbackMode \? null : statsRes\.stats/);
  assert.match(topAdminSrc, /usersRes\.localFallbackMode \? \[\] : usersRes\.users/);
  assert.match(topAdminSrc, /!apiSubs\?\.localFallbackMode/);
  assert.match(topAdminSrc, /restoreSystemAndRosterInFirestore\(/);
  assert.match(topAdminSrc, /Restore System Info/);
  assert.match(topAdminSrc, /Restore Roster & Stats/);

  // 6. api/admin/system-health.ts handles recover-users, restore-rankings, and restore-system-roster uniformly
  assert.match(sysHealthSrc, /body\.action === 'restore-system-roster'/);
  assert.match(sysHealthSrc, /recoverUserAccountRecords/);
  assert.match(sysHealthSrc, /stats:\s*systemStats/);
});
