import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONNECT_CACHE_MAX_POSTS,
  CONNECT_DELTA_CHECK_COOLDOWN_MS,
  CONNECT_FEED_PAGE_SIZE,
  computeConnectHighWaterTimestamp,
  getConnectPaginationCursorFromPosts,
  isConnectDeltaCooldownActive,
  mergeCommunityPostsPage,
  mergeConnectPage1Delta,
} from '../src/utils/connectUtils.ts';
import {
  getCachedCategory,
  getSyncCheckpoint,
  markCategoryStale,
  prependCommunityPostInLocalCache,
  recordFirestoreReadDocs,
  resetLocalFirstDatabaseForTests,
  resetLocalFirstDiagnostics,
  syncConnectPostsPage1,
} from '../src/services/localFirst/index.ts';

function makePost(id, userId, userName, createdAt, overrides = {}) {
  return {
    id,
    userId,
    userName,
    userRole: 'REGISTERED_USER',
    title: `Post ${id}`,
    content: `Content for ${id}`,
    category: 'DISCUSSION',
    createdAt,
    likesCount: 0,
    commentCount: 0,
    isPinned: false,
    reactions: {},
    ...overrides,
  };
}

/**
 * Simulates shared Firestore `communityPosts` backend across two independent devices
 * (User A on Website, User B on Packaged Mobile App WebView), counting exact docs read.
 */
