import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  CACHE_POLICIES,
  getCachedCategory,
  resetLocalFirstDatabaseForTests,
  resetLocalFirstDiagnostics,
  setCachedCategory,
} from '../src/services/localFirst/index.ts';
import {
  canServeRankingsWithinCooldown,
  RANKINGS_ADMIN_FRESH_COOLDOWN_MS,
  RANKINGS_CACHE_TTL_MS,
  RANKINGS_FRESH_COOLDOWN_MS,
} from '../api/rankings.ts';

test('firestore.indexes.json contains all required composite indexes for high-frequency queries', () => {
  const indexPath = path.resolve(process.cwd(), 'firestore.indexes.json');
  assert.ok(fs.existsSync(indexPath), 'firestore.indexes.json must exist at repository root');

  const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  assert.ok(Array.isArray(parsed.indexes), 'firestore.indexes.json must define indexes array');
  assert.ok(parsed.indexes.length >= 10, 'expected all composite indexes to be registered');

  const hasIndex = (collectionGroup, fieldPaths) =>
    parsed.indexes.some(
      (idx) =>
        idx.collectionGroup === collectionGroup &&
        Array.isArray(idx.fields) &&
        idx.fields.length === fieldPaths.length &&
        idx.fields.every((f, i) => f.fieldPath === fieldPaths[i])
    );

  assert.ok(hasIndex('submissions', ['submissionCategory', 'status']));
  assert.ok(hasIndex('submissions', ['challengeId', 'peerReviewEnabled']));
  assert.ok(hasIndex('submissions', ['challengeId', 'peerReviewEnabled', 'status']));
  assert.ok(hasIndex('submissions', ['peerReviewEnabled', 'status']));
  assert.ok(hasIndex('submissions', ['userId', 'peerReviewEnabled']));
  assert.ok(hasIndex('submissions', ['userId', 'submittedAt']));
  assert.ok(hasIndex('notifications', ['userId', 'createdAt']));
  assert.ok(hasIndex('peerReviews', ['challengeId', 'reviewerId']));
  assert.ok(hasIndex('communityPosts', ['isPinned', 'createdAt']));
});

test('CACHE_POLICIES enforces quota-safe soft TTL floors on heavy categories', () => {
  assert.ok(CACHE_POLICIES.rankings.softTtlMs >= 30 * 60 * 1000);
  assert.ok(CACHE_POLICIES.registeredUsers.softTtlMs >= 30 * 60 * 1000);
  assert.ok(CACHE_POLICIES.badgeStats.softTtlMs >= 30 * 60 * 1000);
  assert.ok(CACHE_POLICIES.connectPostsPage1.softTtlMs >= 10 * 60 * 1000);
  assert.ok(CACHE_POLICIES.peerQueueItems.softTtlMs >= 10 * 60 * 1000);
  assert.ok(CACHE_POLICIES.peerObligations.softTtlMs >= 10 * 60 * 1000);
  assert.ok(CACHE_POLICIES.adminSubmissions.softTtlMs >= 10 * 60 * 1000);
  assert.ok(CACHE_POLICIES.userSubmissions.softTtlMs >= 15 * 60 * 1000);
  assert.ok(CACHE_POLICIES.notifications.softTtlMs >= 15 * 60 * 1000);
});

test('rankings cooldown policy blocks premature full-DB recomputations', () => {
  assert.equal(RANKINGS_CACHE_TTL_MS, 30 * 60 * 1000);
  assert.equal(RANKINGS_FRESH_COOLDOWN_MS, 5 * 60 * 1000);
  assert.equal(RANKINGS_ADMIN_FRESH_COOLDOWN_MS, 2 * 60 * 1000);

  // Normal requests reuse cached rankings for up to 30m
  assert.equal(
    canServeRankingsWithinCooldown({ ageMs: 25 * 60 * 1000, forceFresh: false, isAdminCaller: false }),
    true
  );
  assert.equal(
    canServeRankingsWithinCooldown({ ageMs: 31 * 60 * 1000, forceFresh: false, isAdminCaller: false }),
    false
  );

  // Non-admin fresh=1 respects 5m cooldown
  assert.equal(
    canServeRankingsWithinCooldown({ ageMs: 3 * 60 * 1000, forceFresh: true, isAdminCaller: false }),
    true
  );
  assert.equal(
    canServeRankingsWithinCooldown({ ageMs: 6 * 60 * 1000, forceFresh: true, isAdminCaller: false }),
    false
  );

  // Admin fresh=1 respects 2m cooldown
  assert.equal(
    canServeRankingsWithinCooldown({ ageMs: 90 * 1000, forceFresh: true, isAdminCaller: true }),
    true
  );
  assert.equal(
    canServeRankingsWithinCooldown({ ageMs: 150 * 1000, forceFresh: true, isAdminCaller: true }),
    false
  );
});

test('rankings snapshot cache mirrors and preserves masterGroupScoreboards for admin sessions', async () => {
  resetLocalFirstDiagnostics();
  await resetLocalFirstDatabaseForTests();

  const rankingsPayload = {
    globalLeaderboard: [
      {
        userId: 'u-1',
        userName: 'Ada Member',
        position: 1,
        verifiedPoints: 120,
        verifiedActionsCount: 4,
        verifiedBagsAvoided: 4,
      },
    ],
    challengeLeaderboards: { 'ch-1': [] },
    masterChallengeLeaderboards: { 'mc-1': [] },
    masterGroupScoreboards: {
      'mc-1': [
        {
          groupId: 'grp-1',
          groupName: 'Green Squad',
          totalPoints: 120,
          memberCount: 1,
          verifiedSubmissionsCount: 4,
          position: 1,
        },
      ],
    },
    participantCounts: { 'ch-1': 1 },
    generatedAt: new Date().toISOString(),
  };

  await setCachedCategory('rankings', rankingsPayload);
  const restored = await getCachedCategory('rankings', { allowExpired: true });
  assert.ok(restored?.data);
  assert.deepEqual(restored.data.masterGroupScoreboards['mc-1'][0].groupName, 'Green Squad');
});
