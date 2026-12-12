import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clearAllUserLocalData,
  clearUserLocalData,
  createOperationId,
  enforceStorageBudget,
  enqueueOfflineAction,
  flushPendingActions,
  getCachedCategory,
  getFullTopAdminDiagnosticsReport,
  getSanitizedAdminHealthSummary,
  getUserActionQueue,
  markInitializationCycleCleanUnmount,
  markLocalBioSynced,
  readLocalBioState,
  recordDiagnosticEvent,
  recordLocalBioChange,
  registerQueueProcessor,
  resetDiagnosticsForTests,
  resetLocalFirstDatabaseForTests,
  resetLocalFirstDiagnostics,
  resolveAuthoritativeBio,
  runIncrementalSync,
  sanitizeDiagnosticDetails,
  sanitizeDiagnosticString,
  setCachedCategory,
  startInitializationCycle,
} from '../src/services/localFirst/index.ts';
import {
  canParticipateOrSubmitChallenge,
  getChallengeButtonState,
  getChallengeExpirationMs,
  getMasterContainerId,
  isAnyMasterScopeChallenge,
  isMasterChallenge,
  isMasterHostedChildChallenge,
} from '../src/utils/challengeUtils.ts';
import {
  filterAndSortPeerReviewCandidates,
  getSubmissionMasterContainerId,
  selectEligiblePeerReviewChallengeIds,
} from '../src/utils/peerReviewUtils.ts';
import { projectPublicUserProfile } from '../src/utils/profileUtils.ts';
import {
  reportFirestoreError,
  clearFirestoreServiceStatus,
} from '../src/utils/firestoreErrors.ts';
import {
  readPublicSnapshot,
  writePublicSnapshot,
} from '../src/utils/offlineSnapshotCache.ts';
import systemHealthHandler, { buildSystemHealthPayload } from '../api/admin/system-health.ts';
import { computeRankingsPayloadFromCollections } from '../api/rankings.ts';

async function resetAll() {
  resetLocalFirstDiagnostics();
  await resetLocalFirstDatabaseForTests();
  await resetDiagnosticsForTests();
  clearFirestoreServiceStatus();
}

// ---------------------------------------------------------------------------
// Scenario A: Personal Bio online save, reload/re-login persistence & public projection
// ---------------------------------------------------------------------------
test('Scenario A: Personal bio persists cleanly across save, reload, and public profile visibility', async () => {
  await resetAll();
  const uid = 'uid-bio-a';

  await recordLocalBioChange(uid, 'Reusable tote advocate on campus.', { pendingSync: true });
  let localState = await readLocalBioState(uid);
  assert.equal(localState?.bio, 'Reusable tote advocate on campus.');
  assert.equal(localState?.pendingSync, true);

  await markLocalBioSynced(uid, 'Reusable tote advocate on campus.');
  localState = await readLocalBioState(uid);
  assert.equal(localState?.pendingSync, false);
  assert.equal(localState?.cleared, false);

  const resolvedAfterReload = resolveAuthoritativeBio({
    remoteUser: {
      id: uid,
      bio: 'Reusable tote advocate on campus.',
      updatedAt: new Date(Date.now() - 10_000).toISOString(),
    },
    cachedUser: { id: uid, bio: 'Reusable tote advocate on campus.' },
    localBioState: localState,
  });
  assert.equal(resolvedAfterReload, 'Reusable tote advocate on campus.');

  const projectedPublic = projectPublicUserProfile(
    {
      id: uid,
      email: 'student@example.com',
      fullName: 'Ada Green',
      bio: resolvedAfterReload,
      role: 'REGISTERED_USER',
      membershipCategory: 'COLLEGE_STUDENT',
      verifiedPoints: 80,
      verifiedActionsCount: 4,
      verifiedBagsAvoided: 8,
      verifiedCo2eAvoidedGramsMin: 80,
      verifiedCo2eAvoidedGramsMax: 160,
    },
    'other-viewer'
  );
  assert.equal(projectedPublic.bio, 'Reusable tote advocate on campus.');
});

