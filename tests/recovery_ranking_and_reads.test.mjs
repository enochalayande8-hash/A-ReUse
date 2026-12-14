import test from 'node:test';
import assert from 'node:assert/strict';

import { recoverUserAccountRecords } from '../api/_lib/userRecovery.ts';
import {
  formatAccountCreatedDate,
  parseValidIsoTimestamp,
  pickEarliestValidIsoDate,
} from '../src/utils/dateUtils.ts';
import { assignCompetitionRanks } from '../src/utils/rankingUtils.ts';
import {
  canServeRankingsWithinCooldown,
  computeRankingsContentDigest,
  computeRankingsPayloadFromCollections,
  decideSnapshotWriteAction,
  RANKINGS_AUTO_FRESH_COOLDOWN_MS,
} from '../api/rankings.ts';
import { evaluatePushTokenRegistrationWrites } from '../api/_lib/notificationHandlers.ts';
import { computeBadgeSyncUserPatch } from '../api/badges/sync.ts';
import {
  CACHE_POLICIES,
  getLocalFirstDiagnostics,
  recordFirestoreReadDocs,
  recordFirestoreReadOrigin,
  recordFirestoreRequest,
  recordFirestoreWriteOrigin,
  resetLocalFirstDiagnostics,
  sanitizeUsersForPublicDirectory,
} from '../src/services/localFirst/index.ts';

test('recoverUserAccountRecords restores earliest creation date and missing emails without overwriting valid earlier dates', () => {
  const outcome = recoverUserAccountRecords({
    users: [
      {
        id: 'u-1',
        fullName: 'First Admin',
        // Suspect overwritten date from Dec 9 2026
        createdAt: '2026-12-09T10:00:00.000Z',
        email: 'first@example.org',
      },
      {
        id: 'u-2',
        fullName: 'Missing Email Member',
        createdAt: 'Invalid Date',
      },
      {
        id: 'u-3',
        fullName: 'Submission Proven Member',
        createdAt: null,
        termsAcceptedAt: '2026-04-12T08:00:00.000Z',
      },
      {
        id: 'u-4',
        fullName: 'Pre2020 Epoch Guard',
        createdAt: 0,
        email: 'epoch@example.org',
      },
    ],
    authUsers: [
      {
        uid: 'u-1',
        email: 'first@example.org',
        creationTime: '2025-11-02T09:15:00.000Z',
      },
      {
        uid: 'u-2',
        email: 'member2@example.org',
        creationTime: '2026-01-18T14:30:00.000Z',
      },
    ],
    submissions: [
      {
        userId: 'u-3',
        userEmail: 'sub3@example.org',
        submittedAt: '2026-03-01T12:00:00.000Z',
      },
    ],
    admins: [
      {
        id: 'u-4',
        email: 'epoch@example.org',
        createdAt: '2026-02-05T07:00:00.000Z',
      },
    ],
    nowIso: '2026-12-14T00:00:00.000Z',
  });

  assert.equal(outcome.emailsRecoveredCount, 2);
  assert.equal(outcome.datesRecoveredCount, 4);

  const byId = new Map(outcome.recoveredUsers.map((u) => [u.id, u]));
  assert.equal(byId.get('u-1')?.createdAt, '2025-11-02T09:15:00.000Z');
  assert.equal(byId.get('u-2')?.email, 'member2@example.org');
  assert.equal(byId.get('u-2')?.createdAt, '2026-01-18T14:30:00.000Z');
  assert.equal(byId.get('u-3')?.email, 'sub3@example.org');
  assert.equal(byId.get('u-3')?.createdAt, '2026-03-01T12:00:00.000Z');
  assert.equal(byId.get('u-4')?.createdAt, '2026-02-05T07:00:00.000Z');
});

test('dateUtils parses Firestore timestamp variants and returns dash instead of Invalid Date', () => {
  assert.equal(formatAccountCreatedDate(undefined), '—');
  assert.equal(formatAccountCreatedDate(''), '—');
  assert.equal(formatAccountCreatedDate('Invalid Date'), '—');
  assert.equal(formatAccountCreatedDate(0), '—');
  assert.equal(parseValidIsoTimestamp('1970-01-01T00:00:00.000Z'), null);

  const secTs = parseValidIsoTimestamp({ _seconds: 1767225600 });
  assert.ok(secTs !== null && secTs > Date.UTC(2025, 0, 1));
  assert.notEqual(formatAccountCreatedDate({ _seconds: 1767225600 }), 'Invalid Date');

  const earliest = pickEarliestValidIsoDate([
    'Invalid Date',
    '2026-12-09T00:00:00.000Z',
    '2026-02-10T11:30:00.000Z',
  ]);
  assert.equal(earliest, '2026-02-10T11:30:00.000Z');
});

