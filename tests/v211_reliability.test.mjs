import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  advanceSessionEpoch,
  cleanupAllActiveFirestoreListeners,
  coordinateAccountTransition,
  getActiveFirestoreListenerCount,
  getActiveSessionUid,
  getSessionEpoch,
  isSessionCurrent,
  registerActiveFirestoreListener,
  setActiveSessionUid,
  resetSessionIsolationForTests,
} from '../src/services/auth/sessionIsolation.ts';
import {
  filterAndSortPeerReviewCandidates,
  selectEligiblePeerReviewChallengeIds,
} from '../src/utils/peerReviewUtils.ts';
import {
  CONNECT_FEED_PAGE_SIZE,
  mergeCommunityPostsPage,
} from '../src/utils/connectUtils.ts';
import { mergeAndSortNotifications } from '../src/utils/notificationUtils.ts';
import {
  readUserSnapshot,
  removeUserSnapshot,
  writeUserSnapshot,
} from '../src/utils/offlineSnapshotCache.ts';
import {
  clearFirestoreServiceStatus,
  getCurrentFirestoreServiceStatus,
  reportFirestoreError,
} from '../src/utils/firestoreErrors.ts';

test('sessionIsolation: direct switch unsubscribes all listeners before resetting caches and clearing persistence', async () => {
  resetSessionIsolationForTests();

  const events = [];
  const regUnsubA = registerActiveFirestoreListener(() => events.push('unsub-user-doc'));
  const regUnsubB = registerActiveFirestoreListener(() => events.push('unsub-notif-stream'));
  assert.equal(getActiveFirestoreListenerCount(), 2);

  // Initial boot (null -> uidA) skips IndexedDB teardown
  const bootRes = await coordinateAccountTransition({
    previousUid: null,
    nextUid: 'uid-A',
    clearSnapshots: (uid) => events.push(`clear-snapshots-${uid}`),
    invalidateCaches: () => events.push('reset-caches-A'),
    resetUiState: () => events.push('reset-ui-A'),
    clearPersistence: async () => {
      events.push('clear-persistence-A');
    },
  });

  assert.equal(bootRes.transitioned, false);
  assert.equal(getActiveSessionUid(), 'uid-A');
  assert.equal(isSessionCurrent(bootRes.epoch, 'uid-A'), true);
  assert.equal(events.includes('clear-persistence-A'), false);

  // Re-register active listeners for uid-A (2 pre-existing + 2 new = 4 active listeners)
  events.length = 0;
  registerActiveFirestoreListener(() => events.push('unsub-A1'));
  registerActiveFirestoreListener(() => events.push('unsub-A2'));
  assert.equal(getActiveFirestoreListenerCount(), 4);

  // Direct account switch (uid-A -> uid-B) MUST unsubscribe listeners BEFORE resetUiState/caches & clearPersistence
  const switchRes = await coordinateAccountTransition({
    previousUid: 'uid-A',
    nextUid: 'uid-B',
    clearSnapshots: (uid) => events.push(`clear-snapshots-${uid}`),
    invalidateCaches: () => events.push('reset-caches-B'),
    resetUiState: () => events.push('reset-ui-B'),
    resetLocalPushCache: (uid) => events.push(`reset-push-${uid}`),
    clearPersistence: async () => {
      events.push('clear-persistence-B');
    },
  });

  assert.equal(switchRes.transitioned, true);
  assert.ok(switchRes.epoch > bootRes.epoch);
  assert.equal(getActiveSessionUid(), 'uid-B');
  assert.equal(getActiveFirestoreListenerCount(), 0);
  assert.equal(isSessionCurrent(bootRes.epoch, 'uid-A'), false);
  assert.equal(isSessionCurrent(switchRes.epoch, 'uid-B'), true);

  const resetUiIdx = events.indexOf('reset-ui-B');
  const resetCacheIdx = events.indexOf('reset-caches-B');
  const clearSnapIdx = events.indexOf('clear-snapshots-uid-A');
  const resetPushIdx = events.indexOf('reset-push-uid-A');
  const clearDbIdx = events.indexOf('clear-persistence-B');
  const unsub1Idx = events.indexOf('unsub-A1');
  const unsub2Idx = events.indexOf('unsub-A2');
  assert.ok(unsub1Idx >= 0 && unsub2Idx >= 0);
  assert.ok(unsub1Idx < resetUiIdx && unsub2Idx < resetUiIdx);
  assert.ok(resetUiIdx < clearSnapIdx && clearSnapIdx < resetCacheIdx && resetCacheIdx < resetPushIdx && resetPushIdx < clearDbIdx);

  // Concurrent duplicate call for already-active uid-B skips duplicate persistence wipe
  events.length = 0;
  const dupRes = await coordinateAccountTransition({
    previousUid: 'uid-A',
    nextUid: 'uid-B',
    clearSnapshots: () => events.push('dup-snap'),
    invalidateCaches: () => events.push('dup-reset'),
    resetUiState: () => events.push('dup-ui'),
    clearPersistence: async () => {
      events.push('dup-clear');
    },
  });
  assert.equal(dupRes.transitioned, false);
  assert.deepEqual(events, []);

  // Explicit logout forces teardown
  const logoutRes = await coordinateAccountTransition({
    previousUid: 'uid-B',
    nextUid: null,
    forceTeardown: true,
    clearSnapshots: (uid) => events.push(`logout-snap-${uid}`),
    invalidateCaches: () => events.push('logout-reset'),
    resetUiState: () => events.push('logout-ui'),
    clearPersistence: async () => {
      events.push('logout-clear');
    },
  });
  assert.equal(logoutRes.transitioned, true);
  assert.equal(getActiveSessionUid(), null);
  assert.ok(events.includes('logout-reset'));
  assert.ok(events.includes('logout-clear'));

  regUnsubA();
  regUnsubB();
  cleanupAllActiveFirestoreListeners();
});