// ---------------------------------------------------------------------------
// Scenario B: Offline/failed bio save queues safely, survives eviction, flushes cleanly
// ---------------------------------------------------------------------------
test('Scenario B: Offline bio queue survives budget eviction and clears pending state upon flush', async () => {
  await resetAll();
  const uid = 'uid-bio-b';

  await recordLocalBioChange(uid, 'Offline campus zero-waste captain', { pendingSync: true });
  await enqueueOfflineAction({
    operationId: createOperationId(),
    uid,
    kind: 'profile_update',
    payload: { updates: { bio: 'Offline campus zero-waste captain' } },
  });

  // Pack low-priority caches and force tight eviction budget
  await setCachedCategory(
    'publicUserProfiles',
    { id: 'other-heavy', fullName: 'Heavy User', bio: 'Z'.repeat(5000) },
    { subKey: 'other-heavy' }
  );
  await enforceStorageBudget(512);

  // Queue + meta bio sync state must survive eviction
  const queueBefore = await getUserActionQueue(uid);
  assert.equal(queueBefore.length, 1);
  assert.equal(queueBefore[0].kind, 'profile_update');

  const resolvedWhilePending = resolveAuthoritativeBio({
    remoteUser: { id: uid, bio: 'Older bio on server' },
    localBioState: await readLocalBioState(uid),
    queuedBio: queueBefore[0].payload?.updates?.bio,
  });
  assert.equal(resolvedWhilePending, 'Offline campus zero-waste captain');

  let syncedBioOnServer = '';
  registerQueueProcessor('profile_update', async (item) => {
    syncedBioOnServer = item.payload?.updates?.bio || '';
    await markLocalBioSynced(item.uid, syncedBioOnServer);
    return { ok: true };
  });

  await flushPendingActions(uid, true);
  assert.equal(syncedBioOnServer, 'Offline campus zero-waste captain');
  const queueAfter = await getUserActionQueue(uid);
  assert.equal(queueAfter.filter((q) => q.status !== 'SUBMITTED').length, 0);
  const bioStateAfter = await readLocalBioState(uid);
  assert.equal(bioStateAfter?.pendingSync, false);
});

// ---------------------------------------------------------------------------
// Scenario C: Bio cross-tab/network conflict resolution & intentional bio clear
// ---------------------------------------------------------------------------
test('Scenario C: Bio conflict resolution honors unsynced local state vs newer server bio & respects deletion', async () => {
  await resetAll();
  const uid = 'uid-bio-c';
  const now = Date.now();

  // 1. Unsynced local edit beats newer server bio until synced
  await recordLocalBioChange(uid, 'Local unsynced bio', {
    pendingSync: true,
    updatedAtMs: now - 5_000,
  });
  assert.equal(
    resolveAuthoritativeBio({
      remoteUser: { bio: 'Server bio', updatedAt: new Date(now).toISOString() },
      localBioState: await readLocalBioState(uid),
    }),
    'Local unsynced bio'
  );

  // 2. Once synced, newer remote edit wins cleanly
  await markLocalBioSynced(uid, 'Local unsynced bio');
  assert.equal(
    resolveAuthoritativeBio({
      remoteUser: { bio: 'Newer server edit', updatedAt: new Date(now + 10_000).toISOString() },
      localBioState: await readLocalBioState(uid),
    }),
    'Newer server edit'
  );

  // 3. Explicit intentional local bio deletion is not overwritten by stale remote non-empty/empty cache
  await recordLocalBioChange(uid, '', { pendingSync: false, updatedAtMs: now + 20_000 });
  assert.equal(
    resolveAuthoritativeBio({
      remoteUser: { bio: 'Stale non-empty bio', updatedAt: new Date(now - 10_000).toISOString() },
      localBioState: await readLocalBioState(uid),
    }),
    ''
  );
});

// ---------------------------------------------------------------------------
// Scenario D: StrictMode synthetic unmount vs real concurrent duplicate init
// ---------------------------------------------------------------------------
test('Scenario D: StrictMode clean unmount suppresses duplicate alert while concurrent cycle records DUPLICATE_INITIALIZATION', async () => {
  await resetAll();

  const first = startInitializationCycle('AuthContext.mount');
  assert.equal(first.isDuplicate, false);
  // React 18 StrictMode synthetic unmount marks cycle cleanly unmounted
  markInitializationCycleCleanUnmount(first.cycleId);

  const remount = startInitializationCycle('AuthContext.remount');
  assert.equal(remount.isDuplicate, false);
  assert.equal(remount.isReinitialization, false);

  // Real unclosed overlapping mount within DUPLICATE_INITIALIZATION window triggers duplicate flag
  const duplicate = startInitializationCycle('AuthContext.concurrentMount');
  assert.equal(duplicate.isDuplicate, true);
  assert.equal(duplicate.isReinitialization, true);

  const report = await getFullTopAdminDiagnosticsReport({
    isOnline: true,
    quotaCircuitOpen: false,
    pendingQueueCount: 0,
    lastSuccessfulSyncAt: new Date().toISOString(),
  });
  assert.equal(report.duplicateInitializationCount, 1);
});

