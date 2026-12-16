import test from 'node:test';
import assert from 'node:assert/strict';

import {
  commitSyncCheckpoint,
  getCachedCategory,
  getSyncCheckpoint,
  markCategoryStale,
  readOrFetchCategory,
  resetLocalFirstDatabaseForTests,
  resetLocalFirstDiagnostics,
  runIncrementalSync,
  setCachedCategory,
} from '../src/services/localFirst/index.ts';
import {
  readPublicSnapshot,
  writePublicSnapshot,
} from '../src/utils/offlineSnapshotCache.ts';
import {
  SEVEN_DAYS_MS,
  computeSevenDayEndDate,
  formatLocalDateInputValue,
  getChallengeExpirationMs,
  getChallengeRemainingLabel,
  getChallengeStartMs,
  isChallengeActive,
  isChallengeExpired,
  isChallengeUpcoming,
  parseStartTimestamp,
  resolveStandardChallengeSchedule,
} from '../src/utils/challengeUtils.ts';
import fs from 'node:fs';
import path from 'node:path';
import {
  formatCo2eRangeNumbers,
  formatCo2eRangeWithUnit,
  formatSingleCo2eKg,
  getActiveImpactSettings,
  normalizeImpactSettings,
  resolveUserCo2eGramsRange,
  setActiveImpactSettings,
} from '../src/utils/impactUtils.ts';

async function resetAll() {
  resetLocalFirstDiagnostics();
  await resetLocalFirstDatabaseForTests();
}