test('sessionIsolation: failed login bump invalidates stale async commits via epoch', () => {
  resetSessionIsolationForTests();
  setActiveSessionUid('uid-A');
  const epoch1 = advanceSessionEpoch();
  assert.equal(getSessionEpoch(), epoch1);
  assert.equal(isSessionCurrent(epoch1, 'uid-A'), true);

  setActiveSessionUid('uid-B');
  const epoch2 = advanceSessionEpoch();
  assert.equal(isSessionCurrent(epoch1, 'uid-A'), false);
  assert.equal(isSessionCurrent(epoch2, 'uid-A'), false);
  assert.equal(isSessionCurrent(epoch2, 'uid-B'), true);
});

test('peerReviewUtils: excludes completed historical challenges without obligations while preserving extra >5 reviews, personal subs, and Master group isolation', () => {
  const now = Date.parse('2026-12-11T12:00:00.000Z');
  const challenges = [
    {
      id: 'ch-active',
      title: 'Active Week',
      description: 'Active challenge',
      pointsReward: 20,
      startDate: '2026-12-08T00:00:00.000Z',
      endDate: '2026-12-15T00:00:00.000Z',
      requiredActions: [],
      rules: [],
      status: 'ACTIVE',
      peerReviewEnabled: true,
      createdBy: 'admin',
      createdAt: '2026-12-08T00:00:00.000Z',
    },
    {
      id: 'ch-hist-clean',
      title: 'Historical Completed Clean',
      description: 'Old challenge with no obligation',
      pointsReward: 15,
      startDate: '2026-11-01T00:00:00.000Z',
      endDate: '2026-11-08T00:00:00.000Z',
      requiredActions: [],
      rules: [],
      status: 'COMPLETED',
      peerReviewEnabled: true,
      createdBy: 'admin',
      createdAt: '2026-11-01T00:00:00.000Z',
    },
    {
      id: 'ch-hist-held',
      title: 'Historical With Open Obligation',
      description: 'Old challenge where reviewer still owes votes',
      pointsReward: 25,
      startDate: '2026-11-10T00:00:00.000Z',
      endDate: '2026-11-17T00:00:00.000Z',
      requiredActions: [],
      rules: [],
      status: 'COMPLETED',
      peerReviewEnabled: true,
      createdBy: 'admin',
      createdAt: '2026-11-10T00:00:00.000Z',
    },
    {
      id: 'ch-master',
      title: 'Master Challenge',
      description: 'Master team challenge',
      pointsReward: 30,
      startDate: '2026-12-09T00:00:00.000Z',
      endDate: '2026-12-16T00:00:00.000Z',
      requiredActions: [],
      rules: [],
      status: 'ACTIVE',
      peerReviewEnabled: true,
      isMasterChallenge: true,
      challengeType: 'MASTER',
      createdBy: 'admin',
      createdAt: '2026-12-09T00:00:00.000Z',
    },
  ];

  const ownSubmissions = [
    {
      id: 'own-held',
      userId: 'me',
      userName: 'Me',
      userEmail: 'me@example.com',
      challengeId: 'ch-hist-held',
      peerReviewEnabled: true,
      pointsEntitlementStatus: 'PENDING_OBLIGATION',
      peerReviewStatus: 'AWAITING_OBLIGATION',
      status: 'PENDING',
      actionType: 'USED_REUSABLE_BAG',
      description: 'Held submission',
      evidenceUrl: 'https://example.com/1.jpg',
      submittedAt: '2026-11-12T00:00:00.000Z',
    },
  ];

  const ownVotes = [
    {
      id: 'v1',
      submissionId: 'sub-already-voted',
      challengeId: 'ch-active',
      reviewerId: 'me',
      reviewerName: 'Me',
      decision: 'APPROVE',
      createdAt: '2026-12-10T00:00:00.000Z',
    },
  ];

  const { eligibleChallengeIds } = selectEligiblePeerReviewChallengeIds({
    challenges,
    ownSubmissions,
    ownVotes,
    selfIds: new Set(['me']),
    nowMs: now,
  });

  assert.equal(eligibleChallengeIds.includes('ch-active'), true);
  assert.equal(eligibleChallengeIds.includes('ch-master'), true);
  assert.equal(eligibleChallengeIds.includes('ch-hist-held'), true);
  assert.equal(eligibleChallengeIds.includes('ch-hist-clean'), false);

  const submissions = [
    ...ownSubmissions,
    {
      id: 'sub-personal',
      userId: 'other-1',
      userName: 'Alice',
      submissionCategory: 'PERSONAL',
      status: 'PENDING',
      peerReviewCompletedCount: 0,
      actionType: 'USED_REUSABLE_BAG',
      description: 'Personal tote',
      evidenceUrl: 'https://example.com/p.jpg',
      submittedAt: '2026-12-11T08:00:00.000Z',
    },
    {
      id: 'sub-active-under5',
      userId: 'other-2',
      userName: 'Bob',
      challengeId: 'ch-active',
      submissionCategory: 'CHALLENGE',
      peerReviewEnabled: true,
      status: 'PENDING',
      peerReviewCompletedCount: 2,
      actionType: 'USED_REUSABLE_BAG',
      description: 'Under 5',
      evidenceUrl: 'https://example.com/a.jpg',
      submittedAt: '2026-12-11T09:00:00.000Z',
    },
    {
      id: 'sub-active-over5',
      userId: 'other-3',
      userName: 'Carol',
      challengeId: 'ch-active',
      submissionCategory: 'CHALLENGE',
      peerReviewEnabled: true,
      status: 'APPROVED',
      peerReviewCompletedCount: 6,
      actionType: 'USED_REUSABLE_BAG',
      description: 'Extra >5 review still allowed',
      evidenceUrl: 'https://example.com/b.jpg',
      submittedAt: '2026-12-10T09:00:00.000Z',
    },
    {
      id: 'sub-hist-clean',
      userId: 'other-4',
      userName: 'Dan',
      challengeId: 'ch-hist-clean',
      submissionCategory: 'CHALLENGE',
      peerReviewEnabled: true,
      status: 'PENDING',
      peerReviewCompletedCount: 1,
      actionType: 'USED_REUSABLE_BAG',
      description: 'Should be excluded from historical clean challenge',
      evidenceUrl: 'https://example.com/h.jpg',
      submittedAt: '2026-11-05T00:00:00.000Z',
    },
    {
      id: 'sub-master-same-group',
      userId: 'other-5',
      userName: 'Eve',
      challengeId: 'ch-master',
      submissionCategory: 'CHALLENGE',
      peerReviewEnabled: true,
      isMasterChallenge: true,
      masterGroupId: 'grp-1',
      status: 'PENDING',
      peerReviewCompletedCount: 0,
      actionType: 'USED_REUSABLE_BAG',
      description: 'Same master group excluded',
      evidenceUrl: 'https://example.com/m1.jpg',
      submittedAt: '2026-12-11T07:00:00.000Z',
    },
    {
      id: 'sub-master-other-group',
      userId: 'other-6',
      userName: 'Frank',
      challengeId: 'ch-master',
      submissionCategory: 'CHALLENGE',
      peerReviewEnabled: true,
      isMasterChallenge: true,
      masterGroupId: 'grp-2',
      status: 'PENDING',
      peerReviewCompletedCount: 1,
      actionType: 'USED_REUSABLE_BAG',
      description: 'Other master group included',
      evidenceUrl: 'https://example.com/m2.jpg',
      submittedAt: '2026-12-11T06:00:00.000Z',
    },
    {
      id: 'sub-overridden',
      userId: 'other-7',
      userName: 'Grace',
      challengeId: 'ch-active',
      submissionCategory: 'CHALLENGE',
      peerReviewEnabled: true,
      peerReviewStatus: 'OVERRIDDEN',
      status: 'APPROVED',
      peerReviewCompletedCount: 1,
      actionType: 'USED_REUSABLE_BAG',
      description: 'Overridden excluded',
      evidenceUrl: 'https://example.com/o.jpg',
      submittedAt: '2026-12-11T05:00:00.000Z',
    },
  ];

  const { eligibleToReview, obligations } = filterAndSortPeerReviewCandidates({
    submissions,
    ownSubmissions,
    ownVotes,
    challenges,
    myMasterRegs: [
      {
        id: 'ch-master_me',
        challengeId: 'ch-master',
        userId: 'me',
        groupRecordId: 'grp-1',
        groupName: 'Group 1',
        registeredAt: '2026-12-09T00:00:00.000Z',
      },
    ],
    selfIds: new Set(['me']),
    selfEmails: new Set(['me@example.com']),
    nowMs: now,
  });

  const ids = eligibleToReview.map((s) => s.id);
  assert.equal(ids.includes('sub-personal'), true);
  assert.equal(ids.includes('sub-active-under5'), true);
  assert.equal(ids.includes('sub-active-over5'), true);
  assert.equal(ids.includes('sub-master-other-group'), true);
  assert.equal(ids.includes('sub-hist-clean'), false);
  assert.equal(ids.includes('sub-master-same-group'), false);
  assert.equal(ids.includes('sub-overridden'), false);
  assert.equal(ids.includes('own-held'), false);

  // Under-5 submissions come before >=5 extra-review submissions
  assert.ok(ids.indexOf('sub-active-under5') < ids.indexOf('sub-active-over5'));
  assert.deepEqual(obligations['ch-hist-held'], {
    completed: 0,
    required: 5,
    challengeTitle: 'Historical With Open Obligation',
  });
});