// ---------------------------------------------------------------------------
// Scenario E: Quota/offline failure never zeroes stats/rankings or advances sync checkpoint
// ---------------------------------------------------------------------------
test('Scenario E: Quota exhaustion preserves snapshot/cache stats and rejects checkpoint advance', async () => {
  await resetAll();

  writePublicSnapshot({
    leaderboard: [
      {
        userId: 'u-top',
        userName: 'Top Saver',
        position: 1,
        verifiedPoints: 450,
        verifiedActionsCount: 12,
        verifiedBagsAvoided: 30,
      },
    ],
    masterGroupScoreboards: {
      master_1: [
        {
          groupRecordId: 'grp_a',
          groupName: 'Green Uni',
          totalPoints: 300,
          approvedSubmissionsCount: 6,
          participatingMembersCount: 4,
          bagsAvoided: 18,
          rank: 1,
        },
      ],
    },
  });

  await setCachedCategory('challenges', [
    {
      id: 'ch-safe',
      title: 'Zero Bag Week',
      description: 'Keep reusable bags ready',
      startDate: '2026-12-01T00:00:00.000Z',
      endDate: '2026-12-08T00:00:00.000Z',
      rules: [],
      requiredActions: [],
      pointsReward: 25,
      eligibilityRequirements: 'All members',
      status: 'ACTIVE',
      createdAt: '2026-12-01T00:00:00.000Z',
      createdBy: 'admin',
    },
  ]);

  reportFirestoreError({ code: 'resource-exhausted', message: 'Quota exceeded' }, 'test.quota');

  const syncResult = await runIncrementalSync({
    category: 'challenges',
    force: true,
    forceFullReconcile: true,
    extractTimestamps: (c) => [c.createdAt],
    fetchFull: async () => {
      throw new Error('Quota exceeded');
    },
    fetchDelta: async () => ({ items: [] }),
  });

  // Preserves prior cached challenge list and snapshot rankings instead of wiping to zero/empty
  assert.equal(syncResult.data.length, 1);
  assert.equal(syncResult.fromCache, true);
  assert.equal(syncResult.freshness, 'stale');

  const pubSnap = readPublicSnapshot();
  assert.equal(pubSnap?.leaderboard?.[0]?.verifiedPoints, 450);
  assert.equal(pubSnap?.masterGroupScoreboards?.master_1?.[0]?.totalPoints, 300);
});

// ---------------------------------------------------------------------------
// Scenario F: Role-isolated Admin vs Top Admin systemStats cache per UID
// ---------------------------------------------------------------------------
test('Scenario F: Admin and Top Admin systemStats caches remain strictly isolated by UID and budget-protected', async () => {
  await resetAll();

  await setCachedCategory(
    'systemStats',
    {
      stats: {
        registeredUsersCount: 100,
        pendingSubmissionsCount: 4,
        approvedSubmissionsCount: 55,
        rejectedSubmissionsCount: 3,
        totalVerifiedActions: 55,
        totalVerifiedBagsAvoided: 120,
        totalCo2eAvoidedKgMin: 1.2,
        totalCo2eAvoidedKgMax: 2.4,
        activeChallengesCount: 3,
        activePrizesCount: 2,
      },
      lastUpdatedAt: new Date().toISOString(),
      source: 'live',
      availability: 'fresh',
    },
    { uid: 'admin-uid-1' }
  );

  await setCachedCategory(
    'systemStats',
    {
      stats: {
        registeredUsersCount: 105,
        pendingSubmissionsCount: 7,
        approvedSubmissionsCount: 60,
        rejectedSubmissionsCount: 3,
        totalVerifiedActions: 60,
        totalVerifiedBagsAvoided: 140,
        totalCo2eAvoidedKgMin: 1.4,
        totalCo2eAvoidedKgMax: 2.8,
        activeChallengesCount: 4,
        activePrizesCount: 2,
      },
      lastUpdatedAt: new Date().toISOString(),
      source: 'live',
      availability: 'fresh',
    },
    { uid: 'top-admin-uid-1' }
  );

  await enforceStorageBudget(512);

  const adminStats = await getCachedCategory('systemStats', { uid: 'admin-uid-1' });
  const topStats = await getCachedCategory('systemStats', { uid: 'top-admin-uid-1' });
  assert.equal(adminStats?.data?.stats?.registeredUsersCount, 100);
  assert.equal(topStats?.data?.stats?.registeredUsersCount, 105);

  await clearUserLocalData('admin-uid-1');
  assert.equal(await getCachedCategory('systemStats', { uid: 'admin-uid-1' }), null);
  assert.equal(
    (await getCachedCategory('systemStats', { uid: 'top-admin-uid-1' }))?.data?.stats?.registeredUsersCount,
    105
  );
  await clearAllUserLocalData();
});