function createMockFirestoreServer(initialPosts = []) {
  const store = new Map();
  for (const p of initialPosts) {
    store.set(p.id, structuredClone(p));
  }

  return {
    publish(post) {
      store.set(post.id, structuredClone(post));
    },
    getAllSortedDesc() {
      return Array.from(store.values()).sort(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
      );
    },
    makeClientAdapters(metrics, memoryCursorRef = { value: null }) {
      return {
        getMemoryCursor: () => memoryCursorRef.value,
        setMemoryCursor: (c) => {
          memoryCursorRef.value = c;
        },
        fetchFullPage1: async () => {
          metrics.fullCalls += 1;
          const all = Array.from(store.values());
          const pinned = all.filter((p) => Boolean(p.isPinned));
          const ordered = all.sort(
            (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
          );
          const hasMore = ordered.length > CONNECT_FEED_PAGE_SIZE;
          const pageMain = ordered.slice(0, CONNECT_FEED_PAGE_SIZE);
          metrics.docsRead += pinned.length + Math.min(ordered.length, CONNECT_FEED_PAGE_SIZE + 1);
          recordFirestoreReadDocs(pinned.length + pageMain.length);
          return {
            posts: mergeCommunityPostsPage([], [...pinned, ...pageMain]),
            lastCursor: hasMore ? pageMain[pageMain.length - 1].createdAt : null,
            hasMore,
          };
        },
        fetchDeltaSince: async (cursorTimestamp) => {
          metrics.deltaCalls += 1;
          const hwMs = Date.parse(cursorTimestamp);
          const matched = Array.from(store.values())
            .filter((p) => Date.parse(p.createdAt) > hwMs)
            .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
            .slice(0, CONNECT_FEED_PAGE_SIZE);
          metrics.docsRead += matched.length;
          recordFirestoreReadDocs(matched.length);
          return { posts: matched.map((p) => structuredClone(p)) };
        },
      };
    },
  };
}

/**
 * Because IndexedDB fallback storage in Node uses process-level stores, this helper snapshots
 * and swaps storage state between User A (website) and User B (packaged mobile app) cleanly.
 */
async function resetEnv() {
  resetLocalFirstDiagnostics();
  await resetLocalFirstDatabaseForTests();
  if (typeof globalThis.navigator !== 'undefined') {
    Object.defineProperty(globalThis.navigator, 'onLine', {
      value: true,
      configurable: true,
    });
  }
}

test('connect_feed_sync: User A post appears on User B mobile app immediately upon opening Connect without posting first or cache expiration', async () => {
  await resetEnv();
  const baseTime = Date.UTC(2026, 11, 13, 12, 0, 0);

  const pinnedPost = makePost(
    'post-pinned',
    'admin-1',
    'Top Admin',
    new Date(baseTime - 5 * 24 * 60 * 60 * 1000).toISOString(),
    { isPinned: true, pinnedAt: new Date(baseTime - 4 * 24 * 60 * 60 * 1000).toISOString() }
  );
  const initialUserBPost = makePost(
    'post-b-1',
    'user-b',
    'Mobile Member B',
    new Date(baseTime - 10 * 60 * 1000).toISOString()
  );
  const olderPost = makePost(
    'post-old-1',
    'user-c',
    'Web Member C',
    new Date(baseTime - 30 * 60 * 1000).toISOString()
  );

  const server = createMockFirestoreServer([pinnedPost, initialUserBPost, olderPost]);
  const mobileMetrics = { fullCalls: 0, deltaCalls: 0, docsRead: 0 };
  const mobileAdapters = server.makeClientAdapters(mobileMetrics);

  // 1. User B opens packaged mobile app at t0 -> cold full page-1 sync stores posts + checkpoint in IndexedDB
  const boot = await syncConnectPostsPage1({
    ...mobileAdapters,
    checkForUpdates: true,
    nowMs: baseTime,
  });
  assert.equal(boot.mode, 'full');
  assert.equal(boot.posts.map((p) => p.id).join(','), 'post-pinned,post-b-1,post-old-1');
  assert.equal(mobileMetrics.fullCalls, 1);

  // 2. Rapid reopen within 30s cooldown (t0 + 10s) -> cache-hit, 0 extra Firestore reads
  const withinCooldown = await syncConnectPostsPage1({
    ...mobileAdapters,
    checkForUpdates: true,
    nowMs: baseTime + 10_000,
  });
  assert.equal(withinCooldown.mode, 'cache-hit');
  assert.equal(mobileMetrics.fullCalls, 1);
  assert.equal(mobileMetrics.deltaCalls, 0);

  // 3. User A publishes a new post at t0 + 45s (notice IndexedDB 10m softTtlMs is STILL fresh!)
  const userANewPost = makePost(
    'post-a-new',
    'user-a',
    'Website Member A',
    new Date(baseTime + 45_000).toISOString()
  );
  server.publish(userANewPost);

  // 4. User B switches to Connect or resumes mobile app at t0 + 60s (after 30s cooldown)
  // Expect incremental DELTA sync ONLY (1 doc read, NO full reload), even though softTtlMs is 10 minutes!
  const onOpenConnect = await syncConnectPostsPage1({
    ...mobileAdapters,
    checkForUpdates: true,
    nowMs: baseTime + 60_000,
  });
  assert.equal(onOpenConnect.mode, 'delta');
  assert.equal(mobileMetrics.fullCalls, 1);
  assert.equal(mobileMetrics.deltaCalls, 1);
  assert.equal(onOpenConnect.posts[0].id, 'post-pinned');
  assert.equal(onOpenConnect.posts[1].id, 'post-a-new');
  assert.equal(onOpenConnect.posts[2].id, 'post-b-1');

  // 5. Verify User A's new post is persisted in IndexedDB `connectPostsPage1` and checkpoint updated
  const cachedAfterDelta = await getCachedCategory('connectPostsPage1');
  assert.equal(cachedAfterDelta?.data?.posts?.some((p) => p.id === 'post-a-new'), true);
  const cpAfterDelta = await getSyncCheckpoint('connectPostsPage1');
  assert.equal(cpAfterDelta?.highWaterTimestamp, userANewPost.createdAt);

  // 6. Idle background resume at t0 + 120s with NO new posts -> delta returns 0 docs (never re-downloads cached posts)
  const docsBeforeIdle = mobileMetrics.docsRead;
  const idleResume = await syncConnectPostsPage1({
    ...mobileAdapters,
    checkForUpdates: true,
    nowMs: baseTime + 120_000,
  });
  assert.equal(idleResume.mode, 'delta');
  assert.equal(mobileMetrics.docsRead, docsBeforeIdle);
  assert.equal(idleResume.posts.length, 4);
});

test('connect_feed_sync: User B own-post publication preserves pinned-first ordering and still detects User A posts', async () => {
  await resetEnv();
  const baseTime = Date.UTC(2026, 11, 13, 14, 0, 0);

  const pinned = makePost('p-pin', 'admin', 'Admin', new Date(baseTime - 86_400_000).toISOString(), {
    isPinned: true,
  });
  const initial = makePost('p-init', 'user-a', 'User A', new Date(baseTime - 60_000).toISOString());
  const server = createMockFirestoreServer([pinned, initial]);
  const metrics = { fullCalls: 0, deltaCalls: 0, docsRead: 0 };
  const adapters = server.makeClientAdapters(metrics);

  // User B boots Connect at t0
  await syncConnectPostsPage1({ ...adapters, checkForUpdates: true, nowMs: baseTime });

  // User A publishes at t0 + 20s (User B hasn't refreshed yet)
  const postFromA = makePost('p-from-a', 'user-a', 'User A', new Date(baseTime + 20_000).toISOString());
  server.publish(postFromA);

  // User B publishes own post at t0 + 25s (local optimistic prepend + markCategoryStale + sync)
  const postFromB = makePost('p-from-b', 'user-b', 'User B', new Date(baseTime + 25_000).toISOString());
  server.publish(postFromB);
  await prependCommunityPostInLocalCache(postFromB);

  // Verify pinned post remains above own newly prepended post in IndexedDB!
  const afterPrepend = await getCachedCategory('connectPostsPage1');
  assert.equal(afterPrepend?.data?.posts?.[0]?.id, 'p-pin');
  assert.equal(afterPrepend?.data?.posts?.[1]?.id, 'p-from-b');

  // Even though cooldown (25s < 30s) hasn't elapsed, marking stale (as onPostCreated does) runs delta
  // and pulls User A's concurrent post without duplicating User B's post
  await markCategoryStale('connectPostsPage1');
  const syncedAfterPublish = await syncConnectPostsPage1({
    ...adapters,
    checkForUpdates: true,
    nowMs: baseTime + 25_000,
  });
  assert.equal(syncedAfterPublish.mode, 'delta');
  assert.deepEqual(
    syncedAfterPublish.posts.map((p) => p.id),
    ['p-pin', 'p-from-b', 'p-from-a', 'p-init']
  );

  // Cross-device parity: Website client (User A's fresh boot) produces the exact same sorted list
  await resetEnv();
  const webMetrics = { fullCalls: 0, deltaCalls: 0, docsRead: 0 };
  const webFeed = await syncConnectPostsPage1({
    ...server.makeClientAdapters(webMetrics),
    checkForUpdates: true,
    nowMs: baseTime + 26_000,
  });
  assert.deepEqual(
    webFeed.posts.map((p) => p.id),
    syncedAfterPublish.posts.map((p) => p.id)
  );
});

test('connect_feed_sync: preserves cached posts offline, handles sync failure without advancing highWaterTimestamp, and recovers pagination cursors', async () => {
  await resetEnv();
  const baseTime = Date.UTC(2026, 11, 13, 16, 0, 0);

  // Seed 30 posts so page 1 = 25 posts + hasMore = true
  const initialPosts = Array.from({ length: 30 }, (_, idx) =>
    makePost(
      `post-${String(idx + 1).padStart(2, '0')}`,
      'user-a',
      'User A',
      new Date(baseTime - (idx + 1) * 60_000).toISOString()
    )
  );
  // Plus an old pinned post
  initialPosts.push(
    makePost('post-pinned-old', 'admin', 'Admin', new Date(baseTime - 30 * 86_400_000).toISOString(), {
      isPinned: true,
    })
  );

  const server = createMockFirestoreServer(initialPosts);
  const metrics = { fullCalls: 0, deltaCalls: 0, docsRead: 0 };
  const memCursor = { value: null };
  const adapters = server.makeClientAdapters(metrics, memCursor);

  const boot = await syncConnectPostsPage1({
    ...adapters,
    checkForUpdates: true,
    nowMs: baseTime,
  });
  assert.equal(boot.mode, 'full');
  assert.equal(boot.hasMore, true);
  assert.equal(boot.posts.length, 26); // 25 latest + 1 pinned

  const expectedCursor = getConnectPaginationCursorFromPosts(boot.posts);
  assert.equal(expectedCursor, 'post-25' ? boot.posts[boot.posts.length - 1].createdAt : expectedCursor);
  // Old pinned post must NOT be selected as pagination cursor!
  assert.notEqual(expectedCursor, initialPosts[initialPosts.length - 1].createdAt);

  // Simulate app/WebView restart: in-memory QueryDocumentSnapshot cursor is lost, fallback cursor works!
  memCursor.value = null;

  // Scenario A: Device goes offline -> cached posts + pagination cursor remain intact
  const origDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine');
  Object.defineProperty(globalThis.navigator, 'onLine', {
    value: false,
    configurable: true,
  });
  const offlineRes = await syncConnectPostsPage1({
    ...adapters,
    checkForUpdates: true,
    nowMs: baseTime + 90_000,
  });
  assert.equal(offlineRes.mode, 'offline-fallback');
  assert.equal(offlineRes.posts.length, 26);
  assert.equal(offlineRes.hasMore, true);
  assert.equal(offlineRes.lastCursor, expectedCursor);

  // Restore online
  if (origDescriptor) {
    Object.defineProperty(globalThis.navigator, 'onLine', origDescriptor);
  } else {
    Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
  }

  // Scenario B: Delta sync throws transient network/quota error -> preserves cached posts and highWaterTimestamp
  const cpBeforeError = await getSyncCheckpoint('connectPostsPage1');
  const failingRes = await syncConnectPostsPage1({
    ...adapters,
    fetchDeltaSince: async () => {
      throw new Error('Transient network failure');
    },
    checkForUpdates: true,
    nowMs: baseTime + 120_000,
  });
  assert.equal(failingRes.mode, 'stale-fallback');
  assert.equal(failingRes.posts.length, 26);
  const cpAfterError = await getSyncCheckpoint('connectPostsPage1');
  assert.equal(cpAfterError?.highWaterTimestamp, cpBeforeError?.highWaterTimestamp);

  // Scenario C: Delta burst overflowing cache limit (>= 25 new posts or pushing > 40 cached) flips hasMore true
  const deltaOverflow = mergeConnectPage1Delta(
    Array.from({ length: CONNECT_CACHE_MAX_POSTS }, (_, idx) =>
      makePost(`old-${idx}`, 'user-a', 'A', new Date(baseTime - (idx + 10) * 60_000).toISOString())
    ),
    [makePost('new-top', 'user-b', 'B', new Date(baseTime).toISOString())],
    { existingHasMore: false }
  );
  assert.equal(deltaOverflow.posts.length, CONNECT_CACHE_MAX_POSTS);
  assert.equal(deltaOverflow.trimmedCount, 1);
  assert.equal(deltaOverflow.hasMore, true);
});

test('connect_feed_sync: future-clock outlier does not block real posts and burst delta >= pageSize falls back cleanly to full page-1 reconcile', async () => {
  await resetEnv();
  const baseTime = Date.UTC(2026, 11, 13, 18, 0, 0);

  // Ensure computeConnectHighWaterTimestamp ignores corrupt far-future timestamps (> 15m ahead)
  const realPost = makePost('p-real', 'user-a', 'User A', new Date(baseTime - 60_000).toISOString());
  const corruptFuturePost = makePost(
    'p-future',
    'user-bad',
    'Bad Clock',
    new Date(baseTime + 24 * 60 * 60 * 1000).toISOString()
  );
  const hw = computeConnectHighWaterTimestamp([corruptFuturePost, realPost], '', baseTime);
  assert.equal(hw, realPost.createdAt);

  // Burst scenario: 26 new posts published while User B was away (< 20m reconcile window)
  const server = createMockFirestoreServer([realPost]);
  const metrics = { fullCalls: 0, deltaCalls: 0, docsRead: 0 };
  const adapters = server.makeClientAdapters(metrics);
  await syncConnectPostsPage1({ ...adapters, checkForUpdates: true, nowMs: baseTime });

  for (let i = 1; i <= 26; i += 1) {
    server.publish(
      makePost(
        `burst-${i}`,
        'user-a',
        'Burst Author',
        new Date(baseTime + i * 1_000).toISOString()
      )
    );
  }

  const burstSync = await syncConnectPostsPage1({
    ...adapters,
    checkForUpdates: true,
    nowMs: baseTime + CONNECT_DELTA_CHECK_COOLDOWN_MS + 5_000,
  });
  // Since delta returned pageSize (25), engine reconciled full page 1 to avoid middle gaps and set hasMore
  assert.equal(burstSync.mode, 'full');
  assert.equal(burstSync.hasMore, true);
  assert.equal(burstSync.posts[0].id, 'burst-26');
  assert.equal(
    isConnectDeltaCooldownActive(await getSyncCheckpoint('connectPostsPage1'), baseTime + CONNECT_DELTA_CHECK_COOLDOWN_MS + 6_000),
    true
  );
});