test('cache poisoning protection: emptyIsValid=false rejects empty catalog responses without poisoning cache or version checkpoint', async () => {
  await resetAll();

  // 1. Cold empty response with emptyIsValid=false returns stale-fallback [] and does NOT commit checkpoint or [] cache
  const coldEmpty = await runIncrementalSync({
    category: 'challenges',
    emptyIsValid: false,
    reconcileFullOnVersionChange: true,
    extractTimestamps: (c) => [c.createdAt, c.updatedAt],
    fetchFull: async () => ({ items: [], versionTag: 'v-empty' }),
    fetchDelta: async () => ({ items: [] }),
  });

  assert.equal(coldEmpty.mode, 'stale-fallback');
  assert.deepEqual(coldEmpty.data, []);
  assert.equal(await getCachedCategory('challenges', { allowExpired: true }), null);
  assert.equal(await getSyncCheckpoint('challenges'), null);

  // 2. Populated fetch succeeds cleanly and writes cache + checkpoint
  const sampleChallenge = {
    id: 'ch-live-1',
    title: 'Zero Bag Week',
    description: 'Bring reusable bag',
    startDate: '2026-12-10T00:00:00.000Z',
    endDate: '2026-12-17T00:00:00.000Z',
    rules: [],
    requiredActions: [],
    pointsReward: 10,
    eligibilityRequirements: 'Open',
    status: 'ACTIVE',
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    createdBy: 'admin',
  };

  const coldPopulated = await runIncrementalSync({
    category: 'challenges',
    emptyIsValid: false,
    reconcileFullOnVersionChange: true,
    extractTimestamps: (c) => [c.createdAt, c.updatedAt],
    fetchFull: async () => ({ items: [sampleChallenge], versionTag: 'v-1' }),
    fetchDelta: async () => ({ items: [] }),
  });
  assert.equal(coldPopulated.mode, 'full');
  assert.equal(coldPopulated.data.length, 1);

  // 3. Subsequent forced full reconcile returning [] preserves populated cache
  await markCategoryStale('challenges');
  const emptyFullAttempt = await runIncrementalSync({
    category: 'challenges',
    forceFullReconcile: true,
    emptyIsValid: false,
    reconcileFullOnVersionChange: true,
    extractTimestamps: (c) => [c.createdAt, c.updatedAt],
    fetchFull: async () => ({ items: [], versionTag: 'v-2' }),
    fetchDelta: async () => ({ items: [] }),
  });

  assert.equal(emptyFullAttempt.mode, 'stale-fallback');
  assert.equal(emptyFullAttempt.data.length, 1);
  assert.equal(emptyFullAttempt.data[0].id, 'ch-live-1');
  assert.equal((await getSyncCheckpoint('challenges'))?.versionTag, 'v-1');

  // 4. Auto-heal: pre-poisoned [] cache with matching versionTag MUST bypass cache-hit and version-skip
  await setCachedCategory('challenges', []);
  await commitSyncCheckpoint('challenges', {
    versionTag: 'v-poisoned',
    highWaterTimestamp: '2026-12-10T00:00:00.000Z',
    lastFullReconcileAt: new Date().toISOString(),
    itemCount: 0,
  });

  let versionCheckCalls = 0;
  let healFullCalls = 0;
  const healed = await runIncrementalSync({
    category: 'challenges',
    emptyIsValid: false,
    reconcileFullOnVersionChange: true,
    extractTimestamps: (c) => [c.createdAt, c.updatedAt],
    checkVersionUnchanged: async () => {
      versionCheckCalls += 1;
      return true;
    },
    fetchFull: async () => {
      healFullCalls += 1;
      return { items: [sampleChallenge], versionTag: 'v-healed' };
    },
    fetchDelta: async () => ({ items: [] }),
  });

  assert.equal(versionCheckCalls, 0);
  assert.equal(healFullCalls, 1);
  assert.equal(healed.mode, 'full');
  assert.equal(healed.data.length, 1);
  assert.equal((await getSyncCheckpoint('challenges'))?.versionTag, 'v-healed');

  // 5. Version bump with reconcileFullOnVersionChange=true triggers full fetch so deletions reconcile
  let serverVersion = 'v-healed';
  const updatedChallenge = { ...sampleChallenge, id: 'ch-live-2', title: 'Updated Week' };
  await markCategoryStale('challenges');
  serverVersion = 'v-bumped';

  const reconciledOnVersion = await runIncrementalSync({
    category: 'challenges',
    emptyIsValid: false,
    reconcileFullOnVersionChange: true,
    extractTimestamps: (c) => [c.createdAt, c.updatedAt],
    checkVersionUnchanged: async (cp) => cp.versionTag === serverVersion,
    fetchFull: async () => ({ items: [updatedChallenge], versionTag: serverVersion }),
    fetchDelta: async () => {
      throw new Error('fetchDelta should not be used when reconcileFullOnVersionChange=true on version bump');
    },
  });

  assert.equal(reconciledOnVersion.mode, 'full');
  assert.deepEqual(
    reconciledOnVersion.data.map((c) => c.id),
    ['ch-live-2']
  );

  // 6. writePublicSnapshot preserves existing populated challenges/prizes when [] is passed
  writePublicSnapshot({
    challenges: [sampleChallenge],
    prizes: [{ id: 'pz-1', title: 'Tote Bag', description: '', pointsRequired: 20, status: 'ACTIVE', createdAt: '2026-12-10T00:00:00.000Z' }],
  });
  writePublicSnapshot({ challenges: [], prizes: [] });
  const preservedSnap = readPublicSnapshot();
  assert.equal(preservedSnap?.challenges?.length, 1);
  assert.equal(preservedSnap?.prizes?.length, 1);

  // 7. readOrFetchCategory skips fresh empty [] cache when emptyIsValid=false
  await setCachedCategory('registeredUsers', []);
  const readRes = await readOrFetchCategory({
    category: 'registeredUsers',
    emptyIsValid: false,
    fetcher: async () => [{ id: 'u-1', fullName: 'Ada' }],
  });
  assert.equal(readRes.fromCache, false);
  assert.equal(readRes.data.length, 1);
});

