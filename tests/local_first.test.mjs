import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildOptimisticDisplayUser,
  clearActiveDisplayProfileHint,
  clearAllUserLocalData,
  clearConnectDraft,
  clearProfileDraft,
  clearProofDraft,
  clearUserLocalData,
  createOperationId,
  enforceStorageBudget,
  enqueueOfflineAction,
  flushPendingActions,
  getCachedCategory,
  getLocalFirstDiagnostics,
  getUserActionQueue,
  persistActiveDisplayProfileHint,
  processSingleQueuedAction,
  readActiveDisplayProfileHint,
  readConnectDraft,
  readOrFetchCategory,
  readProfileDraft,
  readProofDraft,
  registerQueueProcessor,
  resetLocalFirstDatabaseForTests,
  resetLocalFirstDiagnostics,
  saveConnectDraft,
  saveProfileDraft,
  saveProofDraft,
  setCachedCategory,
  STATUS_LABELS,
  updateQueuedActionStatus,
} from '../src/services/localFirst/index.ts';

async function resetState() {
  resetLocalFirstDiagnostics();
  await resetLocalFirstDatabaseForTests();
  clearActiveDisplayProfileHint();
}

test('cacheManager: isolates public and private caches, strips PII, and clears user data on logout/switch', async () => {
  await resetState();

  await setCachedCategory('challenges', [
    {
      id: 'ch-public-1',
      title: 'Plastic-Free Week',
      description: 'Use reusable bags for 7 days',
      startDate: '2026-12-01',
      endDate: '2026-12-08',
      rules: [],
      requiredActions: [],
      pointsReward: 50,
      eligibilityRequirements: 'All members',
      status: 'ACTIVE',
      createdAt: '2026-12-01T00:00:00.000Z',
      createdBy: 'admin',
      isMasterChallenge: true,
      challengeType: 'MASTER',
    },
  ]);

  await setCachedCategory(
    'userSubmissions',
    [
      {
        id: 'sub-user-a',
        userId: 'uid-A',
        userName: 'Alice',
        userEmail: 'alice@secret.test',
        actionType: 'USED_REUSABLE_BAG',
        description: 'Tote bag grocery run',
        evidenceUrl: 'https://res.cloudinary.com/demo/image/upload/v1/tote.jpg',
        submittedAt: '2026-12-02T10:00:00.000Z',
        status: 'PENDING',
      },
    ],
    { uid: 'uid-A' }
  );

  // User B cannot see User A's cached submissions
  const userBSubs = await getCachedCategory('userSubmissions', { uid: 'uid-B' });
  assert.equal(userBSubs, null);

  // User A email PII is stripped in cached submissions
  const userASubs = await getCachedCategory('userSubmissions', { uid: 'uid-A' });
  assert.ok(userASubs);
  assert.equal(userASubs.data.length, 1);
  assert.equal(userASubs.data[0].userEmail, '');

  // Logout / account switch for uid-A removes User A private cache while preserving public cache
  await clearUserLocalData('uid-A');
  assert.equal(await getCachedCategory('userSubmissions', { uid: 'uid-A' }), null);
  const pubAfterLogout = await getCachedCategory('challenges');
  assert.ok(pubAfterLogout);
  assert.equal(pubAfterLogout.data.length, 1);

  await clearAllUserLocalData();
});

test('cacheManager: readOrFetchCategory deduplicates concurrent flights and preserves stale cache on failure', async () => {
  await resetState();

  let fetchCalls = 0;
  const fetcher = async () => {
    fetchCalls += 1;
    await new Promise((r) => setTimeout(r, 15));
    return [{ id: 'p-1', title: 'Bottle Prize' }];
  };

  // Concurrent calls share a single network flight
  const [res1, res2] = await Promise.all([
    readOrFetchCategory({ category: 'prizes', fetcher }),
    readOrFetchCategory({ category: 'prizes', fetcher }),
  ]);

  assert.equal(fetchCalls, 1);
  assert.equal(res1.data.length, 1);
  assert.equal(res2.data.length, 1);

  // Subsequent read hits local cache with 0 additional fetches
  const cachedRes = await readOrFetchCategory({ category: 'prizes', fetcher });
  assert.equal(cachedRes.fromCache, true);
  assert.equal(fetchCalls, 1);
  assert.ok(getLocalFirstDiagnostics().deduplicatedRequests >= 1);
  assert.ok(getLocalFirstDiagnostics().cacheHits >= 1);

  // Forced refresh that fails preserves existing cached data cleanly
  const fallbackRes = await readOrFetchCategory({
    category: 'prizes',
    force: true,
    fetcher: async () => {
      throw new Error('Network unreachable');
    },
  });
  assert.equal(fallbackRes.data.length, 1);
  assert.equal(fallbackRes.freshness, 'stale');
});

