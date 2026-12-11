import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildOptimisticDisplayUser,
  clearActiveDisplayProfileHint,
  clearAllUserLocalData,
  clearUserLocalData,
  commitSyncCheckpoint,
  computeStaticVersionTag,
  enqueueOfflineAction,
  getCachedCategory,
  getLocalFirstDiagnostics,
  getSyncCheckpoint,
  getUserActionQueue,
  invalidateCachedCategory,
  markCategoryStale,
  mergeRecordsById,
  patchAdminSubmissionInLocalCache,
  patchCommunityPostPinInLocalCache,
  patchNotificationReadInLocalCache,
  patchPostCommentInLocalCache,
  patchPrizeInLocalCache,
  persistActiveDisplayProfileHint,
  readActiveDisplayProfileHint,
  recordFirestoreReadDocs,
  removePostCommentFromLocalCache,
  removePrizeFromLocalCache,
  resetLocalFirstDatabaseForTests,
  resetLocalFirstDiagnostics,
  runIncrementalSync,
  setCachedCategory,
  shouldFetchCategory,
} from '../src/services/localFirst/index.ts';
import {
  readPublicSnapshot,
  writePublicSnapshot,
} from '../src/utils/offlineSnapshotCache.ts';

async function resetAll() {
  resetLocalFirstDiagnostics();
  await resetLocalFirstDatabaseForTests();
  clearActiveDisplayProfileHint();
}

test('incremental_sync: returning-user boot preserves caches & meta checkpoints (cache-hit fresh -> delta stale)', async () => {
  await resetAll();

  let fullCalls = 0;
  let deltaCalls = 0;

  const baseChallenge = {
    id: 'ch-1',
    title: 'Zero Bag Week',
    description: 'Use canvas bag',
    startDate: '2026-12-01T00:00:00.000Z',
    endDate: '2026-12-08T00:00:00.000Z',
    rules: [],
    requiredActions: [],
    pointsReward: 30,
    eligibilityRequirements: 'All members',
    status: 'ACTIVE',
    createdAt: '2026-12-01T10:00:00.000Z',
    createdBy: 'admin',
  };

  // 1. Cold start -> full reconcile populates publicCache + meta checkpoint
  const cold = await runIncrementalSync({
    category: 'challenges',
    extractTimestamps: (c) => [c.createdAt, c.updatedAt],
    fetchFull: async () => {
      fullCalls += 1;
      recordFirestoreReadDocs(1);
      return { items: [baseChallenge] };
    },
    fetchDelta: async () => {
      deltaCalls += 1;
      return { items: [] };
    },
  });

  assert.equal(cold.mode, 'full');
  assert.equal(cold.data.length, 1);
  assert.equal(fullCalls, 1);
  assert.equal(deltaCalls, 0);

  const cpAfterCold = await getSyncCheckpoint('challenges');
  assert.ok(cpAfterCold?.highWaterTimestamp);
  assert.ok(cpAfterCold?.lastFullReconcileAt);
  assert.equal(cpAfterCold?.itemCount, 1);

  // 2. Warm reload within TTL -> cache-hit, 0 queries
  const shouldFetchWarm = await shouldFetchCategory('challenges');
  assert.equal(shouldFetchWarm, false);
  const warm = await runIncrementalSync({
    category: 'challenges',
    extractTimestamps: (c) => [c.createdAt, c.updatedAt],
    fetchFull: async () => {
      fullCalls += 1;
      return { items: [] };
    },
    fetchDelta: async () => {
      deltaCalls += 1;
      return { items: [] };
    },
  });

  assert.equal(warm.mode, 'cache-hit');
  assert.equal(warm.fromCache, true);
  assert.equal(fullCalls, 1);
  assert.equal(deltaCalls, 0);

  // 3. Soft TTL expires (markCategoryStale is non-destructive) -> runs delta sync only
  await markCategoryStale('challenges');
  const cachedStillPresent = await getCachedCategory('challenges', { allowExpired: true });
  assert.equal(cachedStillPresent?.data?.length, 1);
  assert.equal(cachedStillPresent?.freshness, 'stale');

  const newChallenge = {
    ...baseChallenge,
    id: 'ch-2',
    title: 'Campus Bottle Drive',
    createdAt: '2026-12-05T12:00:00.000Z',
  };

  const deltaOutcome = await runIncrementalSync({
    category: 'challenges',
    extractTimestamps: (c) => [c.createdAt, c.updatedAt],
    fetchFull: async () => {
      fullCalls += 1;
      return { items: [] };
    },
    fetchDelta: async (hw) => {
      deltaCalls += 1;
      assert.equal(hw, '2026-12-01T10:00:00.000Z');
      recordFirestoreReadDocs(1);
      return { items: [newChallenge] };
    },
  });

  assert.equal(deltaOutcome.mode, 'delta');
  assert.equal(deltaOutcome.deltaCount, 1);
  assert.equal(deltaOutcome.data.length, 2);
  assert.equal(fullCalls, 1);
  assert.equal(deltaCalls, 1);

  const cpAfterDelta = await getSyncCheckpoint('challenges');
  assert.equal(cpAfterDelta?.highWaterTimestamp, '2026-12-05T12:00:00.000Z');
  assert.equal(cpAfterDelta?.itemCount, 2);
});