test('connectUtils: cursor pagination merges pages cleanly without duplicates and keeps pinned posts first', () => {
  assert.equal(CONNECT_FEED_PAGE_SIZE, 25);

  const page1 = [
    {
      id: 'p-old-pinned',
      userId: 'u1',
      userName: 'Admin',
      userRole: 'ADMIN',
      title: 'Pinned Announcement',
      content: 'Rules',
      category: 'INITIATIVE',
      isPinned: true,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'p-newest',
      userId: 'u2',
      userName: 'User 2',
      userRole: 'REGISTERED_USER',
      userProfileImageUrl: 'https://cdn.example.com/u2.jpg',
      title: 'Newest',
      content: 'Hello',
      category: 'DISCUSSION',
      createdAt: '2026-12-11T10:00:00.000Z',
    },
  ];

  const page2 = [
    {
      id: 'p-newest',
      userId: 'u2',
      userName: 'User 2',
      userRole: 'REGISTERED_USER',
      title: 'Newest',
      content: 'Hello updated',
      category: 'DISCUSSION',
      createdAt: '2026-12-11T10:00:00.000Z',
    },
    {
      id: 'p-older',
      userId: 'u3',
      userName: 'User 3',
      userRole: 'REGISTERED_USER',
      title: 'Older Post',
      content: 'Archive',
      category: 'ACHIEVEMENT',
      createdAt: '2026-12-05T08:00:00.000Z',
    },
  ];

  const merged = mergeCommunityPostsPage(page1, page2);
  assert.deepEqual(
    merged.map((p) => p.id),
    ['p-old-pinned', 'p-newest', 'p-older']
  );
  assert.equal(merged[1].content, 'Hello updated');
  assert.equal(merged[1].userProfileImageUrl, 'https://cdn.example.com/u2.jpg');
});