// ---------------------------------------------------------------------------
// Scenario G: System Health RBAC & redaction (ADMIN sanitized vs TOP_ADMIN full, 401/secret-free)
// ---------------------------------------------------------------------------
test('Scenario G: System Health enforces RBAC, redacts sensitive tokens, and isolates ADMIN vs TOP_ADMIN payloads', async () => {
  await resetAll();

  recordDiagnosticEvent({
    type: 'REMOTE_SYNC_FAILED',
    origin: 'test',
    errorSummary: 'Authorization Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def for user@secret.org',
    details: {
      authToken: 'secret-token-should-be-stripped',
      endpoint: 'https://example.test/api/rankings',
    },
  });

  const cleanStr = sanitizeDiagnosticString('Bearer eyJhbGciOi.aaa.bbb AIzaSyDummyKeyValue1234567890 user@a-reuse.org');
  assert.equal(cleanStr.includes('AIzaSy'), false);
  assert.equal(cleanStr.includes('user@a-reuse.org'), false);
  assert.equal(cleanStr.includes('eyJhbGciOi'), false);

  const cleanDetails = sanitizeDiagnosticDetails({
    password: 'hidden',
    authSecret: 'hidden',
    phase: 'boot',
  });
  assert.equal(cleanDetails?.password, undefined);
  assert.equal(cleanDetails?.authSecret, undefined);
  assert.equal(cleanDetails?.phase, 'boot');

  const adminClientSummary = await getSanitizedAdminHealthSummary({
    isOnline: true,
    quotaCircuitOpen: false,
    pendingQueueCount: 2,
    lastSuccessfulSyncAt: '2026-12-11T00:00:00.000Z',
  });
  assert.equal(adminClientSummary.overallStatus, 'DEGRADED');
  assert.equal('initializationCycles' in adminClientSummary, false);
  assert.equal('startupEvents' in adminClientSummary, false);

  const topClientReport = await getFullTopAdminDiagnosticsReport({
    isOnline: true,
    quotaCircuitOpen: false,
    pendingQueueCount: 2,
    lastSuccessfulSyncAt: '2026-12-11T00:00:00.000Z',
  });
  assert.ok(Array.isArray(topClientReport.syncErrors));
  assert.equal(topClientReport.syncErrors[0]?.details?.authToken, undefined);

  // Server health payloads: ADMIN sanitized vs TOP_ADMIN full
  const serverAdmin = await buildSystemHealthPayload({ role: 'ADMIN', localFallbackMode: true });
  assert.equal(serverAdmin.role, 'ADMIN');
  assert.equal('runtime' in serverAdmin, false);
  assert.equal('firebaseAdmin' in serverAdmin, false);
  assert.equal('cloudinary' in serverAdmin, false);

  const serverTop = await buildSystemHealthPayload({ role: 'TOP_ADMIN', localFallbackMode: true });
  assert.equal(serverTop.role, 'TOP_ADMIN');
  assert.ok(serverTop.runtime);
  assert.ok(serverTop.firebaseAdmin);
  assert.ok(serverTop.cloudinary);
  assert.equal(JSON.stringify(serverTop).includes('CLOUDINARY_API_SECRET'), false);

  // Unauthenticated request returns 401
  const mockRes = {
    statusCode: 0,
    headers: {},
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(chunk) {
      if (chunk) mockResBody = JSON.parse(String(chunk));
    },
  };
  let mockResBody = null;
  await systemHealthHandler({ method: 'GET', headers: {} }, mockRes);
  assert.equal(mockRes.statusCode, 401);
  assert.ok(mockResBody?.error);
});