test('indexedDbStore: enforceStorageBudget evicts low-priority caches while protecting profileDisplay', async () => {
  await resetState();

  await setCachedCategory(
    'profileDisplay',
    { id: 'uid-1', fullName: 'Bob Green', verifiedPoints: 120 },
    { uid: 'uid-1' }
  );
  await setCachedCategory(
    'publicUserProfiles',
    { id: 'other-1', fullName: 'Other One', bio: 'X'.repeat(4000) },
    { subKey: 'other-1' }
  );
  await setCachedCategory(
    'publicUserProfiles',
    { id: 'other-2', fullName: 'Other Two', bio: 'Y'.repeat(4000) },
    { subKey: 'other-2' }
  );

  // Constrain budget tightly so low-priority public profiles are evicted while profileDisplay remains
  await enforceStorageBudget(1024);

  const displayAfter = await getCachedCategory('profileDisplay', { uid: 'uid-1' });
  assert.ok(displayAfter, 'profileDisplay should stay protected during LRU eviction');
});

test('cacheManager: instant personalized display hint greets user without privilege escalation', async () => {
  await resetState();

  persistActiveDisplayProfileHint({
    id: 'uid-admin-1',
    email: 'admin@example.com',
    fullName: 'Samuel Mensah',
    role: 'TOP_ADMIN',
    membershipCategory: 'COLLEGE_STUDENT',
    termsAccepted: true,
    termsVersion: 'v2.0',
    verifiedPoints: 250,
    verifiedActionsCount: 5,
    verifiedBagsAvoided: 12,
    verifiedReusableBagUses: 12,
    verifiedCo2eAvoidedGramsMin: 120,
    verifiedCo2eAvoidedGramsMax: 240,
  });

  const hint = readActiveDisplayProfileHint();
  assert.ok(hint);
  assert.equal(hint.firstName, 'Samuel');

  const optimisticUser = buildOptimisticDisplayUser(hint);
  assert.equal(optimisticUser.fullName, 'Samuel Mensah');
  assert.equal(optimisticUser.email, '');
  // Must NEVER grant ADMIN/TOP_ADMIN purely from local hint before Firebase Auth confirms
  assert.equal(optimisticUser.role, 'REGISTERED_USER');
  assert.equal(optimisticUser.membershipCategory, 'COLLEGE_STUDENT');
  assert.equal(optimisticUser.termsAccepted, true);
});

test('actionQueue drafts: Proof, Connect, and Profile drafts stay isolated per UID and clear on logout', async () => {
  await resetState();

  saveProofDraft({
    uid: 'uid-A',
    submissionCategory: 'CHALLENGE',
    selectedChallengeId: 'ch-1',
    actionType: 'USED_REUSABLE_BAG',
    description: 'Brought canvas bag to market',
    evidenceType: 'image',
    evidenceUrl: 'https://res.cloudinary.com/demo/image/upload/v1/bag.jpg',
  });
  saveConnectDraft({
    uid: 'uid-A',
    title: 'Zero plastic Saturday',
    content: 'Shared tips with neighbors',
    category: 'DISCUSSION',
    mediaAttachmentType: 'none',
  });
  saveProfileDraft({
    uid: 'uid-A',
    fullName: 'Alice Green',
    bio: 'Campus ambassador',
    nationality: 'Ghana',
    countryOfResidence: 'Ghana',
    stateRegion: '',
    cityTown: 'Accra',
    gender: '',
    ageRange: '18-24',
    dateOfBirth: '',
    institutionName: 'UG',
    institutionCountry: 'Ghana',
    environmentalInterests: ['Zero Plastic'],
    preferredLanguage: 'English',
    socialLinks: {},
    profilePrivacy: { showLocationPublicly: true },
  });

  assert.equal(readProofDraft('uid-A')?.description, 'Brought canvas bag to market');
  assert.equal(readConnectDraft('uid-A')?.title, 'Zero plastic Saturday');
  assert.equal(readProfileDraft('uid-A')?.bio, 'Campus ambassador');

  // Strict per-UID isolation
  assert.equal(readProofDraft('uid-B'), null);
  assert.equal(readConnectDraft('uid-B'), null);
  assert.equal(readProfileDraft('uid-B'), null);

  // Logout / account switch purges User A drafts cleanly
  await clearUserLocalData('uid-A');
  assert.equal(readProofDraft('uid-A'), null);
  assert.equal(readConnectDraft('uid-A'), null);
  assert.equal(readProfileDraft('uid-A'), null);
});