test('incremental_sync: versioned static catalogs skip full reads on match and refresh on version bump', async () => {
  await resetAll();

  let catalogVersion = '2026-12-01T00:00:00.000Z';
  let fullPrizeReads = 0;

  // Cold fetch writes versionTag
  const cold = await runIncrementalSync({
    category: 'prizes',
    extractTimestamps: (p) => [p.createdAt, p.updatedAt],
    checkVersionUnchanged: async (cp) => Boolean(cp.versionTag && cp.versionTag === catalogVersion),
    fetchFull: async () => {
      fullPrizeReads += 1;
      recordFirestoreReadDocs(4);
      return {
        items: [{ id: 'p-1', title: 'Eco Bottle', createdAt: '2026-12-01T00:00:00.000Z' }],
        versionTag: catalogVersion,
      };
    },
    fetchDelta: async () => ({ items: [] }),
  });
  assert.equal(cold.mode, 'full');
  assert.equal(fullPrizeReads, 1);

  // Soft-stale prizes with unchanged catalogVersion -> version-skip (0 collection reads)
  await markCategoryStale('prizes');
  const skipped = await runIncrementalSync({
    category: 'prizes',
    extractTimestamps: (p) => [p.createdAt, p.updatedAt],
    checkVersionUnchanged: async (cp) => Boolean(cp.versionTag && cp.versionTag === catalogVersion),
    fetchFull: async () => {
      fullPrizeReads += 1;
      return { items: [] };
    },
    fetchDelta: async () => {
      fullPrizeReads += 99;
      return { items: [] };
    },
  });

  assert.equal(skipped.mode, 'version-skip');
  assert.equal(skipped.data.length, 1);
  assert.equal(fullPrizeReads, 1);
  assert.equal(getLocalFirstDiagnostics().staticVersionSkips, 1);

  // Static payload digest check helper is deterministic
  const tagA = computeStaticVersionTag({ name: 'A-ReUse', motto: 'Act' });
  const tagB = computeStaticVersionTag({ name: 'A-ReUse', motto: 'Act' });
  const tagC = computeStaticVersionTag({ name: 'A-ReUse', motto: 'Act Now' });
  assert.equal(tagA, tagB);
  assert.notEqual(tagA, tagC);

  // Bump version + mark stale -> runs delta / updates record
  catalogVersion = '2026-12-06T08:00:00.000Z';
  await markCategoryStale('prizes');
  const afterBump = await runIncrementalSync({
    category: 'prizes',
    extractTimestamps: (p) => [p.createdAt, p.updatedAt],
    checkVersionUnchanged: async (cp) => Boolean(cp.versionTag && cp.versionTag === catalogVersion),
    fetchFull: async () => ({ items: [] }),
    fetchDelta: async () => {
      recordFirestoreReadDocs(1);
      return {
        items: [
          {
            id: 'p-2',
            title: 'Solar Charger',
            createdAt: '2026-12-06T08:00:00.000Z',
          },
        ],
      };
    },
  });
  assert.equal(afterBump.mode, 'delta');
  assert.equal(afterBump.data.length, 2);

  // Local patch/remove helpers preserve rest of cache
  await patchPrizeInLocalCache({ id: 'p-3', title: 'Tote Kit', createdAt: '2026-12-07T00:00:00.000Z' });
  assert.equal((await getCachedCategory('prizes'))?.data?.length, 3);
  await removePrizeFromLocalCache('p-1');
  assert.equal((await getCachedCategory('prizes'))?.data?.length, 2);
});