// ---------------------------------------------------------------------------
// Scenario H: Master Challenge container + >5 unlimited hosted MASTER_CHILD challenges & container close guard
// ---------------------------------------------------------------------------
test('Scenario H: Master Challenge container hosts >5 child challenges, shares Group ID, and closes children when container closes', () => {
  const now = Date.now();
  const activeMaster = {
    id: 'master-2026',
    title: 'Global Campus Cup',
    description: 'Master Competition Container',
    startDate: new Date(now - 3 * 86_400_000).toISOString(),
    endDate: new Date(now + 20 * 86_400_000).toISOString(),
    startAtMs: now - 3 * 86_400_000,
    endAtMs: now + 20 * 86_400_000,
    rules: [],
    requiredActions: [],
    pointsReward: 50,
    eligibilityRequirements: 'All members',
    status: 'ACTIVE',
    createdAt: new Date(now - 4 * 86_400_000).toISOString(),
    createdBy: 'top-admin',
    isMasterChallenge: true,
    challengeType: 'MASTER',
    peerReviewEnabled: true,
  };

  // Standard challenge strictly locks to 7-day duration regardless of custom endDate
  const standardChallenge = {
    ...activeMaster,
    id: 'std-1',
    isMasterChallenge: false,
    challengeType: 'STANDARD',
    endDate: new Date(now + 30 * 86_400_000).toISOString(),
    endAtMs: now + 30 * 86_400_000,
  };
  assert.equal(
    getChallengeExpirationMs(standardChallenge),
    standardChallenge.startAtMs + 7 * 24 * 60 * 60 * 1000
  );

  // Create 7 (> 5!) hosted MASTER_CHILD challenges inside the Master Container
  const hostedChildren = Array.from({ length: 7 }, (_, idx) => ({
    id: `child-${idx + 1}`,
    title: `Week ${idx + 1} Reuse Sprint`,
    description: `Hosted challenge #${idx + 1}`,
    startDate: new Date(now - 86_400_000).toISOString(),
    endDate: new Date(now + (idx + 2) * 86_400_000).toISOString(),
    startAtMs: now - 86_400_000,
    endAtMs: now + (idx + 2) * 86_400_000,
    rules: [],
    requiredActions: [],
    pointsReward: 20 + idx * 5,
    eligibilityRequirements: 'All members',
    status: 'ACTIVE',
    createdAt: new Date(now - 2 * 86_400_000).toISOString(),
    createdBy: 'top-admin',
    isMasterChallenge: false,
    challengeType: 'MASTER_CHILD',
    parentMasterChallengeId: activeMaster.id,
    masterChallengeId: activeMaster.id,
    masterChallengeTitle: activeMaster.title,
    peerReviewEnabled: true,
  }));

  assert.equal(hostedChildren.length, 7);
  for (const child of hostedChildren) {
    assert.equal(isMasterChallenge(child), false);
    assert.equal(isMasterHostedChildChallenge(child), true);
    assert.equal(isAnyMasterScopeChallenge(child), true);
    assert.equal(getMasterContainerId(child), activeMaster.id);
    assert.equal(canParticipateOrSubmitChallenge(child, activeMaster, now).allowed, true);
  }

  // Closing the parent Master Container immediately blocks all hosted children from accepting new submissions
  const closedMaster = { ...activeMaster, status: 'COMPLETED' };
  const blockedChildCheck = canParticipateOrSubmitChallenge(hostedChildren[0], closedMaster, now);
  assert.equal(blockedChildCheck.allowed, false);
  const blockedCta = getChallengeButtonState(
    hostedChildren[0],
    { id: 'u-1', verifiedActionsCount: 0, verifiedReusableBagUses: 0 },
    [],
    {},
    closedMaster
  );
  assert.equal(blockedCta.disabled, true);
  assert.equal(blockedCta.action, 'EXPIRED');
});