test('actionQueue: enqueues actions, prevents duplicate concurrent sync, handles detached videos, and flushes all 4 kinds', async () => {
  await resetState();

  const processedCalls = [];
  registerQueueProcessor('proof_submit', async (item) => {
    processedCalls.push(`proof:${item.operationId}`);
    await new Promise((r) => setTimeout(r, 20));
    return { ok: true };
  });
  registerQueueProcessor('connect_post', async (item) => {
    processedCalls.push(`connect:${item.operationId}`);
    return { ok: true };
  });
  registerQueueProcessor('mark_notification_read', async (item) => {
    processedCalls.push(`notif:${item.operationId}`);
    return { ok: true };
  });
  registerQueueProcessor('profile_update', async (item) => {
    processedCalls.push(`profile:${item.operationId}`);
    return { ok: true };
  });

  const proofOpId = createOperationId('sub');
  const queuedProof = await enqueueOfflineAction({
    operationId: proofOpId,
    uid: 'uid-1',
    kind: 'proof_submit',
    title: 'Offline Proof',
    status: 'WAITING_FOR_CONNECTION',
    payload: { actionType: 'USED_REUSABLE_BAG', description: 'Grocery trip' },
  });
  assert.equal(queuedProof.statusLabel, STATUS_LABELS.WAITING_FOR_CONNECTION);

  // Duplicate concurrent retry must invoke processor at most once (single-flight lock + SUBMITTED guard)
  const [p1, p2] = await Promise.all([
    processSingleQueuedAction(queuedProof),
    processSingleQueuedAction(queuedProof),
  ]);
  assert.equal(Number(p1) + Number(p2), 1);
  assert.equal(processedCalls.filter((c) => c === `proof:${proofOpId}`).length, 1);

  // Re-running an already SUBMITTED item must be a no-op
  const queueAfterProof = await getUserActionQueue('uid-1');
  const submittedProof = queueAfterProof.find((q) => q.operationId === proofOpId);
  assert.equal(submittedProof?.status, 'SUBMITTED');
  assert.equal(await processSingleQueuedAction(submittedProof), true);
  assert.equal(processedCalls.filter((c) => c === `proof:${proofOpId}`).length, 1);

  // Detached video item (simulating browser restart with no transient File handle) transitions cleanly to NEEDS_ATTENTION
  const detachedOpId = createOperationId('sub_vid');
  await enqueueOfflineAction({
    operationId: detachedOpId,
    uid: 'uid-1',
    kind: 'proof_submit',
    title: 'Detached Video Proof',
    payload: { hasDetachedVideo: true, description: 'Video lost across restart' },
  });

  // Queue Connect post, Notification read, and Profile update
  await enqueueOfflineAction({
    operationId: 'post_op_1',
    uid: 'uid-1',
    kind: 'connect_post',
    title: 'Community Tip',
    payload: { title: 'Community Tip', content: 'Keep bags by the door' },
  });
  await enqueueOfflineAction({
    operationId: 'notif_op_1',
    uid: 'uid-1',
    kind: 'mark_notification_read',
    title: 'Mark Notification Read',
    payload: { notificationId: 'n-123', userId: 'uid-1' },
  });
  await enqueueOfflineAction({
    operationId: 'profile_uid-1',
    uid: 'uid-1',
    kind: 'profile_update',
    title: 'Profile Update',
    payload: { updates: { bio: 'Updated offline bio' } },
  });

  // Other user's action must NOT flush when uid-1 flushes
  await enqueueOfflineAction({
    operationId: 'post_other_user',
    uid: 'uid-2',
    kind: 'connect_post',
    title: 'Other User Post',
    payload: { title: 'Other', content: 'Body' },
  });

  const flushedCount = await flushPendingActions('uid-1', true);
  assert.equal(flushedCount, 3);
  assert.ok(processedCalls.includes('connect:post_op_1'));
  assert.ok(processedCalls.includes('notif:notif_op_1'));
  assert.ok(processedCalls.includes('profile:profile_uid-1'));
  assert.equal(processedCalls.includes('connect:post_other_user'), false);

  const finalQueueUid1 = await getUserActionQueue('uid-1');
  const detachedItem = finalQueueUid1.find((q) => q.operationId === detachedOpId);
  assert.equal(detachedItem?.status, 'NEEDS_ATTENTION');
  assert.equal(detachedItem?.statusLabel, STATUS_LABELS.NEEDS_ATTENTION);

  // Exponential backoff status update check
  await updateQueuedActionStatus(detachedOpId, 'FAILED', {
    incrementAttempt: true,
    nextRetryAt: Date.now() + 60_000,
    lastError: 'Simulated transient failure',
  });
  const afterBackoff = (await getUserActionQueue('uid-1')).find((q) => q.operationId === detachedOpId);
  assert.equal(afterBackoff?.status, 'FAILED');
  assert.ok((afterBackoff?.nextRetryAt || 0) > Date.now());
});

test('app-shell Service Worker precaches shell routes and excludes /api, Firebase, and Cloudinary', () => {
  const swPath = path.resolve(process.cwd(), 'public/firebase-messaging-sw.js');
  const swSource = fs.readFileSync(swPath, 'utf8');

  assert.match(swSource, /PRECACHE_URLS\s*=\s*\[/);
  assert.match(swSource, /'\/index\.html'/);
  assert.match(swSource, /'\/manifest\.json'/);
  assert.match(swSource, /'\/favicon\.svg'/);
  assert.match(swSource, /url\.pathname\.startsWith\('\/api\/'\)/);
  assert.match(swSource, /url\.origin !== self\.location\.origin/);
  assert.match(swSource, /onBackgroundMessage/);
});