test('registeredUsers cache version is bumped and public directory sanitizer omits email addresses', () => {
  assert.ok(CACHE_POLICIES.registeredUsers.version >= 2);
  const sanitized = sanitizeUsersForPublicDirectory([
    {
      id: 'u-10',
      fullName: 'Public User',
      email: 'private@example.org',
      role: 'MEMBER',
      verifiedPoints: 20,
      verifiedActionsCount: 2,
      verifiedBagsAvoided: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ]);
  assert.equal(sanitized.length, 1);
  assert.equal(sanitized[0].email, '');
});

test('assignCompetitionRanks and computeRankingsPayloadFromCollections assign overlapping ranks for tied scores', () => {
  const ranked = assignCompetitionRanks(
    [
      { name: 'A', pts: 40 },
      { name: 'B', pts: 10 },
      { name: 'C', pts: 10 },
      { name: 'D', pts: 5 },
    ],
    (x) => x.pts,
    (x, rank) => ({ ...x, rank })
  );
  assert.deepEqual(
    ranked.map((x) => x.rank),
    [1, 2, 2, 4]
  );

  const payload = computeRankingsPayloadFromCollections({
    users: [
      { id: 'u1', fullName: 'Leader', verifiedPoints: 40, verifiedActionsCount: 4, verifiedBagsAvoided: 4 },
      { id: 'u2', fullName: 'Tie One', verifiedPoints: 10, verifiedActionsCount: 1, verifiedBagsAvoided: 1 },
      { id: 'u3', fullName: 'Tie Two', verifiedPoints: 10, verifiedActionsCount: 1, verifiedBagsAvoided: 1 },
      { id: 'u4', fullName: 'Fourth', verifiedPoints: 5, verifiedActionsCount: 1, verifiedBagsAvoided: 1 },
    ],
    challenges: [
      { id: 'ch-1', isMasterChallenge: false },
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
      { challengeId: 'ch-1', userId: 'u1', status: 'APPROVED', creditedPoints: 30, bagsCountCredited: 3 },
      { challengeId: 'ch-1', userId: 'u2', status: 'APPROVED', creditedPoints: 10, bagsCountCredited: 1 },
      { challengeId: 'ch-1', userId: 'u3', status: 'APPROVED', creditedPoints: 10, bagsCountCredited: 1 },
      { challengeId: 'ch-1', userId: 'u4', status: 'APPROVED', creditedPoints: 5, bagsCountCredited: 1 },
      {
        challengeId: 'ch-child',
        masterContainerId: 'mc-1',
        userId: 'u1',
        status: 'APPROVED',
        creditedPoints: 25,
        bagsCountCredited: 2,
      },
      {
        challengeId: 'ch-child',
        masterContainerId: 'mc-1',
        userId: 'u2',
        status: 'APPROVED',
        creditedPoints: 15,
        bagsCountCredited: 1,
      },
      {
        challengeId: 'ch-child',
        masterContainerId: 'mc-1',
        userId: 'u3',
        status: 'APPROVED',
        creditedPoints: 15,
        bagsCountCredited: 1,
      },
    ],
  });

  assert.deepEqual(
    payload.globalLeaderboard.map((e) => e.position),
    [1, 2, 2, 4]
  );
  assert.deepEqual(
    payload.challengeLeaderboards['ch-1'].map((e) => e.position),
    [1, 2, 2, 4]
  );
  assert.deepEqual(
    payload.masterChallengeLeaderboards['mc-1'].map((e) => e.position),
    [1, 2, 2]
  );
  assert.deepEqual(
    payload.masterGroupScoreboards['mc-1'].map((g) => g.rank),
    [1, 2, 2]
  );
});

test('canServeRankingsWithinCooldown blocks automatic fresh=1 full scans within 10m even for admin callers', () => {
  assert.equal(RANKINGS_AUTO_FRESH_COOLDOWN_MS, 10 * 60 * 1000);

  // Automatic/background fresh=1 (manualBypass: false) is blocked for 10m even for admins
  assert.equal(
    canServeRankingsWithinCooldown({
      ageMs: 6 * 60 * 1000,
      forceFresh: true,
      isAdminCaller: true,
      manualBypass: false,
    }),
    true
  );
  assert.equal(
    canServeRankingsWithinCooldown({
      ageMs: 11 * 60 * 1000,
      forceFresh: true,
      isAdminCaller: true,
      manualBypass: false,
    }),
    false
  );

  // Manual admin refresh (manualBypass: true) honors 2m admin cooldown
  assert.equal(
    canServeRankingsWithinCooldown({
      ageMs: 3 * 60 * 1000,
      forceFresh: true,
      isAdminCaller: true,
      manualBypass: true,
    }),
    false
  );
});

test('observability tracks per-origin Firestore requests and doc counts accurately', () => {
  resetLocalFirstDiagnostics();

  recordFirestoreRequest('fetchAdmins');
  recordFirestoreReadDocs(4, 'fetchAdmins');
  recordFirestoreReadOrigin('userSubmissions_delta', 3, true);
  recordFirestoreReadOrigin('userSubmissions_delta', 2, true);

  const snap = getLocalFirstDiagnostics();
  assert.equal(snap.firestoreReadDocsEstimated, 9);
  assert.deepEqual(snap.firestoreReadsByOrigin.fetchAdmins, { requests: 1, docs: 4 });
  assert.deepEqual(snap.firestoreReadsByOrigin.userSubmissions_delta, { requests: 2, docs: 5 });

  resetLocalFirstDiagnostics();
  const cleared = getLocalFirstDiagnostics();
  assert.equal(cleared.firestoreReadDocsEstimated, 0);
  assert.deepEqual(cleared.firestoreReadsByOrigin, {});
});

test('evaluatePushTokenRegistrationWrites skips redundant writes when token and user already match', () => {
  const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
  const unchanged = evaluatePushTokenRegistrationWrites({
    existingTokenData: {
      userId: 'u1',
      token: 'tok-abc',
      platform: 'ChromeAndroid',
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
    existingUserData: {
      fcmTokens: ['tok-abc'],
      pushNotificationsEnabled: true,
    },
    callerUid: 'u1',
    rawToken: 'tok-abc',
    platform: 'ChromeAndroid',
    nowMs,
  });
  assert.deepEqual(unchanged, {
    conflictOwner: false,
    writeTokenDoc: false,
    writeUserDoc: false,
  });

  const userMissingFlag = evaluatePushTokenRegistrationWrites({
    existingTokenData: {
      userId: 'u1',
      token: 'tok-abc',
      platform: 'ChromeAndroid',
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
    existingUserData: {
      fcmTokens: ['tok-abc'],
      pushNotificationsEnabled: false,
    },
    callerUid: 'u1',
    rawToken: 'tok-abc',
    platform: 'ChromeAndroid',
    nowMs,
  });
  assert.deepEqual(userMissingFlag, {
    conflictOwner: false,
    writeTokenDoc: false,
    writeUserDoc: true,
  });

  const conflict = evaluatePushTokenRegistrationWrites({
    existingTokenData: { userId: 'other-user', token: 'tok-abc', platform: 'web' },
    existingUserData: null,
    callerUid: 'u1',
    rawToken: 'tok-abc',
    platform: 'web',
    nowMs,
  });
  assert.equal(conflict.conflictOwner, true);
  assert.equal(conflict.writeTokenDoc, false);
  assert.equal(conflict.writeUserDoc, false);
});

test('computeRankingsContentDigest ignores generatedAt and decideSnapshotWriteAction skips unchanged payloads', () => {
  const digestA = computeRankingsContentDigest({
    globalLeaderboard: [{ userId: 'u1', verifiedPoints: 40 }],
    challengeLeaderboards: { c1: [] },
    masterChallengeLeaderboards: {},
    masterGroupScoreboards: {},
    participantCounts: { c1: 1 },
    generatedAt: '2026-12-14T00:00:00.000Z',
  });
  const digestB = computeRankingsContentDigest({
    globalLeaderboard: [{ userId: 'u1', verifiedPoints: 40 }],
    challengeLeaderboards: { c1: [] },
    masterChallengeLeaderboards: {},
    masterGroupScoreboards: {},
    participantCounts: { c1: 1 },
    generatedAt: '2026-12-14T01:00:00.000Z',
  });
  assert.equal(digestA, digestB);

  const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
  assert.equal(
    decideSnapshotWriteAction({
      nextDigest: digestA,
      previousDigest: digestB,
      nowMs,
      lastSavedAtMs: nowMs - 5 * 60 * 1000,
    }),
    'SKIP'
  );
  assert.equal(
    decideSnapshotWriteAction({
      nextDigest: digestA,
      previousDigest: digestB,
      nowMs,
      lastSavedAtMs: nowMs - 20 * 60 * 1000,
    }),
    'TOUCH_META'
  );
  assert.equal(
    decideSnapshotWriteAction({
      nextDigest: 'different-digest',
      previousDigest: digestB,
      nowMs,
      lastSavedAtMs: nowMs - 5 * 60 * 1000,
    }),
    'FULL_WRITE'
  );
});

test('computeBadgeSyncUserPatch skips idle writes and omits unchanged earnedBadges array', () => {
  const existingBadges = [{ badgeId: 'first_action', title: 'First Action' }];
  const noOp = computeBadgeSyncUserPatch({
    userData: {
      verifiedActionsCount: 2,
      verifiedBagsAvoided: 2,
      verifiedPoints: 20,
      earnedBadges: existingBadges,
      streakCount: 2,
      lastVerifiedActionDate: '2026-12-13',
      lastBadgeSyncSig: '2|2|20|1',
      cachedPeerReviewCount: 3,
      cachedCommunityPostsCount: 1,
    },
    mergedBadges: existingBadges,
    newlyUnlockedCount: 0,
    peerReviewCount: 3,
    communityPostsCount: 1,
    streakCount: 2,
    lastVerifiedActionDate: '2026-12-13',
    nowIso: '2026-12-14T12:00:00.000Z',
  });
  assert.equal(noOp.needsUserUpdate, false);
  assert.equal(noOp.updatePayload, null);

  const countChangedOnly = computeBadgeSyncUserPatch({
    userData: {
      verifiedActionsCount: 2,
      verifiedBagsAvoided: 2,
      verifiedPoints: 20,
      earnedBadges: existingBadges,
      streakCount: 2,
      lastVerifiedActionDate: '2026-12-13',
      lastBadgeSyncSig: '2|2|20|1',
      cachedPeerReviewCount: 3,
      cachedCommunityPostsCount: 1,
    },
    mergedBadges: existingBadges,
    newlyUnlockedCount: 0,
    peerReviewCount: 4,
    communityPostsCount: 1,
    streakCount: 2,
    lastVerifiedActionDate: '2026-12-13',
    nowIso: '2026-12-14T12:00:00.000Z',
  });
  assert.equal(countChangedOnly.needsUserUpdate, true);
  assert.equal(countChangedOnly.updatePayload?.cachedPeerReviewCount, 4);
  assert.equal('earnedBadges' in (countChangedOnly.updatePayload || {}), false);

  const unlockedBadge = computeBadgeSyncUserPatch({
    userData: {
      verifiedActionsCount: 2,
      verifiedBagsAvoided: 2,
      verifiedPoints: 20,
      earnedBadges: existingBadges,
      streakCount: 2,
      lastVerifiedActionDate: '2026-12-13',
      lastBadgeSyncSig: '2|2|20|1',
      cachedPeerReviewCount: 4,
      cachedCommunityPostsCount: 1,
    },
    mergedBadges: [...existingBadges, { badgeId: 'peer_helper', title: 'Peer Helper' }],
    newlyUnlockedCount: 1,
    peerReviewCount: 5,
    communityPostsCount: 1,
    streakCount: 2,
    lastVerifiedActionDate: '2026-12-13',
    nowIso: '2026-12-14T12:00:00.000Z',
  });
  assert.equal(unlockedBadge.needsUserUpdate, true);
  assert.equal(Array.isArray(unlockedBadge.updatePayload?.earnedBadges), true);
  assert.equal(unlockedBadge.updatePayload?.earnedBadges.length, 2);
});

test('observability tracks per-origin Firestore write requests and doc counts accurately', () => {
  resetLocalFirstDiagnostics();
  recordFirestoreWriteOrigin('pushTokenSave', 2);
  recordFirestoreWriteOrigin('updateUserProfile', 1);
  recordFirestoreWriteOrigin('pushTokenSave', 2);

  const snap = getLocalFirstDiagnostics();
  assert.equal(snap.firestoreWriteDocsEstimated, 5);
  assert.deepEqual(snap.firestoreWritesByOrigin.pushTokenSave, { requests: 2, docs: 4 });
  assert.deepEqual(snap.firestoreWritesByOrigin.updateUserProfile, { requests: 1, docs: 1 });
});