test('challenge timing: 7-day standard duration, no NaN/Date.now drift, local date parsing, and MASTER/MASTER_CHILD custom schedules', () => {
  // Invalid timestamps must return NaN rather than Date.now()
  assert.ok(Number.isNaN(parseStartTimestamp('')));
  assert.ok(Number.isNaN(parseStartTimestamp(undefined)));
  assert.ok(Number.isNaN(parseStartTimestamp('not-a-date')));

  // Date-only strings parse at local midnight cleanly
  const fixedNow = new Date(2026, 11, 15, 14, 30, 0, 0).getTime(); // Dec 15, 2026 14:30 local
  const todayInput = formatLocalDateInputValue(fixedNow);
  assert.equal(todayInput, '2026-12-15');

  const todaySchedule = resolveStandardChallengeSchedule(todayInput, fixedNow);
  assert.equal(todaySchedule.startAtMs, fixedNow);
  assert.equal(todaySchedule.endAtMs, fixedNow + SEVEN_DAYS_MS);
  assert.equal(todaySchedule.status, 'ACTIVE');

  const futureSchedule = resolveStandardChallengeSchedule('2026-12-20', fixedNow);
  const expectedLocalMidnight = new Date(2026, 11, 20, 0, 0, 0, 0).getTime();
  assert.equal(futureSchedule.startAtMs, expectedLocalMidnight);
  assert.equal(futureSchedule.endAtMs, expectedLocalMidnight + SEVEN_DAYS_MS);
  assert.equal(futureSchedule.status, 'UPCOMING');

  // computeSevenDayEndDate adds exact 7 days for ISO inputs
  const isoStart = '2026-12-15T10:00:00.000Z';
  assert.equal(
    Date.parse(computeSevenDayEndDate(isoStart)),
    Date.parse(isoStart) + SEVEN_DAYS_MS
  );

  // Standard challenge strictly expires at start + 7 days even if stale endDate says +30 days
  const stdChallenge = {
    id: 'std-1',
    title: 'Standard 7d',
    description: '',
    startDate: isoStart,
    startAtMs: Date.parse(isoStart),
    endDate: '2027-01-15T10:00:00.000Z',
    rules: [],
    requiredActions: [],
    pointsReward: 10,
    eligibilityRequirements: 'Open',
    status: 'ACTIVE',
    createdAt: isoStart,
    createdBy: 'admin',
  };
  const stdExp = getChallengeExpirationMs(stdChallenge);
  assert.equal(stdExp, Date.parse(isoStart) + SEVEN_DAYS_MS);
  assert.equal(isChallengeActive(stdChallenge, Date.parse(isoStart) + 3 * 24 * 60 * 60 * 1000), true);
  assert.equal(isChallengeExpired(stdChallenge, Date.parse(isoStart) + SEVEN_DAYS_MS + 1000), true);

  // Challenge with invalid start & missing end must never drift with Date.now()
  const brokenChallenge = {
    ...stdChallenge,
    id: 'broken-1',
    startDate: '',
    startAtMs: undefined,
    endDate: '',
    createdAt: '',
  };
  assert.ok(Number.isNaN(getChallengeStartMs(brokenChallenge)));
  assert.ok(Number.isNaN(getChallengeExpirationMs(brokenChallenge)));
  assert.equal(isChallengeUpcoming(brokenChallenge, fixedNow), false);
  assert.equal(isChallengeExpired(brokenChallenge, fixedNow), false);
  assert.equal(getChallengeRemainingLabel(brokenChallenge, fixedNow), 'Active');

  // MASTER and MASTER_CHILD preserve custom durations (< 7d or > 7d)
  const masterEndIso = '2027-01-30T23:59:00.000Z';
  const masterChallenge = {
    ...stdChallenge,
    id: 'mst-1',
    isMasterChallenge: true,
    challengeType: 'MASTER',
    endDate: masterEndIso,
    endAtMs: Date.parse(masterEndIso),
  };
  assert.equal(getChallengeExpirationMs(masterChallenge), Date.parse(masterEndIso));
  assert.equal(
    isChallengeActive(masterChallenge, Date.parse(isoStart) + 20 * 24 * 60 * 60 * 1000),
    true
  );

  const childEndIso = '2026-12-18T12:00:00.000Z'; // 3 days custom duration
  const masterChildChallenge = {
    ...stdChallenge,
    id: 'child-1',
    challengeType: 'MASTER_CHILD',
    parentMasterChallengeId: 'mst-1',
    endDate: childEndIso,
    endAtMs: Date.parse(childEndIso),
  };
  assert.equal(getChallengeExpirationMs(masterChildChallenge), Date.parse(childEndIso));
  assert.equal(
    isChallengeExpired(masterChildChallenge, Date.parse(childEndIso) + 1000),
    true
  );
});