// ---------------------------------------------------------------------------
// Scenario I: Group Competition Scoreboard aggregation across hosted children & preserved after closure
// ---------------------------------------------------------------------------
test('Scenario I: Group Competition Scoreboard rolls up multiple hosted challenges and preserves closed standings', () => {
  const payload = computeRankingsPayloadFromCollections({
    users: [
      { id: 'u1', fullName: 'Alice', verifiedPoints: 90, verifiedActionsCount: 2, verifiedBagsAvoided: 4 },
      { id: 'u2', fullName: 'Bob', verifiedPoints: 40, verifiedActionsCount: 1, verifiedBagsAvoided: 2 },
      { id: 'u3', fullName: 'Cara', verifiedPoints: 60, verifiedActionsCount: 2, verifiedBagsAvoided: 3 },
    ],
    challenges: [
      { id: 'master-cup', isMasterChallenge: true, challengeType: 'MASTER', status: 'COMPLETED' },
      {
        id: 'child-sprint-1',
        isMasterChallenge: false,
        challengeType: 'MASTER_CHILD',
        parentMasterChallengeId: 'master-cup',
        status: 'COMPLETED',
      },
      {
        id: 'child-sprint-2',
        isMasterChallenge: false,
        challengeType: 'MASTER_CHILD',
        parentMasterChallengeId: 'master-cup',
        status: 'COMPLETED',
      },
    ],
    groups: [
      { id: 'grp-eco', challengeId: 'master-cup', groupName: 'Eco Warriors', status: 'ACTIVE' },
      { id: 'grp-sun', challengeId: 'master-cup', groupName: 'Sun Collective', status: 'ACTIVE' },
    ],
    registrations: [
      { id: 'r1', challengeId: 'master-cup', userId: 'u1', groupRecordId: 'grp-eco', groupName: 'Eco Warriors' },
      { id: 'r2', challengeId: 'master-cup', userId: 'u2', groupRecordId: 'grp-eco', groupName: 'Eco Warriors' },
      { id: 'r3', challengeId: 'master-cup', userId: 'u3', groupRecordId: 'grp-sun', groupName: 'Sun Collective' },
    ],
    submissions: [
      {
        id: 's1',
        challengeId: 'child-sprint-1',
        parentMasterChallengeId: 'master-cup',
        masterContainerId: 'master-cup',
        userId: 'u1',
        status: 'APPROVED',
        creditedPoints: 50,
        bagsCountCredited: 2,
        masterGroupId: 'grp-eco',
        masterGroupName: 'Eco Warriors',
      },
      {
        id: 's2',
        challengeId: 'child-sprint-2',
        parentMasterChallengeId: 'master-cup',
        masterContainerId: 'master-cup',
        userId: 'u2',
        status: 'APPROVED',
        creditedPoints: 40,
        bagsCountCredited: 2,
        masterGroupId: 'grp-eco',
        masterGroupName: 'Eco Warriors',
      },
      {
        id: 's3',
        challengeId: 'child-sprint-1',
        parentMasterChallengeId: 'master-cup',
        masterContainerId: 'master-cup',
        userId: 'u3',
        status: 'APPROVED',
        creditedPoints: 60,
        bagsCountCredited: 3,
        masterGroupId: 'grp-sun',
        masterGroupName: 'Sun Collective',
      },
    ],
  });

  // Historical standings remain intact after container closure
  const groupBoard = payload.masterGroupScoreboards['master-cup'];
  assert.equal(groupBoard.length, 2);
  assert.equal(groupBoard[0].groupName, 'Eco Warriors');
  assert.equal(groupBoard[0].totalPoints, 90);
  assert.equal(groupBoard[0].approvedSubmissionsCount, 2);
  assert.equal(groupBoard[0].participatingMembersCount, 2);
  assert.equal(groupBoard[0].bagsAvoided, 4);
  assert.equal(groupBoard[0].rank, 1);

  assert.equal(groupBoard[1].groupName, 'Sun Collective');
  assert.equal(groupBoard[1].totalPoints, 60);
  assert.equal(groupBoard[1].rank, 2);

  // Per-child leaderboard + container individual rollup remain intact
  assert.equal(payload.challengeLeaderboards['child-sprint-1'].length, 2);
  assert.equal(payload.challengeLeaderboards['child-sprint-2'].length, 1);
  assert.equal(payload.masterChallengeLeaderboards['master-cup'].length, 3);
});