test('notificationUtils: merges Firestore and API notifications without duplicates, sorted newest-first', () => {
  const fsNotifs = [
    {
      id: 'n-1',
      userId: 'uid-A',
      title: 'Approved',
      message: 'Points credited',
      type: 'POINTS_AWARDED',
      read: true,
      createdAt: '2026-12-11T09:00:00.000Z',
    },
  ];
  const apiNotifs = [
    {
      id: 'n-1',
      userId: 'uid-A',
      title: 'Approved',
      message: 'Points credited',
      type: 'POINTS_AWARDED',
      read: false,
      createdAt: '2026-12-11T09:00:00.000Z',
    },
    {
      id: 'n-2',
      userId: 'uid-A',
      title: 'New Challenge',
      message: 'Join today',
      type: 'NEW_CHALLENGE',
      read: false,
      createdAt: '2026-12-11T11:00:00.000Z',
    },
  ];

  const merged = mergeAndSortNotifications(fsNotifs, apiNotifs);
  assert.deepEqual(
    merged.map((n) => n.id),
    ['n-2', 'n-1']
  );
  assert.equal(merged[1].read, true);
});

test('offlineSnapshotCache + quota status isolate per-user cached snapshots and flag quota exhaustion', () => {
  clearFirestoreServiceStatus();
  writeUserSnapshot('uid-A', {
    masterRegistrations: [
      {
        id: 'reg-A',
        challengeId: 'ch-m',
        userId: 'uid-A',
        groupRecordId: 'grp-A',
        groupName: 'Alpha',
        registeredAt: '2026-12-10T00:00:00.000Z',
      },
    ],
  });
  writeUserSnapshot('uid-B', {
    masterRegistrations: [
      {
        id: 'reg-B',
        challengeId: 'ch-m',
        userId: 'uid-B',
        groupRecordId: 'grp-B',
        groupName: 'Beta',
        registeredAt: '2026-12-10T00:00:00.000Z',
      },
    ],
  });

  assert.equal(readUserSnapshot('uid-A')?.masterRegistrations?.[0].groupName, 'Alpha');
  assert.equal(readUserSnapshot('uid-B')?.masterRegistrations?.[0].groupName, 'Beta');
  removeUserSnapshot('uid-A');
  assert.equal(readUserSnapshot('uid-A'), null);
  assert.equal(readUserSnapshot('uid-B')?.masterRegistrations?.[0].groupName, 'Beta');
  removeUserSnapshot('uid-B');

  reportFirestoreError({ code: 'resource-exhausted', message: 'Quota exceeded' }, 'test-quota');
  assert.equal(getCurrentFirestoreServiceStatus()?.isQuota, true);
  clearFirestoreServiceStatus();
});