test('CO2e calculations & displays: handles 0 actions, 1 action (0.015–0.033 kg), partial/legacy user records, and large totals without NaN', () => {
  // 0-action user
  assert.deepEqual(
    resolveUserCo2eGramsRange({
      verifiedActionsCount: 0,
      verifiedBagsAvoided: 0,
      verifiedCo2eAvoidedGramsMin: 0,
      verifiedCo2eAvoidedGramsMax: 0,
    }),
    { co2eMinGrams: 0, co2eMaxGrams: 0 }
  );
  assert.equal(formatCo2eRangeNumbers(0, 0), '0.00–0.00');
  assert.equal(formatCo2eRangeWithUnit(0, 0), '0.00–0.00 kg');
  assert.equal(formatSingleCo2eKg(0), '0.00 kg');

  // 1-action user (1 bag = 15g–33g = 0.015–0.033 kg, must NOT collapse to 0.0–0.0 kg)
  const oneAction = resolveUserCo2eGramsRange({
    verifiedActionsCount: 1,
    verifiedBagsAvoided: 1,
    verifiedCo2eAvoidedGramsMin: 15,
    verifiedCo2eAvoidedGramsMax: 33,
  });
  assert.deepEqual(oneAction, { co2eMinGrams: 15, co2eMaxGrams: 33 });
  assert.equal(
    formatCo2eRangeNumbers(oneAction.co2eMinGrams, oneAction.co2eMaxGrams),
    '0.015–0.033'
  );
  assert.equal(
    formatCo2eRangeWithUnit(oneAction.co2eMinGrams, oneAction.co2eMaxGrams),
    '0.015–0.033 kg'
  );
  assert.equal(formatSingleCo2eKg(0.015), '0.015 kg');
  assert.equal(formatSingleCo2eKg(0.033), '0.033 kg');

  // Legacy/partial user record with verifiedReusableBagUses or verifiedActionsCount but missing CO2e fields
  assert.deepEqual(
    resolveUserCo2eGramsRange({
      verifiedReusableBagUses: 3,
      verifiedCo2eAvoidedGramsMin: undefined,
      verifiedCo2eAvoidedGramsMax: undefined,
    }),
    { co2eMinGrams: 45, co2eMaxGrams: 99 }
  );
  assert.deepEqual(
    resolveUserCo2eGramsRange({
      verifiedActionsCount: 2,
      verifiedCo2eAvoidedGramsMin: Number.NaN,
      verifiedCo2eAvoidedGramsMax: null,
    }),
    { co2eMinGrams: 30, co2eMaxGrams: 66 }
  );

  // Larger user totals (0.10–0.22 kg uses 2 decimals; >=10 kg uses 1 decimal)
  assert.equal(formatCo2eRangeWithUnit(150, 330), '0.15–0.33 kg');
  assert.equal(formatCo2eRangeWithUnit(15000, 33000), '15.0–33.0 kg');

  // NaN / negative guards never emit 'NaN'
  assert.equal(formatCo2eRangeWithUnit(Number.NaN, -10), '0.00–0.00 kg');
  assert.equal(formatSingleCo2eKg(Number.NaN), '0.00 kg');
});