// ---------------------------------------------------------------------------
// Scenario J: 4-Layer Cross-Group Peer Review blocks same-group reviews across hosted children
// ---------------------------------------------------------------------------
test('Scenario J: Cross-group peer review blocks same-group reviews even across distinct hosted MASTER_CHILD events', () => {
  const now = Date.now();
  const masterContainer = {
    id: 'master-cup',
    title: 'City Reuse Cup',
    description: 'Master Competition',
    startDate: new Date(now - 86_400_000).toISOString(),
    endDate: new Date(now + 14 * 86_400_000).toISOString(),
    startAtMs: now - 86_400_000,
    endAtMs: now + 14 * 86_400_000,
    rules: [],
    requiredActions: [],
    pointsReward: 50,
    eligibilityRequirements: 'All members',
    status: 'ACTIVE',
    createdAt: new Date(now - 86_400_000).toISOString(),
    createdBy: 'top-admin',
    isMasterChallenge: true,
    challengeType: 'MASTER',
    peerReviewEnabled: true,
  };
  const childA = {
    ...masterContainer,
    id: 'child-a',
    title: 'Hosted Event A',
    isMasterChallenge: false,
    challengeType: 'MASTER_CHILD',
    parentMasterChallengeId: 'master-cup',
  };
  const childB = {
    ...masterContainer,
    id: 'child-b',
    title: 'Hosted Event B',
    isMasterChallenge: false,
    challengeType: 'MASTER_CHILD',
    parentMasterChallengeId: 'master-cup',
  };

  const challengeMap = new Map([
    [masterContainer.id, masterContainer],
    [childA.id, childA],
    [childB.id, childB],
  ]);

  const sameGroupSubInChildB = {
    id: 'sub-same-group',
    userId: 'teammate-uid',
    userName: 'Teammate',
    actionType: 'USED_REUSABLE_BAG',
    submissionCategory: 'CHALLENGE',
    challengeId: 'child-b',
    parentMasterChallengeId: 'master-cup',
    masterContainerId: 'master-cup',
    masterGroupId: 'grp-eco',
    masterGroupName: 'Eco Warriors',
    peerReviewEnabled: true,
    description: 'Carried canvas bag',
    evidenceUrl: 'https://res.cloudinary.com/demo/image/upload/v1/bag.jpg',
    submittedAt: new Date(now - 3600_000).toISOString(),
    status: 'PENDING',
  };

  const otherGroupSubInChildB = {
    ...sameGroupSubInChildB,
    id: 'sub-other-group',
    userId: 'rival-uid',
    userName: 'Rival Group Member',
    masterGroupId: 'grp-sun',
    masterGroupName: 'Sun Collective',
  };

  assert.equal(getSubmissionMasterContainerId(sameGroupSubInChildB, challengeMap), 'master-cup');

  const { eligibleChallengeIds } = selectEligiblePeerReviewChallengeIds({
    challenges: [masterContainer, childA, childB],
    ownSubmissions: [],
    ownVotes: [],
    selfIds: new Set(['reviewer-uid']),
    nowMs: now,
  });
  assert.ok(eligibleChallengeIds.includes('child-b'));

  const { eligibleToReview } = filterAndSortPeerReviewCandidates({
    submissions: [sameGroupSubInChildB, otherGroupSubInChildB],
    ownSubmissions: [
      {
        ...sameGroupSubInChildB,
        id: 'own-sub',
        userId: 'reviewer-uid',
        challengeId: 'child-a',
      },
    ],
    ownVotes: [],
    challenges: [masterContainer, childA, childB],
    myMasterRegs: [
      {
        id: 'reg-rev',
        challengeId: 'master-cup',
        userId: 'reviewer-uid',
        groupRecordId: 'grp-eco',
        groupName: 'Eco Warriors',
        registeredAt: new Date(now - 3600_000).toISOString(),
        locked: true,
      },
    ],
    selfIds: new Set(['reviewer-uid']),
    selfEmails: new Set(['reviewer@example.com']),
    nowMs: now,
  });

  // Same-group submission across different hosted child challenge MUST be excluded; cross-group passes
  assert.equal(eligibleToReview.length, 1);
  assert.equal(eligibleToReview[0].id, 'sub-other-group');
});