test('Firestore client avoids multi-tab persistentMultipleTabManager crash (#10558 / b815) and guards onSnapshot listeners behind Firebase Auth UID', () => {
  const persistenceClientSrc = fs.readFileSync(
    path.resolve('src/services/firebase/firestorePersistenceClient.ts'),
    'utf8'
  );
  const authContextSrc = fs.readFileSync(path.resolve('src/services/auth/AuthContext.tsx'), 'utf8');
  const notificationCenterSrc = fs.readFileSync(
    path.resolve('src/components/NotificationCenter.tsx'),
    'utf8'
  );
  const firestoreServiceSrc = fs.readFileSync(
    path.resolve('src/services/firebase/firestoreService.ts'),
    'utf8'
  );

  // Must not configure persistentMultipleTabManager() which triggers removeAndCleanupTarget -> b815 in Firebase 12.19.0
  assert.equal(/\bpersistentMultipleTabManager\s*\(/.test(persistenceClientSrc), false);
  assert.match(persistenceClientSrc, /localCache:\s*memoryLocalCache\(\)/);
  assert.match(persistenceClientSrc, /isBrowserEnv[\s\S]*experimentalForceLongPolling:\s*true/);

  // Must require auth.currentUser.uid before attaching Firestore onSnapshot listeners
  assert.match(authContextSrc, /const authUid = auth\?\.currentUser\?\.uid;\s*if \(!authUid\) return;/);
  assert.match(authContextSrc, /permission-denied/);
  assert.match(
    notificationCenterSrc,
    /if\s*\(\s*isOptimisticSession\s*\|\|\s*!auth\?\.currentUser\?\.uid\s*\)\s*\{\s*return;\s*\}/
  );
  assert.match(
    firestoreServiceSrc,
    /export function subscribeToUserDoc[\s\S]*?!auth\?\.currentUser\?\.uid/
  );
  assert.match(
    firestoreServiceSrc,
    /export function subscribeToUserNotificationsInFirestore[\s\S]*?const cleanIds = \[authUid\];/
  );
});

test('Messaging, IndexedDB fallback, and listener teardown prevent b815, messaging/unsupported-browser, and IDB full-disk crashes', () => {
  const messagingSrc = fs.readFileSync(path.resolve('src/services/firebase/messagingService.ts'), 'utf8');
  const idbStoreSrc = fs.readFileSync(path.resolve('src/services/localFirst/indexedDbStore.ts'), 'utf8');
  const authContextSrc = fs.readFileSync(path.resolve('src/services/auth/AuthContext.tsx'), 'utf8');
  const firebaseConfigSrc = fs.readFileSync(path.resolve('src/services/firebase/firebaseConfig.ts'), 'utf8');
  const firestoreServiceSrc = fs.readFileSync(
    path.resolve('src/services/firebase/firestoreService.ts'),
    'utf8'
  );

  // Messaging must not initialize Firebase Messaging in iframes or without granted permission or failing IDB
  assert.match(
    messagingSrc,
    /subscribeForegroundPushMessages[\s\S]*?if\s*\(\s*isEmbeddedIframe\(\)\s*\|\|\s*!hasBasicPushApis\(\)\s*\|\|\s*getPushPermissionStatus\(\)\s*!==\s*'granted'\s*\)/
  );
  assert.match(messagingSrc, /canOpenIndexedDbForMessaging/);

  // IndexedDB store must disable IDB on connection close/error/abort and avoid localStorage writes in diagnostics
  assert.match(idbStoreSrc, /db\.onclose\s*=\s*\(\)\s*=>\s*\{\s*disableIndexedDb\(\);\s*\}/);
  assert.match(idbStoreSrc, /tx\.onerror\s*=\s*\(\)\s*=>\s*\{\s*disableIndexedDb\(\);/);
  assert.match(idbStoreSrc, /putDiagnosticRecord[\s\S]*?memoryFallback\.set\(/);

  // firebaseConfig must not invoke clearIndexedDbPersistence when running memoryLocalCache()
  assert.equal(/\bclearIndexedDbPersistence\b/.test(firebaseConfigSrc), false);

  // AuthContext must defer onSnapshot for StrictMode & clean up listeners before firebaseSignOut(auth)
  assert.match(authContextSrc, /const attachTimer = setTimeout\([\s\S]*?clearTimeout\(attachTimer\)/);
  assert.match(
    authContextSrc,
    /const logout = async \(\) => \{[\s\S]*?cleanupAllActiveFirestoreListeners\(\);[\s\S]*?firebaseSignOut\(auth\)/
  );

  // Public user reads must short-circuit when auth.currentUser is null
  assert.match(
    firestoreServiceSrc,
    /getCachedPublicUserFromFirestore[\s\S]*?if\s*\(\s*!auth\?\.currentUser\s*\)\s*return\s+previousCached\?\.data\s*\?\?\s*null;/
  );
  assert.match(
    firestoreServiceSrc,
    /batchGetPublicUsersFromFirestore[\s\S]*?if\s*\(\s*missingIds\.length\s*===\s*0\s*\|\|\s*!db\s*\|\|\s*!auth\?\.currentUser\s*\|\|\s*isQuotaCircuitOpen\(\)\s*\)/
  );
});