test('CO2e audit fix: corrects inflated legacy CO2e (0.025–0.050 kg -> 0.015–0.033 kg for 1 bag), zero-action stale CO2e, and downward repair guards', () => {
  // 1. User with 1 verified action / 1 bag avoided whose stored profile carried legacy 25g–50g
  const legacyInflatedOneBag = resolveUserCo2eGramsRange({
    verifiedActionsCount: 1,
    verifiedBagsAvoided: 1,
    verifiedReusableBagUses: 1,
    verifiedCo2eAvoidedGramsMin: 25,
    verifiedCo2eAvoidedGramsMax: 50,
  });
  assert.deepEqual(legacyInflatedOneBag, { co2eMinGrams: 15, co2eMaxGrams: 33 });
  assert.equal(
    formatCo2eRangeWithUnit(legacyInflatedOneBag.co2eMinGrams, legacyInflatedOneBag.co2eMaxGrams),
    '0.015–0.033 kg'
  );

  // 2. User with 0 bags/actions but stale positive stored CO2e must resolve to 0.00–0.00 kg
  const zeroBagStaleCo2 = resolveUserCo2eGramsRange({
    verifiedActionsCount: 0,
    verifiedBagsAvoided: 0,
    verifiedReusableBagUses: 0,
    verifiedCo2eAvoidedGramsMin: 25,
    verifiedCo2eAvoidedGramsMax: 50,
  });
  assert.deepEqual(zeroBagStaleCo2, { co2eMinGrams: 0, co2eMaxGrams: 0 });
  assert.equal(
    formatCo2eRangeWithUnit(zeroBagStaleCo2.co2eMinGrams, zeroBagStaleCo2.co2eMaxGrams),
    '0.00–0.00 kg'
  );

  // 3. setActiveImpactSettings propagates updated Top Admin parameters cleanly without extra DB reads
  setActiveImpactSettings({ co2eMinGramsPerBag: 20, co2eMaxGramsPerBag: 40 });
  try {
    assert.deepEqual(getActiveImpactSettings().co2eMinGramsPerBag, 20);
    assert.deepEqual(
      resolveUserCo2eGramsRange({ verifiedBagsAvoided: 2, verifiedCo2eAvoidedGramsMin: 999, verifiedCo2eAvoidedGramsMax: 999 }),
      { co2eMinGrams: 40, co2eMaxGrams: 80 }
    );
  } finally {
    setActiveImpactSettings(normalizeImpactSettings());
  }

  // 4. Verify AuthContext, firestoreService, system-health, server, and db.json guards prevent CO2e inflation ratchets
  const authSrc = fs.readFileSync(path.resolve('src/services/auth/AuthContext.tsx'), 'utf8');
  const fsSrc = fs.readFileSync(path.resolve('src/services/firebase/firestoreService.ts'), 'utf8');
  const sysHealthSrc = fs.readFileSync(path.resolve('api/admin/system-health.ts'), 'utf8');
  const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');
  const dbJson = JSON.parse(fs.readFileSync(path.resolve('data/db.json'), 'utf8'));

  assert.equal(authSrc.includes('prev.verifiedCo2eAvoidedGramsMin !== nextVerifiedCo2Min'), true);
  assert.equal(authSrc.includes('Math.max(resolvedUser.verifiedCo2eAvoidedGramsMin'), false);
  assert.equal(fsSrc.includes('nextCo2Min !== (Number(user.verifiedCo2eAvoidedGramsMin) || 0)'), true);
  assert.equal(fsSrc.includes('authoritativeCo2.co2eMin !== (Number(u.verifiedCo2eAvoidedGramsMin) || 0)'), true);
  assert.equal(sysHealthSrc.includes('authoritativeCo2Min !== (Number(baseUser.verifiedCo2eAvoidedGramsMin) || 0)'), true);
  assert.equal(serverSrc.includes('sub.status === \'APPROVED\' ? sub.co2eGramsMin || 0 : 0'), true);
  assert.equal(dbJson.users[0].verifiedCo2eAvoidedGramsMin, 60);
  assert.equal(dbJson.users[0].verifiedCo2eAvoidedGramsMax, 132);
});