test('incremental_sync: merges edits by ID without duplicates and removes deleted docs on full reconcile', async () => {
  await resetAll();

  const merged = mergeRecordsById(
    [
      { id: 's-1', status: 'PENDING', pointsAwarded: 0, submittedAt: '2026-12-01T10:00:00.000Z' },
      { id: 's-2', status: 'PENDING', pointsAwarded: 0, submittedAt: '2026-12-02T10:00:00.000Z' },
    ],
    [
      { id: 's-1', status: 'APPROVED', pointsAwarded: 20, reviewedAt: '2026-12-03T10:00:00.000Z' },
      { id: 's-3', status: 'PENDING', pointsAwarded: 0, submittedAt: '2026-12-04T10:00:00.000Z' },
    ],
    {
      sortBy: (a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime(),
    }
  );
  assert.equal(merged.length, 3);
  assert.equal(merged.find((s) => s.id === 's-1')?.status, 'APPROVED');

  await setCachedCategory(
    'userSubmissions',
    merged,
    { uid: 'uid-1' }
  );
  await commitSyncCheckpoint(
    'userSubmissions',
    {
      highWaterTimestamp: '2026-12-04T10:00:00.000Z',
      lastFullReconcileAt: '2026-12-01T00:00:00.000Z',
      itemCount: 3,
    },
    { uid: 'uid-1' }
  );

  // Authoritative reconcile removes s-2 which was deleted server-side
  const reconciled = await runIncrementalSync({
    category: 'userSubmissions',
    uid: 'uid-1',
    forceFullReconcile: true,
    extractTimestamps: (s) => [s.submittedAt, s.reviewedAt],
    fetchFull: async () => ({
      items: [
        merged.find((s) => s.id === 's-1'),
        merged.find((s) => s.id === 's-3'),
      ],
    }),
    fetchDelta: async () => ({ items: [] }),
  });

  assert.equal(reconciled.mode, 'full');
  assert.equal(reconciled.tombstonesCount, 1);
  assert.equal(reconciled.data.length, 2);
  assert.equal(reconciled.data.some((s) => s.id === 's-2'), false);
  assert.ok(getLocalFirstDiagnostics().tombstonesRemoved >= 1);
});

test('incremental_sync: network failure preserves stale cache and does NOT advance highWaterTimestamp', async () => {
  await resetAll();

  await setCachedCategory(
    'challenges',
    [{ id: 'ch-existing', title: 'Existing Challenge', createdAt: '2026-12-01T09:00:00.000Z' }]
  );
  await commitSyncCheckpoint('challenges', {
    highWaterTimestamp: '2026-12-01T09:00:00.000Z',
    lastFullReconcileAt: new Date().toISOString(),
    itemCount: 1,
  });
  await markCategoryStale('challenges');

  const res = await runIncrementalSync({
    category: 'challenges',
    force: true,
    extractTimestamps: (c) => [c.createdAt],
    fetchFull: async () => {
      throw new Error('Quota exceeded');
    },
    fetchDelta: async () => {
      throw new Error('Network timeout');
    },
  });

  assert.equal(res.mode, 'stale-fallback');
  assert.equal(res.freshness, 'stale');
  assert.equal(res.data.length, 1);
  assert.equal(res.data[0].id, 'ch-existing');

  const cpAfterError = await getSyncCheckpoint('challenges');
  assert.equal(cpAfterError?.highWaterTimestamp, '2026-12-01T09:00:00.000Z');
});

test('incremental_sync: per-post comments, post pinning, notification patching, and bounded snapshot reactions', async () => {
  await resetAll();

  await setCachedCategory('connectPostsPage1', {
    posts: [
      {
        id: 'post-1',
        userId: 'u-1',
        userName: 'Ama',
        userRole: 'REGISTERED_USER',
        title: 'Market Day Win',
        content: 'Brought 3 totes',
        category: 'IMPACT_STORY',
        createdAt: '2026-12-02T10:00:00.000Z',
        likesCount: 2,
        commentCount: 0,
        isPinned: false,
        reactions: { '🌱': ['u-1', 'u-2'] },
      },
    ],
    hasMore: false,
  });

  // IndexedDB connectPostsPage1 preserves reactions while compact localStorage snapshot strips them
  const cachedPosts = await getCachedCategory('connectPostsPage1');
  assert.deepEqual(cachedPosts?.data?.posts?.[0]?.reactions, { '🌱': ['u-1', 'u-2'] });
  writePublicSnapshot({ communityPosts: cachedPosts.data.posts });
  const snap = readPublicSnapshot();
  assert.equal(snap?.communityPosts?.[0]?.id, 'post-1');

  // Pin post locally
  await patchCommunityPostPinInLocalCache('post-1', true, '2026-12-03T00:00:00.000Z', 'Top Admin');
  assert.equal((await getCachedCategory('connectPostsPage1'))?.data?.posts?.[0]?.isPinned, true);

  // Per-post comment cache + patch + delete keeps post commentCount synced
  await runIncrementalSync({
    category: 'postComments',
    subKey: 'post-1',
    extractTimestamps: (c) => [c.createdAt],
    fetchFull: async () => ({ items: [] }),
    fetchDelta: async () => ({ items: [] }),
  });

  await patchPostCommentInLocalCache('post-1', {
    id: 'cmt-1',
    postId: 'post-1',
    userId: 'u-2',
    userName: 'Kwame',
    content: 'Great job!',
    createdAt: '2026-12-03T01:00:00.000Z',
  });

  const postAfterAddComment = await getCachedCategory('connectPostsPage1');
  assert.equal(postAfterAddComment?.data?.posts?.[0]?.commentCount, 1);
  assert.equal((await getCachedCategory('postComments', { subKey: 'post-1' }))?.data?.length, 1);

  await removePostCommentFromLocalCache('post-1', 'cmt-1');
  const postAfterDelComment = await getCachedCategory('connectPostsPage1');
  assert.equal(postAfterDelComment?.data?.posts?.[0]?.commentCount, 0);
  assert.equal((await getCachedCategory('postComments', { subKey: 'post-1' }))?.data?.length, 0);

  // Notification read patching updates user cache without clearing checkpoint
  await setCachedCategory(
    'notifications',
    [
      {
        id: 'n-1',
        userId: 'u-1',
        title: 'Points Awarded',
        message: '+15 pts',
        type: 'POINTS_AWARDED',
        read: false,
        createdAt: '2026-12-03T02:00:00.000Z',
      },
    ],
    { uid: 'u-1' }
  );
  await commitSyncCheckpoint(
    'notifications',
    { highWaterTimestamp: '2026-12-03T02:00:00.000Z', itemCount: 1 },
    { uid: 'u-1' }
  );
  await patchNotificationReadInLocalCache('u-1', 'n-1');
  const notifCache = await getCachedCategory('notifications', { uid: 'u-1' });
  assert.equal(notifCache?.data?.[0]?.read, true);
  assert.equal((await getSyncCheckpoint('notifications', { uid: 'u-1' }))?.highWaterTimestamp, '2026-12-03T02:00:00.000Z');

  // Admin submission local patch
  await setCachedCategory(
    'adminSubmissions',
    [{ id: 'sub-9', userId: 'u-1', status: 'PENDING', submittedAt: '2026-12-01T00:00:00.000Z' }],
    { uid: 'admin-1' }
  );
  await patchAdminSubmissionInLocalCache('admin-1', {
    id: 'sub-9',
    userId: 'u-1',
    status: 'APPROVED',
    submittedAt: '2026-12-01T00:00:00.000Z',
    reviewedAt: '2026-12-03T03:00:00.000Z',
  });
  assert.equal((await getCachedCategory('adminSubmissions', { uid: 'admin-1' }))?.data?.[0]?.status, 'APPROVED');
});

test('incremental_sync: per-UID isolation clears outgoing user meta checkpoints & private caches on logout while keeping public caches and offline queue safety', async () => {
  await resetAll();

  await setCachedCategory('challenges', [{ id: 'ch-pub', title: 'Public', createdAt: '2026-12-01T00:00:00.000Z' }]);
  await commitSyncCheckpoint('challenges', { highWaterTimestamp: '2026-12-01T00:00:00.000Z', itemCount: 1 });

  await setCachedCategory('userSubmissions', [{ id: 's-a', userId: 'uid-A', submittedAt: '2026-12-01T00:00:00.000Z' }], { uid: 'uid-A' });
  await commitSyncCheckpoint('userSubmissions', { highWaterTimestamp: '2026-12-01T00:00:00.000Z', itemCount: 1 }, { uid: 'uid-A' });

  await setCachedCategory('userSubmissions', [{ id: 's-b', userId: 'uid-B', submittedAt: '2026-12-02T00:00:00.000Z' }], { uid: 'uid-B' });
  await commitSyncCheckpoint('userSubmissions', { highWaterTimestamp: '2026-12-02T00:00:00.000Z', itemCount: 1 }, { uid: 'uid-B' });

  // Optimistic hint remains safe against privilege escalation
  persistActiveDisplayProfileHint({
    id: 'uid-A',
    email: 'a@test.com',
    fullName: 'Alice',
    role: 'ADMIN',
    verifiedPoints: 90,
  });
  assert.equal(buildOptimisticDisplayUser(readActiveDisplayProfileHint()).role, 'REGISTERED_USER');

  // Offline queue item for uid-B survives logout of uid-A
  await enqueueOfflineAction({
    operationId: 'op-b-1',
    uid: 'uid-B',
    kind: 'proof_submit',
    title: 'Offline Proof B',
    payload: { description: 'Waiting offline' },
  });

  await clearUserLocalData('uid-A');

  assert.equal(await getCachedCategory('userSubmissions', { uid: 'uid-A' }), null);
  assert.equal(await getSyncCheckpoint('userSubmissions', { uid: 'uid-A' }), null);

  assert.ok(await getCachedCategory('userSubmissions', { uid: 'uid-B' }));
  assert.ok(await getSyncCheckpoint('userSubmissions', { uid: 'uid-B' }));
  assert.equal((await getUserActionQueue('uid-B')).length, 1);

  assert.ok(await getCachedCategory('challenges'));
  assert.ok(await getSyncCheckpoint('challenges'));

  // Explicit category invalidation clears checkpoint too
  await invalidateCachedCategory('challenges');
  assert.equal(await getSyncCheckpoint('challenges'), null);
  await clearAllUserLocalData();
});

test('incremental_sync benchmark: measures legacy full-reload reads vs incremental sync across startup, tab switches, and mutation', async () => {
  await resetAll();

  // Realistic production dataset sizes for a returning member
  const serverChallenges = Array.from({ length: 12 }, (_, i) => ({
    id: `ch-${i + 1}`,
    title: `Challenge ${i + 1}`,
    createdAt: `2026-12-01T0${i % 9}:00:00.000Z`,
    updatedAt: `2026-12-01T0${i % 9}:00:00.000Z`,
  }));
  const serverPrizes = Array.from({ length: 6 }, (_, i) => ({
    id: `prz-${i + 1}`,
    title: `Prize ${i + 1}`,
    createdAt: '2026-12-01T00:00:00.000Z',
  }));
  const serverPosts = Array.from({ length: 25 }, (_, i) => ({
    id: `post-${i + 1}`,
    title: `Post ${i + 1}`,
    createdAt: `2026-12-01T${String(i % 24).padStart(2, '0')}:00:00.000Z`,
  }));
  const serverUsers = Array.from({ length: 40 }, (_, i) => ({
    id: `usr-${i + 1}`,
    fullName: `Member ${i + 1}`,
    updatedAt: '2026-12-01T12:00:00.000Z',
  }));
  const serverUserSubs = Array.from({ length: 18 }, (_, i) => ({
    id: `sub-${i + 1}`,
    userId: 'uid-bench',
    status: i < 2 ? 'PENDING' : 'APPROVED',
    submittedAt: `2026-12-01T${String(i % 24).padStart(2, '0')}:00:00.000Z`,
  }));
  const serverNotifications = Array.from({ length: 20 }, (_, i) => ({
    id: `notif-${i + 1}`,
    userId: 'uid-bench',
    read: i > 0,
    createdAt: `2026-12-01T${String(i % 24).padStart(2, '0')}:00:00.000Z`,
  }));
  const serverCommentsPost1 = Array.from({ length: 14 }, (_, i) => ({
    id: `cmt-${i + 1}`,
    postId: 'post-1',
    createdAt: `2026-12-01T00:${String(i).padStart(2, '0')}:00.000Z`,
  }));

  // ---------------------------------------------------------------------------
  // LEGACY BASELINE SIMULATION:
  // 1) Returning user startup (Auth + App wipes cache and re-fetches full collections + settings)
  // 2) Reopening Connect Gamechangers & Post Comments twice within session
  // 3) Marking a notification read + sharing a post -> legacy full invalidation reload
  // ---------------------------------------------------------------------------
  const legacyReads = {
    startup:
      2 + // auth user lookup + admin check
      serverChallenges.length +
      serverPrizes.length +
      2 + // orgProfile + impactSettings
      serverPosts.length +
      10 + // uncached post author lookups
      serverUserSubs.length +
      serverNotifications.length,
    tabSwitchesAndReopens:
      serverUsers.length + // Gamechangers open #1
      serverUsers.length + // Gamechangers open #2
      serverCommentsPost1.length + // Comments open #1
      serverCommentsPost1.length, // Comments open #2 (or re-mount)
    postMutationRefresh:
      serverNotifications.length + // full reload after marking read
      serverPosts.length + // full Connect reload after post create/pin
      serverChallenges.length, // full reload on single challenge edit
  };
  const legacyTotalDocs =
    legacyReads.startup + legacyReads.tabSwitchesAndReopens + legacyReads.postMutationRefresh;

  // ---------------------------------------------------------------------------
  // NEW INCREMENTAL SYNC ENGINE (seed cold state once, then measure returning user)
  // ---------------------------------------------------------------------------
  const versionManifest = { prizesUpdatedAt: '2026-12-01T00:00:00.000Z' };

  const syncChallenges = (force = false, newItems = []) =>
    runIncrementalSync({
      category: 'challenges',
      force,
      extractTimestamps: (c) => [c.createdAt, c.updatedAt],
      fetchFull: async () => {
        recordFirestoreReadDocs(serverChallenges.length);
        return { items: serverChallenges };
      },
      fetchDelta: async () => {
        recordFirestoreReadDocs(newItems.length);
        return { items: newItems };
      },
    });

  const syncPrizes = (force = false) =>
    runIncrementalSync({
      category: 'prizes',
      force,
      extractTimestamps: (p) => [p.createdAt, p.updatedAt],
      checkVersionUnchanged: async (cp) => cp.versionTag === versionManifest.prizesUpdatedAt,
      fetchFull: async () => {
        recordFirestoreReadDocs(serverPrizes.length);
        return { items: serverPrizes, versionTag: versionManifest.prizesUpdatedAt };
      },
      fetchDelta: async () => ({ items: [] }),
    });

  const syncPosts = async (force = false, newItems = []) => {
    const cached = await getCachedCategory('connectPostsPage1', { allowExpired: true });
    if (!force && cached?.freshness === 'fresh' && cached.data?.posts) {
      return cached.data.posts;
    }
    const cp = await getSyncCheckpoint('connectPostsPage1');
    if (cached?.data?.posts && cp?.highWaterTimestamp) {
      recordFirestoreReadDocs(newItems.length);
      const merged = [...newItems, ...cached.data.posts];
      await setCachedCategory('connectPostsPage1', { posts: merged, hasMore: false });
      await commitSyncCheckpoint('connectPostsPage1', {
        highWaterTimestamp: newItems[0]?.createdAt || cp.highWaterTimestamp,
        itemCount: merged.length,
      });
      return merged;
    }
    recordFirestoreReadDocs(serverPosts.length);
    await setCachedCategory('connectPostsPage1', { posts: serverPosts, hasMore: false });
    await commitSyncCheckpoint('connectPostsPage1', {
      highWaterTimestamp: '2026-12-01T23:00:00.000Z',
      lastFullReconcileAt: new Date().toISOString(),
      itemCount: serverPosts.length,
    });
    return serverPosts;
  };

  const syncUsers = (force = false, newItems = []) =>
    runIncrementalSync({
      category: 'registeredUsers',
      force,
      extractTimestamps: (u) => [u.updatedAt],
      fetchFull: async () => {
        recordFirestoreReadDocs(serverUsers.length);
        return { items: serverUsers };
      },
      fetchDelta: async () => {
        recordFirestoreReadDocs(newItems.length);
        return { items: newItems };
      },
    });

  const syncUserSubs = (force = false, changedOpenSubs = [], newSubs = []) =>
    runIncrementalSync({
      category: 'userSubmissions',
      uid: 'uid-bench',
      force,
      extractTimestamps: (s) => [s.submittedAt, s.reviewedAt],
      fetchFull: async () => {
        recordFirestoreReadDocs(serverUserSubs.length);
        return { items: serverUserSubs };
      },
      fetchDelta: async () => {
        // Targeted 2 open doc checks + delta query
        recordFirestoreReadDocs(2 + newSubs.length);
        return { items: [...changedOpenSubs, ...newSubs] };
      },
    });

  const syncNotifications = (force = false, newItems = []) =>
    runIncrementalSync({
      category: 'notifications',
      uid: 'uid-bench',
      force,
      extractTimestamps: (n) => [n.createdAt],
      fetchFull: async () => {
        recordFirestoreReadDocs(serverNotifications.length);
        return { items: serverNotifications };
      },
      fetchDelta: async () => {
        recordFirestoreReadDocs(newItems.length);
        return { items: newItems };
      },
    });

  const syncComments = (force = false, newItems = []) =>
    runIncrementalSync({
      category: 'postComments',
      subKey: 'post-1',
      force,
      extractTimestamps: (c) => [c.createdAt],
      fetchFull: async () => {
        recordFirestoreReadDocs(serverCommentsPost1.length);
        return { items: serverCommentsPost1 };
      },
      fetchDelta: async () => {
        recordFirestoreReadDocs(newItems.length);
        return { items: newItems };
      },
    });

  // Initial cold population + seed userProfile/adminCheck/orgProfile/impactSettings/registeredUsers/comments
  await Promise.all([
    setCachedCategory('userProfile', { id: 'uid-bench', fullName: 'Bench User', verifiedPoints: 100 }, { uid: 'uid-bench' }),
    setCachedCategory('adminCheck', false, { uid: 'uid-bench' }),
    setCachedCategory('orgProfile', { orgName: 'Awareness Global', logoUrl: '/logo.png' }),
    commitSyncCheckpoint('orgProfile', { versionTag: 'v-org-1', itemCount: 1 }),
    setCachedCategory('impactSettings', { pointsPerApprovedAction: 10 }),
    commitSyncCheckpoint('impactSettings', { versionTag: 'v-imp-1', itemCount: 1 }),
    syncChallenges(false),
    syncPrizes(false),
    syncPosts(false),
    syncUsers(false),
    syncUserSubs(false),
    syncNotifications(false),
    syncComments(false),
  ]);

  // Reset diagnostics counters before measuring a returning session
  resetLocalFirstDiagnostics();

  // Case A: Warm returning-user startup within TTL (everything cached & fresh)
  await Promise.all([
    shouldFetchCategory('userProfile', { uid: 'uid-bench' }),
    shouldFetchCategory('adminCheck', { uid: 'uid-bench' }),
    syncChallenges(false),
    syncPrizes(false),
    syncPosts(false),
    syncUserSubs(false),
    syncNotifications(false),
  ]);
  const warmStartupReads = getLocalFirstDiagnostics().firestoreReadDocsEstimated;

  // Case B: Returning-user startup AFTER soft TTL expiry (1 newly submitted sub, 1 new challenge, 0 prize changes)
  resetLocalFirstDiagnostics();
  await Promise.all([
    markCategoryStale('challenges'),
    markCategoryStale('prizes'),
    markCategoryStale('connectPostsPage1'),
    markCategoryStale('userSubmissions', { uid: 'uid-bench' }),
    markCategoryStale('notifications', { uid: 'uid-bench' }),
  ]);
  await Promise.all([
    syncChallenges(false, [{ id: 'ch-13', title: 'New Challenge', createdAt: '2026-12-06T00:00:00.000Z' }]),
    syncPrizes(false), // version-skip (1 tiny catalogVersions doc check handled outside)
    syncPosts(false, []),
    syncUserSubs(false, [], [{ id: 'sub-19', userId: 'uid-bench', status: 'PENDING', submittedAt: '2026-12-06T01:00:00.000Z' }]),
    syncNotifications(false, []),
  ]);
  // Add 1 read for shared catalogVersions doc check
  recordFirestoreReadDocs(1);
  const staleStartupReads = getLocalFirstDiagnostics().firestoreReadDocsEstimated;

  // Case C: Reopening Gamechangers & Post Comments twice within session
  resetLocalFirstDiagnostics();
  await syncUsers(false);
  await syncUsers(false);
  await syncComments(false);
  await syncComments(false);
  const tabReopenReads = getLocalFirstDiagnostics().firestoreReadDocsEstimated;

  // Case D: Post-mutation updates (mark notification read + local post pin + challenge patch)
  resetLocalFirstDiagnostics();
  await patchNotificationReadInLocalCache('uid-bench', 'notif-1');
  await patchCommunityPostPinInLocalCache('post-1', true);
  await patchPrizeInLocalCache({ id: 'prz-7', title: 'Bonus Prize', createdAt: '2026-12-06T02:00:00.000Z' });
  const mutationReads = getLocalFirstDiagnostics().firestoreReadDocsEstimated;

  const incrementalWarmSessionTotal = warmStartupReads + tabReopenReads + mutationReads;
  const incrementalStaleSessionTotal = staleStartupReads + tabReopenReads + mutationReads;

  assert.equal(warmStartupReads, 0);
  assert.equal(tabReopenReads, 0);
  assert.equal(mutationReads, 0);
  assert.ok(staleStartupReads < legacyReads.startup);

  console.log(
    JSON.stringify({
      benchmark: 'incremental_sync_read_reduction',
      legacy: {
        startupReads: legacyReads.startup,
        tabReopenReads: legacyReads.tabSwitchesAndReopens,
        mutationRefreshReads: legacyReads.postMutationRefresh,
        totalSessionReads: legacyTotalDocs,
      },
      incremental: {
        warmStartupReads,
        staleDeltaStartupReads: staleStartupReads,
        tabReopenReads,
        mutationReads,
        warmSessionTotalReads: incrementalWarmSessionTotal,
        staleSessionTotalReads: incrementalStaleSessionTotal,
      },
      reductionPercent: {
        warmSessionVsLegacy: Number(
          (((legacyTotalDocs - incrementalWarmSessionTotal) / legacyTotalDocs) * 100).toFixed(1)
        ),
        staleDeltaSessionVsLegacy: Number(
          (((legacyTotalDocs - incrementalStaleSessionTotal) / legacyTotalDocs) * 100).toFixed(1)
        ),
      },
    })
  );
});
