import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  getDocs,
  getDocFromServer,
  onSnapshot,
  limit,
  orderBy,
  startAfter,
  runTransaction,
  arrayUnion,
  serverTimestamp,
} from 'firebase/firestore';
import { db, auth, clearClientFirestorePersistenceOnSignOut } from './firebaseConfig';
import { sharedFirestoreReadCache } from './firestorePersistenceClient';
import { getActiveSessionUid, registerActiveFirestoreListener } from '../auth/sessionIsolation';
import {
  User,
  ProofSubmission,
  Challenge,
  Prize,
  CommunityPost,
  ImpactSettings,
  OrganizationProfile,
  DEFAULT_ORGANIZATION_PROFILE,
  AppearanceConfig,
  DEFAULT_ORIGINAL_APPEARANCE,
  PaymentSettings,
  LeaderboardEntry,
  ChallengeLeaderboardEntry,
  RankingsResponse,
  AdminUserRecord,
  SystemStats,
  CachedSystemStatsSnapshot,
  AppNotification,
  PeerReviewDecision,
  PeerReviewVote,
  PeerReviewQueueItem,
  PointsTransaction,
  ConnectComment,
  MasterChallengeGroup,
  MasterChallengeRegistration,
  MasterGroupScoreboardEntry,
} from '../../types';
import { normalizeAppearanceConfig } from '../../utils/appearancePresets';
import {
  SEVEN_DAYS_MS,
  computeSevenDayEndDate,
  getChallengeStartMs,
  getMasterContainerId,
  isAnyMasterScopeChallenge,
  isChallengeExpired,
  isChallengeExpiringSoon,
  getChallengeRemainingLabel,
  isMasterChallenge,
  isMasterHostedChildChallenge,
  resolveStandardChallengeSchedule,
} from '../../utils/challengeUtils';
import {
  filterAndSortPeerReviewCandidates,
  getSubmissionMasterContainerId,
  selectEligiblePeerReviewChallengeIds,
} from '../../utils/peerReviewUtils';
import {
  normalizeProfilePrivacy,
  sanitizeSocialLinks,
} from '../../utils/profileUtils';
import {
  BAGS_AVOIDED_PER_TRIP,
  calculateBagsAvoidedForSubmission,
  calculateCo2eAvoidedRange,
  normalizeImpactSettings,
  resolveUserCo2eGramsRange,
  setActiveImpactSettings,
} from '../../utils/impactUtils';
import {
  parseValidIsoTimestamp,
  pickEarliestValidIsoDate,
  toValidIsoTimestamp,
} from '../../utils/dateUtils';
import {
  assignCompetitionRanks,
  normalizeComparableScore,
  normalizeRankingsBoardsPayload,
  sortAndRankChallengeLeaderboard,
  sortAndRankGlobalLeaderboard,
  sortAndRankMasterGroupScoreboard,
} from '../../utils/rankingUtils';
import {
  classifyFirestoreError,
  clearFirestoreServiceStatus,
  FirestoreOperationError,
  FirestoreServiceErrorState,
  formatFirestoreErrorMessage,
  getCurrentFirestoreServiceStatus,
  isTransientOrQuotaFirestoreError,
  logStructuredFirestoreError,
  reportFirestoreError,
} from '../../utils/firestoreErrors';

import { readSafeJson, writeSafeJson } from './safeStorage';
import {
  readPublicSnapshot,
  sanitizeMasterRegistrationsForCache,
} from '../../utils/offlineSnapshotCache';
import {
  CONNECT_FEED_PAGE_SIZE,
  mergeCommunityPostsPage,
} from '../../utils/connectUtils';
import {
  clearUserLocalData,
  commitSyncCheckpoint,
  computeStaticVersionTag,
  getCachedCategory,
  getSyncCheckpoint,
  invalidateCachedCategory,
  isDeviceOnline,
  isQuotaCircuitOpen,
  markCategoryStale,
  patchAdminSubmissionInLocalCache,
  patchChallengeInLocalCache,
  patchCommunityPostReactionsInLocalCache,
  patchCommunityPostPinInLocalCache,
  patchNotificationReadInLocalCache,
  patchPostCommentInLocalCache,
  patchPrizeInLocalCache,
  patchUserSubmissionInLocalCache,
  prependCommunityPostInLocalCache,
  readOrFetchCategory,
  recordDeduplicatedRequest,
  recordFirestoreReadDocs,
  recordFirestoreReadOrigin,
  recordFirestoreRequest,
  recordFirestoreWriteOrigin,
  recordStaticVersionSkip,
  removeChallengeFromLocalCache,
  removeCommunityPostFromLocalCache,
  removePostCommentFromLocalCache,
  removePrizeFromLocalCache,
  resetQuotaCircuit,
  runIncrementalSync,
  setCachedCategory,
  syncConnectPostsPage1,
  touchCachedCategoryFreshness,
  tripQuotaCircuit,
} from '../localFirst';

export { getCurrentFirestoreServiceStatus, isQuotaCircuitOpen };

export { CONNECT_FEED_PAGE_SIZE, mergeCommunityPostsPage };

function warnFirestore(context: string, error: unknown) {
  console.warn(`[Firestore] ${context}:`, error);
}

function sanitizePublicRankingAvatar(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.length > 1024) return undefined;
  return trimmed;
}

async function fetchQueryDocsPaginated(
  baseQuery: any,
  pageSize = 350,
  maxDocs = 3000
): Promise<any[]> {
  const docs: any[] = [];
  let cursor: any = null;
  while (docs.length < maxDocs) {
    const remaining = maxDocs - docs.length;
    const batchSize = Math.min(pageSize, remaining);
    const q = cursor
      ? query(baseQuery, startAfter(cursor), limit(batchSize))
      : query(baseQuery, limit(batchSize));
    const snap = await getDocs(q);
    if (snap.empty) {
      if (docs.length === 0 && snap.metadata?.fromCache) {
        throw new Error('Offline cache returned empty query snapshot while server sync pending.');
      }
      break;
    }
    docs.push(...snap.docs);
    if (snap.docs.length < batchSize) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  return docs;
}

function isMissingIndexError(err: unknown): boolean {
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return code === 'failed-precondition' || msg.includes('requires an index') || msg.includes('index');
}

function stripOversizedDataUrls<T extends Record<string, any>>(payload: T): T {
  const result: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (trimmed.startsWith('data:video/') || trimmed.startsWith('blob:')) {
        continue;
      }
      if (trimmed.startsWith('data:image/') && trimmed.length > 64 * 1024) {
        continue;
      }
    }
    result[k] = v;
  }
  return result as T;
}

// Tuned in-memory cache + in-flight deduplication to avoid duplicate collection reads
const FS_CACHE_TTL_MS = 180_000;
const FS_SETTINGS_TTL_MS = 600_000;
const FS_USER_TTL_MS = 60_000;
const FS_USER_DATA_TTL_MS = 120_000;
const fsValueCache = new Map<string, { value: any; expiresAt: number }>();
const fsInFlightCache = new Map<string, Promise<any>>();

interface CatalogVersionsDoc {
  orgProfileUpdatedAt?: string;
  appearanceUpdatedAt?: string;
  impactSettingsUpdatedAt?: string;
  prizesUpdatedAt?: string;
  challengesUpdatedAt?: string;
  updatedAt?: string;
}

let lastCatalogVersionsFetchedAt = 0;

async function fetchCatalogVersionsFromFirestore(bypassL1 = false): Promise<CatalogVersionsDoc | null> {
  if (!db) return null;
  const cacheKey = 'catalogVersions';
  if (bypassL1 && Date.now() - lastCatalogVersionsFetchedAt > 15_000) {
    fsValueCache.delete(cacheKey);
  }
  try {
    return await cachedFirestoreRead(
      cacheKey,
      async () => {
        const snap = await getDoc(doc(db!, 'settings', 'catalogVersions'));
        lastCatalogVersionsFetchedAt = Date.now();
        recordFirestoreReadDocs(snap.exists() ? 1 : 0, 'catalogVersions', { category: 'settings' });
        return snap.exists() ? (snap.data() as CatalogVersionsDoc) : null;
      },
      300_000
    );
  } catch {
    return null;
  }
}

async function bumpCatalogVersionInFirestore(partial: Partial<CatalogVersionsDoc>): Promise<void> {
  if (!db) return;
  lastCatalogVersionsFetchedAt = 0;
  fsValueCache.delete('catalogVersions');
  await setDoc(
    doc(db, 'settings', 'catalogVersions'),
    { ...partial, updatedAt: new Date().toISOString() },
    { merge: true }
  )
    .then(() => {
      recordFirestoreWriteOrigin('catalogVersionBump', 1);
    })
    .catch(() => {});
}

async function cachedFirestoreRead<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttlMs = FS_CACHE_TTL_MS,
  diagnosticOrigin?: string | null
): Promise<T> {
  const now = Date.now();
  const cached = fsValueCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.value as T;
  }
  const existingFlight = fsInFlightCache.get(key);
  if (existingFlight) {
    return existingFlight as Promise<T>;
  }
  if (diagnosticOrigin !== null) {
    recordFirestoreRequest(diagnosticOrigin || key);
  }
  const promise = fetcher()
    .then((res) => {
      resetQuotaCircuit();
      fsValueCache.set(key, { value: res, expiresAt: Date.now() + ttlMs });
      fsInFlightCache.delete(key);
      return res;
    })
    .catch((err) => {
      if (isTransientOrQuotaFirestoreError(err)) {
        tripQuotaCircuit();
      }
      fsInFlightCache.delete(key);
      throw err;
    });
  fsInFlightCache.set(key, promise);
  return promise;
}

export function invalidateFirestoreCache(keyPrefix?: string): void {
  if (!keyPrefix) {
    lastCatalogVersionsFetchedAt = 0;
    nonAdminDeferredSweepKeys.clear();
    fsValueCache.clear();
    sharedFirestoreReadCache.clear();
    void Promise.all([
      markCategoryStale('challenges'),
      markCategoryStale('prizes'),
      markCategoryStale('rankings'),
      markCategoryStale('connectPostsPage1'),
      markCategoryStale('orgProfile'),
      markCategoryStale('appearance'),
      markCategoryStale('impactSettings'),
      markCategoryStale('registeredUsers'),
      markCategoryStale('systemStats'),
      markCategoryStale('userSubmissions'),
      markCategoryStale('masterRegistrations'),
      markCategoryStale('peerQueueItems'),
      markCategoryStale('notifications'),
      markCategoryStale('adminSubmissions'),
    ]).catch(() => {});
    return;
  }
  for (const key of Array.from(fsValueCache.keys())) {
    if (key.startsWith(keyPrefix)) {
      fsValueCache.delete(key);
    }
  }
  if (keyPrefix.startsWith('challenges')) void markCategoryStale('challenges');
  if (keyPrefix.startsWith('prizes')) void markCategoryStale('prizes');
  if (keyPrefix.startsWith('leaderboard')) void markCategoryStale('rankings');
  if (keyPrefix.startsWith('registeredUsers')) void markCategoryStale('registeredUsers');
  if (keyPrefix.startsWith('communityPosts')) void markCategoryStale('connectPostsPage1');
  if (keyPrefix.startsWith('orgProfile')) void markCategoryStale('orgProfile');
  if (keyPrefix.startsWith('appearance')) void markCategoryStale('appearance');
  if (keyPrefix.startsWith('impactSettings')) void markCategoryStale('impactSettings');
  if (keyPrefix.startsWith('userSubmissions_')) {
    sharedFirestoreReadCache.invalidate('submissions');
    void markCategoryStale('userSubmissions');
  }
  if (keyPrefix.startsWith('adminSubmissions')) {
    sharedFirestoreReadCache.invalidate('submissions');
    void markCategoryStale('adminSubmissions');
  }
  if (keyPrefix.startsWith('myMasterRegs_')) void markCategoryStale('masterRegistrations');
  if (keyPrefix.startsWith('peerReviewQueue_')) void markCategoryStale('peerQueueItems');
  if (keyPrefix.startsWith('userDoc_')) {
    const subKey = keyPrefix.slice('userDoc_'.length);
    if (subKey) {
      sharedFirestoreReadCache.invalidate('users', subKey);
      void markCategoryStale('publicUserProfiles', { subKey });
    } else {
      sharedFirestoreReadCache.invalidate('users');
    }
  }
}

export async function clearClientFirestoreCacheOnSignOut(): Promise<void> {
  fsValueCache.clear();
  fsInFlightCache.clear();
  sharedFirestoreReadCache.clear();
  await clearUserLocalData().catch(() => {});
  await clearClientFirestorePersistenceOnSignOut();
}

/**
 * Verifies live Firestore server connectivity & quota health using a single lightweight server read.
 * A missing test/connection document ('not-found') still confirms Cloud Firestore is reachable and under quota.
 */
export async function verifyFirestoreConnection(): Promise<{
  ok: boolean;
  errorState?: FirestoreServiceErrorState;
}> {
  if (!db) {
    return {
      ok: false,
      errorState: reportFirestoreError(new Error('unavailable'), 'verifyFirestoreConnection.noDb'),
    };
  }
  try {
    const snap = await getDocFromServer(doc(db, 'test', 'connection'));
    recordFirestoreReadOrigin('verifyFirestoreConnection', snap.exists() ? 1 : 0, true);
    clearFirestoreServiceStatus();
    return { ok: true };
  } catch (error: any) {
    recordFirestoreReadOrigin('verifyFirestoreConnection', 0, true);
    const cat = classifyFirestoreError(error);
    if (cat === 'NOT_FOUND') {
      clearFirestoreServiceStatus();
      return { ok: true };
    }
    const state = reportFirestoreError(error, 'verifyFirestoreConnection');
    console.warn('[Firestore] Live connection verification failed:', cat, error?.code || error?.message);
    return { ok: false, errorState: state };
  }
}

/**
 * Validates connection to Firestore server safely
 */
export async function testFirestoreConnection(): Promise<boolean> {
  const res = await verifyFirestoreConnection();
  return res.ok;
}

// ----------------------------------------------------
// USERS COLLECTION
// ----------------------------------------------------

const OWNER_PROFILE_UPDATE_KEYS = [
  'fullName',
  'profileImageUrl',
  'avatarUrl',
  'bio',
  'nationality',
  'countryOfResidence',
  'stateRegion',
  'cityTown',
  'gender',
  'ageRange',
  'dateOfBirth',
  'institutionName',
  'institutionCountry',
  'environmentalInterests',
  'preferredLanguage',
  'socialLinks',
  'profilePrivacy',
  'membershipCategory',
  'termsAccepted',
  'termsVersion',
  'termsAcceptedAt',
  'pushNotificationsEnabled',
  'firebaseUid',
] as const;

const VALID_MEMBERSHIP_CATEGORY_SET = new Set([
  'High School Student',
  'College Student',
  'Community Individual',
]);
const VALID_USER_ROLE_SET = new Set(['TOP_ADMIN', 'ADMIN', 'REGISTERED_USER']);

const GENERIC_PLACEHOLDER_NAMES = new Set(['user', 'member', 'movement member', '']);

export function isGenericDisplayName(name?: string | null, email?: string | null): boolean {
  if (!name) return true;
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (GENERIC_PLACEHOLDER_NAMES.has(trimmed.toLowerCase())) return true;
  if (email) {
    const prefix = email.split('@')[0]?.trim().toLowerCase();
    if (prefix && trimmed.toLowerCase() === prefix) return true;
  }
  return false;
}

export async function fetchImpactSettingsFromFirestore(bypassCache = false): Promise<ImpactSettings> {
  const defaults: ImpactSettings = normalizeImpactSettings();
  if (!db) return defaults;
  try {
    const cached = await getCachedCategory<ImpactSettings>('impactSettings', { allowExpired: true });
    if (cached && cached.freshness === 'fresh' && !bypassCache) {
      return setActiveImpactSettings(cached.data);
    }
    if (cached && isDeviceOnline()) {
      const [checkpoint, versions] = await Promise.all([
        getSyncCheckpoint('impactSettings'),
        fetchCatalogVersionsFromFirestore(bypassCache),
      ]);
      if (
        versions?.impactSettingsUpdatedAt &&
        checkpoint?.versionTag &&
        checkpoint.versionTag === versions.impactSettingsUpdatedAt
      ) {
        await touchCachedCategoryFreshness('impactSettings');
        await commitSyncCheckpoint('impactSettings', { itemCount: 1 });
        recordStaticVersionSkip();
        return setActiveImpactSettings(cached.data);
      }
    }

    const res = await readOrFetchCategory<ImpactSettings>({
      category: 'impactSettings',
      force: bypassCache,
      fetcher: async () => {
        recordFirestoreRequest('impactSettings');
        try {
          const [primarySnap, legacySnap] = await Promise.all([
            getDoc(doc(db!, 'settings', 'impactSettings')),
            getDoc(doc(db!, 'settings', 'impact')).catch(() => null),
          ]);
          recordFirestoreReadDocs(2, 'impactSettings');
          resetQuotaCircuit();
          const primaryData = primarySnap?.exists() ? (primarySnap.data() as Partial<ImpactSettings>) : {};
          const legacyData = legacySnap?.exists() ? (legacySnap.data() as Partial<ImpactSettings>) : {};
          const merged = { ...legacyData, ...primaryData };
          const result: ImpactSettings = setActiveImpactSettings(merged);
          const versions = await fetchCatalogVersionsFromFirestore();
          await commitSyncCheckpoint('impactSettings', {
            versionTag:
              versions?.impactSettingsUpdatedAt ||
              result.updatedAt ||
              computeStaticVersionTag(result),
            highWaterTimestamp: result.updatedAt || new Date().toISOString(),
            lastFullReconcileAt: new Date().toISOString(),
            itemCount: 1,
          });
          return result;
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
    });
    return setActiveImpactSettings(res.data);
  } catch (err) {
    warnFirestore('fetchImpactSettings error', err);
    return defaults;
  }
}

export async function saveUserToFirestore(user: User, existingDocHint?: User | null): Promise<void> {
  if (!db || !user?.id) return;
  const userRef = doc(db, 'users', user.id);
  let existingDataFromHint: Partial<User> | null =
    existingDocHint && existingDocHint.id === user.id ? existingDocHint : null;
  let existingSnap: { exists: () => boolean; data: () => any } | null = existingDataFromHint
    ? { exists: () => true, data: () => existingDataFromHint }
    : null;

  if (!existingSnap) {
    try {
      existingSnap = await getDoc(userRef);
      recordFirestoreReadOrigin('saveUser_check', existingSnap.exists() ? 1 : 0, true);
    } catch (readErr) {
      recordFirestoreReadOrigin('saveUser_check', 0, true);
      reportFirestoreError(readErr, 'saveUserToFirestore.getDoc');
      logStructuredFirestoreError(readErr, 'get', `users/${user.id}`, auth?.currentUser?.uid);
      // Critical guard: never treat a failed read (quota/unavailable/offline) as non-existent doc
      return;
    }
  }

  try {
    const cleanEmail = (user.email || auth?.currentUser?.email || '').toLowerCase().trim().slice(0, 120);
    const validRole = VALID_USER_ROLE_SET.has(user.role) ? user.role : 'REGISTERED_USER';
    const validCategory =
      user.membershipCategory && VALID_MEMBERSHIP_CATEGORY_SET.has(user.membershipCategory)
        ? user.membershipCategory
        : undefined;

    if (!existingSnap.exists()) {
      const safeFullName =
        user.fullName && user.fullName.trim()
          ? user.fullName.trim().slice(0, 100)
          : cleanEmail.split('@')[0] || 'Movement Member';

      const authCreatedIso = toValidIsoTimestamp(auth?.currentUser?.metadata?.creationTime);
      const baseNewDoc = stripOversizedDataUrls({
        fullName: safeFullName,
        email: cleanEmail,
        role: validRole,
        accountStatus: user.accountStatus || 'ACTIVE',
        createdAt:
          pickEarliestValidIsoDate([user.createdAt, authCreatedIso]) || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        verifiedActionsCount: user.verifiedActionsCount || 0,
        verifiedPoints: user.verifiedPoints || 0,
        verifiedReusableBagUses: user.verifiedReusableBagUses || 0,
        verifiedBagsAvoided: user.verifiedBagsAvoided || 0,
        verifiedCo2eAvoidedGramsMin: user.verifiedCo2eAvoidedGramsMin || 0,
        verifiedCo2eAvoidedGramsMax: user.verifiedCo2eAvoidedGramsMax || 0,
        ...(user.profileImageUrl ? { profileImageUrl: user.profileImageUrl } : {}),
        ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
        ...(user.bio !== undefined ? { bio: String(user.bio).slice(0, 1000) } : {}),
        ...(user.firebaseUid ? { firebaseUid: user.firebaseUid } : {}),
        ...(user.adminStatus ? { adminStatus: user.adminStatus } : {}),
        ...(validCategory ? { membershipCategory: validCategory } : {}),
        ...(user.termsAccepted !== undefined ? { termsAccepted: user.termsAccepted } : {}),
        ...(user.termsVersion ? { termsVersion: String(user.termsVersion).slice(0, 64) } : {}),
        ...(user.termsAcceptedAt ? { termsAcceptedAt: String(user.termsAcceptedAt).slice(0, 64) } : {}),
        ...(user.pushNotificationsEnabled !== undefined
          ? { pushNotificationsEnabled: user.pushNotificationsEnabled }
          : {}),
      });

      try {
        await setDoc(userRef, baseNewDoc, { merge: true });
        recordFirestoreWriteOrigin('saveUser_create', 1);
      } catch (createErr: any) {
        // If rules block client-side create with verifiedPoints > 0 or role == 'ADMIN',
        // persist the valid user registration document cleanly without dropping onboarding fields.
        if (createErr?.code === 'permission-denied') {
          await setDoc(
            userRef,
            {
              ...baseNewDoc,
              role: validRole === 'TOP_ADMIN' ? 'TOP_ADMIN' : 'REGISTERED_USER',
              verifiedActionsCount: 0,
              verifiedPoints: 0,
              verifiedReusableBagUses: 0,
              verifiedBagsAvoided: 0,
              verifiedCo2eAvoidedGramsMin: 0,
              verifiedCo2eAvoidedGramsMax: 0,
            },
            { merge: true }
          );
          recordFirestoreWriteOrigin('saveUser_create', 1);
        } else {
          throw createErr;
        }
      }
      invalidateFirestoreCache('userDoc_' + user.id);
      return;
    }

    // Existing Firestore user document: NEVER overwrite verified stats with 0 or downgrade real profile fields!
    const existingData = existingSnap.data() as Partial<User>;
    const safeUpdate: Record<string, any> = {};

    // Repair missing or invalid required schema fields (e.g. skeleton docs created before profile setup)
    if (!existingData.fullName || typeof existingData.fullName !== 'string' || existingData.fullName.length > 100) {
      const repairName =
        (user.fullName && user.fullName.trim()) ||
        (typeof existingData.fullName === 'string' && existingData.fullName.trim()) ||
        cleanEmail.split('@')[0] ||
        'Movement Member';
      safeUpdate.fullName = repairName.slice(0, 100);
    } else if (
      user.fullName &&
      !isGenericDisplayName(user.fullName, user.email) &&
      (isGenericDisplayName(existingData.fullName, existingData.email || user.email) ||
        user.fullName.trim() !== existingData.fullName.trim())
    ) {
      safeUpdate.fullName = user.fullName.trim().slice(0, 100);
    }

    const needsSelfHealSchemaRepair =
      !existingData.fullName ||
      typeof existingData.fullName !== 'string' ||
      existingData.fullName.trim() === '' ||
      !existingData.email ||
      !existingData.role ||
      !VALID_USER_ROLE_SET.has(existingData.role as string);

    const authCreatedIso = toValidIsoTimestamp(auth?.currentUser?.metadata?.creationTime);
    const existingCreatedMs = parseValidIsoTimestamp(existingData.createdAt);
    const earliestCreatedIso = pickEarliestValidIsoDate([
      existingData.createdAt,
      user.createdAt,
      authCreatedIso,
    ]);

    if (!existingData.email && cleanEmail) {
      safeUpdate.email = cleanEmail;
    }
    if (!existingData.role || !VALID_USER_ROLE_SET.has(existingData.role as string)) {
      safeUpdate.role = validRole;
    }
    if (needsSelfHealSchemaRepair) {
      if (!existingData.accountStatus) {
        safeUpdate.accountStatus = user.accountStatus || 'ACTIVE';
      }
      if (
        earliestCreatedIso &&
        (existingCreatedMs === null || Date.parse(earliestCreatedIso) < existingCreatedMs - 60_000)
      ) {
        safeUpdate.createdAt = earliestCreatedIso;
      }
    } else if (
      validRole === 'TOP_ADMIN' &&
      earliestCreatedIso &&
      (existingCreatedMs === null || Date.parse(earliestCreatedIso) < existingCreatedMs - 60_000)
    ) {
      safeUpdate.createdAt = earliestCreatedIso;
    }
    if (typeof existingData.bio === 'string' && existingData.bio.length > 1000) {
      safeUpdate.bio = existingData.bio.slice(0, 1000);
    }

    if (user.profileImageUrl && !existingData.profileImageUrl) {
      safeUpdate.profileImageUrl = user.profileImageUrl;
    }
    if (user.avatarUrl && !existingData.avatarUrl) {
      safeUpdate.avatarUrl = user.avatarUrl;
    }
    if (user.bio !== undefined && user.bio !== '' && !existingData.bio) {
      safeUpdate.bio = String(user.bio).slice(0, 1000);
    }
    if (user.firebaseUid && !existingData.firebaseUid) {
      safeUpdate.firebaseUid = user.firebaseUid;
    }
    if (validCategory && !existingData.membershipCategory) {
      safeUpdate.membershipCategory = validCategory;
    }
    if (user.termsAccepted === true && existingData.termsAccepted !== true) {
      safeUpdate.termsAccepted = true;
    }
    if (
      user.termsVersion &&
      user.termsVersion !== existingData.termsVersion &&
      (user.termsAccepted === true || existingData.termsAccepted === true)
    ) {
      safeUpdate.termsVersion = String(user.termsVersion).slice(0, 64);
    }
    if (user.termsAcceptedAt && !existingData.termsAcceptedAt) {
      safeUpdate.termsAcceptedAt = String(user.termsAcceptedAt).slice(0, 64);
    }
    if (
      user.pushNotificationsEnabled !== undefined &&
      existingData.pushNotificationsEnabled === undefined
    ) {
      safeUpdate.pushNotificationsEnabled = user.pushNotificationsEnabled;
    }

    const cleanedPatch = stripOversizedDataUrls(safeUpdate);
    if (Object.keys(cleanedPatch).length > 0) {
      cleanedPatch.updatedAt = new Date().toISOString();
      await updateDoc(userRef, cleanedPatch);
      recordFirestoreWriteOrigin('saveUser_repair', 1);
      invalidateFirestoreCache('userDoc_' + user.id);
    }
  } catch (err) {
    warnFirestore('Note on saving user doc to Firestore', err);
  }
}

/**
 * Strictly updates allowlisted owner-writable profile / onboarding fields in Firestore.
 * Repairs missing required fields on skeleton documents and re-throws real errors so onboarding never fails silently.
 */
export async function updateUserProfileFieldsInFirestore(
  userId: string,
  updates: Partial<User>,
  fallbackUser?: Partial<User>
): Promise<void> {
  if (!db || !userId) throw new Error('Database or user identifier unavailable.');

  const userRef = doc(db, 'users', userId);
  let existingSnap;
  try {
    existingSnap = await getDoc(userRef);
    recordFirestoreReadOrigin('updateUserProfile_check', existingSnap.exists() ? 1 : 0, true);
  } catch (readErr: any) {
    recordFirestoreReadOrigin('updateUserProfile_check', 0, true);
    reportFirestoreError(readErr, 'updateUserProfileFieldsInFirestore.getDoc');
    logStructuredFirestoreError(readErr, 'get', `users/${userId}`, auth?.currentUser?.uid);
    const cat = classifyFirestoreError(readErr);
    throw new FirestoreOperationError(formatFirestoreErrorMessage(readErr), cat, {
      code: readErr?.code,
      operation: 'get',
      path: `users/${userId}`,
      cause: readErr,
    });
  }
  const cleanEmail = (fallbackUser?.email || auth?.currentUser?.email || '').toLowerCase().trim().slice(0, 120);
  const validFallbackRole =
    fallbackUser?.role && VALID_USER_ROLE_SET.has(fallbackUser.role) ? fallbackUser.role : 'REGISTERED_USER';

  if (!existingSnap.exists()) {
    const initName =
      (updates.fullName || fallbackUser?.fullName || auth?.currentUser?.displayName || '').trim() ||
      cleanEmail.split('@')[0] ||
      'Movement Member';

    const validCategory =
      updates.membershipCategory && VALID_MEMBERSHIP_CATEGORY_SET.has(updates.membershipCategory)
        ? updates.membershipCategory
        : fallbackUser?.membershipCategory && VALID_MEMBERSHIP_CATEGORY_SET.has(fallbackUser.membershipCategory)
        ? fallbackUser.membershipCategory
        : undefined;

    const newDocPayload = stripOversizedDataUrls({
      fullName: initName.slice(0, 100),
      email: cleanEmail,
      role: validFallbackRole,
      accountStatus: fallbackUser?.accountStatus || 'ACTIVE',
      createdAt:
        pickEarliestValidIsoDate([
          fallbackUser?.createdAt,
          toValidIsoTimestamp(auth?.currentUser?.metadata?.creationTime),
        ]) || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      firebaseUid: fallbackUser?.firebaseUid || userId,
      verifiedActionsCount: fallbackUser?.verifiedActionsCount || 0,
      verifiedPoints: fallbackUser?.verifiedPoints || 0,
      verifiedReusableBagUses: fallbackUser?.verifiedReusableBagUses || 0,
      verifiedBagsAvoided: fallbackUser?.verifiedBagsAvoided || 0,
      verifiedCo2eAvoidedGramsMin: fallbackUser?.verifiedCo2eAvoidedGramsMin || 0,
      verifiedCo2eAvoidedGramsMax: fallbackUser?.verifiedCo2eAvoidedGramsMax || 0,
      ...(validCategory ? { membershipCategory: validCategory } : {}),
      ...(updates.termsAccepted !== undefined
        ? { termsAccepted: updates.termsAccepted }
        : fallbackUser?.termsAccepted !== undefined
        ? { termsAccepted: fallbackUser.termsAccepted }
        : {}),
      ...(updates.termsVersion
        ? { termsVersion: String(updates.termsVersion).slice(0, 64) }
        : fallbackUser?.termsVersion
        ? { termsVersion: String(fallbackUser.termsVersion).slice(0, 64) }
        : {}),
      ...(updates.termsAcceptedAt
        ? { termsAcceptedAt: String(updates.termsAcceptedAt).slice(0, 64) }
        : fallbackUser?.termsAcceptedAt
        ? { termsAcceptedAt: String(fallbackUser.termsAcceptedAt).slice(0, 64) }
        : {}),
      ...(updates.profileImageUrl !== undefined ? { profileImageUrl: updates.profileImageUrl } : {}),
      ...(updates.avatarUrl !== undefined ? { avatarUrl: updates.avatarUrl } : {}),
      ...(updates.bio !== undefined ? { bio: String(updates.bio).slice(0, 1000) } : {}),
      ...(updates.nationality !== undefined ? { nationality: String(updates.nationality).trim().slice(0, 80) } : {}),
      ...(updates.countryOfResidence !== undefined ? { countryOfResidence: String(updates.countryOfResidence).trim().slice(0, 80) } : {}),
      ...(updates.stateRegion !== undefined ? { stateRegion: String(updates.stateRegion).trim().slice(0, 80) } : {}),
      ...(updates.cityTown !== undefined ? { cityTown: String(updates.cityTown).trim().slice(0, 80) } : {}),
      ...(updates.gender !== undefined ? { gender: String(updates.gender).trim().slice(0, 40) } : {}),
      ...(updates.ageRange !== undefined ? { ageRange: String(updates.ageRange).trim().slice(0, 32) } : {}),
      ...(updates.dateOfBirth !== undefined ? { dateOfBirth: String(updates.dateOfBirth).trim().slice(0, 32) } : {}),
      ...(updates.institutionName !== undefined ? { institutionName: String(updates.institutionName).trim().slice(0, 150) } : {}),
      ...(updates.institutionCountry !== undefined ? { institutionCountry: String(updates.institutionCountry).trim().slice(0, 80) } : {}),
      ...(Array.isArray(updates.environmentalInterests)
        ? {
            environmentalInterests: updates.environmentalInterests
              .map((v) => String(v).trim().slice(0, 60))
              .filter(Boolean)
              .slice(0, 12),
          }
        : {}),
      ...(updates.preferredLanguage !== undefined ? { preferredLanguage: String(updates.preferredLanguage).trim().slice(0, 48) } : {}),
      ...(updates.socialLinks !== undefined
        ? { socialLinks: sanitizeSocialLinks(updates.socialLinks).links }
        : {}),
      ...(updates.profilePrivacy !== undefined
        ? { profilePrivacy: normalizeProfilePrivacy(updates.profilePrivacy) }
        : {}),
    });

    try {
      await setDoc(userRef, newDocPayload);
      recordFirestoreWriteOrigin('updateUserProfile_create', 1);
    } catch (createErr: any) {
      if (createErr?.code === 'permission-denied') {
        await setDoc(userRef, {
          ...newDocPayload,
          role: validFallbackRole === 'TOP_ADMIN' ? 'TOP_ADMIN' : 'REGISTERED_USER',
          verifiedActionsCount: 0,
          verifiedPoints: 0,
          verifiedReusableBagUses: 0,
          verifiedBagsAvoided: 0,
          verifiedCo2eAvoidedGramsMin: 0,
          verifiedCo2eAvoidedGramsMax: 0,
        });
        recordFirestoreWriteOrigin('updateUserProfile_create', 1);
      } else {
        throw createErr;
      }
    }
    invalidateFirestoreCache('userDoc_' + userId);
    return;
  }

  const existingData = (existingSnap.data() || {}) as Partial<User>;
  const safePayload: Record<string, any> = {};
  const updatesRecord = updates as Record<string, any>;
  for (const key of OWNER_PROFILE_UPDATE_KEYS) {
    if (updatesRecord[key] !== undefined) {
      if (key === 'fullName') {
        const cleanName = String(updatesRecord.fullName || '').trim().slice(0, 100);
        if (cleanName) safePayload.fullName = cleanName;
      } else if (key === 'bio') {
        safePayload.bio = String(updatesRecord.bio || '').slice(0, 1000);
      } else if (
        key === 'nationality' ||
        key === 'countryOfResidence' ||
        key === 'stateRegion' ||
        key === 'cityTown' ||
        key === 'institutionCountry'
      ) {
        safePayload[key] = String(updatesRecord[key] || '').trim().slice(0, 80);
      } else if (key === 'gender') {
        safePayload.gender = String(updatesRecord.gender || '').trim().slice(0, 40);
      } else if (key === 'ageRange' || key === 'dateOfBirth') {
        safePayload[key] = String(updatesRecord[key] || '').trim().slice(0, 32);
      } else if (key === 'institutionName') {
        safePayload.institutionName = String(updatesRecord.institutionName || '').trim().slice(0, 150);
      } else if (key === 'preferredLanguage') {
        safePayload.preferredLanguage = String(updatesRecord.preferredLanguage || '').trim().slice(0, 48);
      } else if (key === 'environmentalInterests') {
        safePayload.environmentalInterests = Array.isArray(updatesRecord.environmentalInterests)
          ? updatesRecord.environmentalInterests
              .map((v: any) => String(v).trim().slice(0, 60))
              .filter(Boolean)
              .slice(0, 12)
          : [];
      } else if (key === 'socialLinks') {
        const sanitized = sanitizeSocialLinks(updatesRecord.socialLinks);
        const firstErr = Object.values(sanitized.errors)[0];
        if (firstErr) {
          throw new Error(firstErr);
        }
        safePayload.socialLinks = sanitized.links;
      } else if (key === 'profilePrivacy') {
        safePayload.profilePrivacy = normalizeProfilePrivacy(updatesRecord.profilePrivacy);
      } else if (key === 'membershipCategory') {
        if (
          VALID_MEMBERSHIP_CATEGORY_SET.has(updatesRecord.membershipCategory) &&
          existingData.membershipCategory !== updatesRecord.membershipCategory
        ) {
          safePayload.membershipCategory = updatesRecord.membershipCategory;
        }
      } else if (key === 'termsVersion' || key === 'termsAcceptedAt') {
        if (updatesRecord[key]) {
          safePayload[key] = String(updatesRecord[key]).slice(0, 64);
        }
      } else {
        safePayload[key] = updatesRecord[key];
      }
    }
  }

  // Self-heal missing required schema fields ONLY when the self-healing security rule branch
  // applies (role, email, or fullName is missing). Otherwise standard owner update rule forbids accountStatus/createdAt/email.
  const needsSelfHealSchemaRepair =
    !existingData.role ||
    !VALID_USER_ROLE_SET.has(existingData.role as string) ||
    !existingData.email ||
    typeof existingData.email !== 'string' ||
    existingData.email.trim() === '' ||
    !existingData.fullName ||
    typeof existingData.fullName !== 'string' ||
    existingData.fullName.trim() === '';

  if (!existingData.fullName || typeof existingData.fullName !== 'string' || existingData.fullName.trim() === '' || existingData.fullName.length > 100) {
    if (!safePayload.fullName) {
      safePayload.fullName = (
        (typeof existingData.fullName === 'string' && existingData.fullName.trim()) ||
        fallbackUser?.fullName ||
        auth?.currentUser?.displayName ||
        cleanEmail.split('@')[0] ||
        'Movement Member'
      ).slice(0, 100);
    }
  }
  if (needsSelfHealSchemaRepair) {
    if (!existingData.email && cleanEmail) {
      safePayload.email = cleanEmail;
    }
    if (!existingData.role || !VALID_USER_ROLE_SET.has(existingData.role as string)) {
      safePayload.role = validFallbackRole;
    }
    if (!existingData.accountStatus) {
      safePayload.accountStatus = fallbackUser?.accountStatus || 'ACTIVE';
    }
    if (!existingData.createdAt || !parseValidIsoTimestamp(existingData.createdAt)) {
      safePayload.createdAt =
        pickEarliestValidIsoDate([
          existingData.createdAt,
          fallbackUser?.createdAt,
          toValidIsoTimestamp(auth?.currentUser?.metadata?.creationTime),
        ]) || new Date().toISOString();
    }
  }
  if (typeof existingData.bio === 'string' && existingData.bio.length > 1000 && safePayload.bio === undefined) {
    safePayload.bio = existingData.bio.slice(0, 1000);
  }
  if (!existingData.firebaseUid && fallbackUser?.firebaseUid) {
    safePayload.firebaseUid = fallbackUser.firebaseUid;
  }

  const sanitizedPatch = stripOversizedDataUrls(safePayload);
  const diffPatch: Record<string, any> = {};
  for (const [k, nextVal] of Object.entries(sanitizedPatch)) {
    const prevVal = (existingData as Record<string, any>)[k];
    const unchanged =
      nextVal === prevVal ||
      (typeof nextVal === 'string' && typeof prevVal === 'string' && nextVal === prevVal) ||
      (typeof nextVal === 'object' &&
        nextVal !== null &&
        prevVal !== null &&
        typeof prevVal === 'object' &&
        JSON.stringify(nextVal) === JSON.stringify(prevVal));
    if (!unchanged) {
      diffPatch[k] = nextVal;
    }
  }

  if (Object.keys(diffPatch).length === 0) {
    return;
  }

  diffPatch.updatedAt = new Date().toISOString();

  try {
    await updateDoc(userRef, diffPatch);
    recordFirestoreWriteOrigin('updateUserProfile', 1);
    invalidateFirestoreCache('userDoc_' + userId);
    clearFirestoreServiceStatus();
  } catch (writeErr: any) {
    reportFirestoreError(writeErr, 'updateUserProfileFieldsInFirestore.updateDoc');
    logStructuredFirestoreError(writeErr, 'update', `users/${userId}`, auth?.currentUser?.uid);
    const cat = classifyFirestoreError(writeErr);
    throw new FirestoreOperationError(formatFirestoreErrorMessage(writeErr), cat, {
      code: writeErr?.code,
      operation: 'update',
      path: `users/${userId}`,
      cause: writeErr,
    });
  }
}

function mergeDuplicateUserRecords(records: User[], preferredTermsVersion?: string): User | null {
  if (records.length === 0) return null;
  if (records.length === 1) return records[0];

  const roleWeight = (role?: string) => (role === 'TOP_ADMIN' ? 3 : role === 'ADMIN' ? 2 : 1);
  const completenessScore = (u: User) => {
    let score = 0;
    if (u.termsAccepted === true) score += 20;
    if (preferredTermsVersion && u.termsVersion === preferredTermsVersion) score += 30;
    else if (u.termsVersion) score += 10;
    if (u.membershipCategory && VALID_MEMBERSHIP_CATEGORY_SET.has(u.membershipCategory)) score += 25;
    if (u.email) score += 10;
    if (u.fullName && !isGenericDisplayName(u.fullName, u.email)) score += 8;
    if ((Number(u.verifiedPoints) || 0) > 0) score += 5;
    score += roleWeight(u.role) * 2;
    return score;
  };

  const sorted = [...records].sort((a, b) => completenessScore(b) - completenessScore(a));
  const primary = sorted[0];
  const merged: User = { ...primary };

  for (const candidate of sorted.slice(1)) {
    if (!merged.membershipCategory && candidate.membershipCategory) {
      merged.membershipCategory = candidate.membershipCategory;
    }
    if (merged.termsAccepted !== true && candidate.termsAccepted === true) {
      merged.termsAccepted = true;
    }
    if (
      preferredTermsVersion &&
      merged.termsVersion !== preferredTermsVersion &&
      candidate.termsAccepted === true &&
      candidate.termsVersion === preferredTermsVersion
    ) {
      merged.termsVersion = candidate.termsVersion;
      if (candidate.termsAcceptedAt) merged.termsAcceptedAt = candidate.termsAcceptedAt;
    } else if (!merged.termsVersion && candidate.termsVersion) {
      merged.termsVersion = candidate.termsVersion;
    }
    if (!merged.termsAcceptedAt && candidate.termsAcceptedAt) {
      merged.termsAcceptedAt = candidate.termsAcceptedAt;
    }
    if (isGenericDisplayName(merged.fullName, merged.email) && candidate.fullName && !isGenericDisplayName(candidate.fullName, candidate.email || merged.email)) {
      merged.fullName = candidate.fullName;
    }
    if (!merged.profileImageUrl && candidate.profileImageUrl) merged.profileImageUrl = candidate.profileImageUrl;
    if (!merged.avatarUrl && candidate.avatarUrl) merged.avatarUrl = candidate.avatarUrl;
    if (!merged.bio && candidate.bio) merged.bio = candidate.bio;
    if (!merged.nationality && candidate.nationality) merged.nationality = candidate.nationality;
    if (!merged.countryOfResidence && candidate.countryOfResidence) merged.countryOfResidence = candidate.countryOfResidence;
    if (!merged.stateRegion && candidate.stateRegion) merged.stateRegion = candidate.stateRegion;
    if (!merged.cityTown && candidate.cityTown) merged.cityTown = candidate.cityTown;
    if (!merged.gender && candidate.gender) merged.gender = candidate.gender;
    if (!merged.ageRange && candidate.ageRange) merged.ageRange = candidate.ageRange;
    if (!merged.dateOfBirth && candidate.dateOfBirth) merged.dateOfBirth = candidate.dateOfBirth;
    if (!merged.institutionName && candidate.institutionName) merged.institutionName = candidate.institutionName;
    if (!merged.institutionCountry && candidate.institutionCountry) merged.institutionCountry = candidate.institutionCountry;
    if (!merged.preferredLanguage && candidate.preferredLanguage) merged.preferredLanguage = candidate.preferredLanguage;
    if ((!merged.environmentalInterests || merged.environmentalInterests.length === 0) && candidate.environmentalInterests?.length) {
      merged.environmentalInterests = candidate.environmentalInterests;
    }
    if (!merged.socialLinks && candidate.socialLinks) merged.socialLinks = candidate.socialLinks;
    if (!merged.profilePrivacy && candidate.profilePrivacy) merged.profilePrivacy = candidate.profilePrivacy;
    if (!merged.email && candidate.email) merged.email = candidate.email;
    if (!merged.firebaseUid && candidate.firebaseUid) merged.firebaseUid = candidate.firebaseUid;
    const earliestMergedDate = pickEarliestValidIsoDate([merged.createdAt, candidate.createdAt]);
    if (earliestMergedDate) {
      merged.createdAt = earliestMergedDate;
    }
    if (roleWeight(candidate.role) > roleWeight(merged.role)) {
      merged.role = candidate.role;
    }
    merged.verifiedActionsCount = Math.max(Number(merged.verifiedActionsCount) || 0, Number(candidate.verifiedActionsCount) || 0);
    merged.verifiedPoints = Math.max(Number(merged.verifiedPoints) || 0, Number(candidate.verifiedPoints) || 0);
    merged.verifiedReusableBagUses = Math.max(Number(merged.verifiedReusableBagUses) || 0, Number(candidate.verifiedReusableBagUses) || 0);
    merged.verifiedBagsAvoided = Math.max(Number(merged.verifiedBagsAvoided) || 0, Number(candidate.verifiedBagsAvoided) || 0);
    const mergedCo2 = resolveUserCo2eGramsRange(merged);
    merged.verifiedCo2eAvoidedGramsMin = mergedCo2.co2eMinGrams;
    merged.verifiedCo2eAvoidedGramsMax = mergedCo2.co2eMaxGrams;
  }

  return merged;
}

export async function getUserByEmailFromFirestore(
  email: string,
  preferredTermsVersion?: string
): Promise<User | null> {
  if (!db || !email) return null;
  const trimmedEmail = email.trim();
  const cleanEmail = trimmedEmail.toLowerCase();
  try {
    const snap = await getDocs(query(collection(db, 'users'), where('email', '==', cleanEmail), limit(10)));
    recordFirestoreReadOrigin('getUserByEmail', snap.size, true);
    if (!snap.empty) {
      const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() } as User));
      return mergeDuplicateUserRecords(docs, preferredTermsVersion);
    }
    if (trimmedEmail && trimmedEmail !== cleanEmail) {
      const exactSnap = await getDocs(query(collection(db, 'users'), where('email', '==', trimmedEmail), limit(10)));
      recordFirestoreReadOrigin('getUserByEmail', exactSnap.size, true);
      if (!exactSnap.empty) {
        const docs = exactSnap.docs.map((d) => ({ id: d.id, ...d.data() } as User));
        return mergeDuplicateUserRecords(docs, preferredTermsVersion);
      }
    }
    return null;
  } catch (err: any) {
    reportFirestoreError(err, 'getUserByEmailFromFirestore');
    logStructuredFirestoreError(err, 'list', 'users', auth?.currentUser?.uid);
    const cat = classifyFirestoreError(err);
    if (isTransientOrQuotaFirestoreError(err) || cat === 'PERMISSION_DENIED') {
      throw new FirestoreOperationError(formatFirestoreErrorMessage(err), cat, {
        code: err?.code,
        operation: 'list',
        path: 'users',
        cause: err,
      });
    }
    warnFirestore('getUserByEmail error', err);
    return null;
  }
}

/**
 * Resolves the authoritative User profile by checking both the canonical Firebase UID document
 * and any email-matched or firebaseUid-matched records (so partial/skeleton UID docs never mask saved onboarding state).
 */
export async function resolveUserByIdentityFromFirestore(
  uid: string,
  email?: string | null,
  preferredTermsVersion?: string,
  bypassCache = false
): Promise<User | null> {
  if (!db || !uid) return null;
  const uidDoc = await getUserFromFirestore(uid, bypassCache);
  const rawEmail = (email || uidDoc?.email || '').trim();
  const cleanEmail = rawEmail.toLowerCase();

  const criticalFieldsMissing =
    !uidDoc ||
    !uidDoc.email ||
    !uidDoc.role ||
    !uidDoc.membershipCategory ||
    uidDoc.termsAccepted !== true ||
    (preferredTermsVersion ? uidDoc.termsVersion !== preferredTermsVersion : !uidDoc.termsVersion) ||
    isGenericDisplayName(uidDoc.fullName, cleanEmail);

  const emailCheckCacheKey = `emailFallbackChecked_${uid}`;
  const checkedRecently =
    !bypassCache && (fsValueCache.get(emailCheckCacheKey)?.expiresAt || 0) > Date.now();
  const bioNeedsSessionCheck = !checkedRecently && !uidDoc?.updatedAt && uidDoc?.bio === undefined;

  let emailDoc: User | null = null;
  if (rawEmail && (criticalFieldsMissing || bioNeedsSessionCheck)) {
    emailDoc = await getUserByEmailFromFirestore(rawEmail, preferredTermsVersion);
    if (!criticalFieldsMissing) {
      fsValueCache.set(emailCheckCacheKey, {
        value: true,
        expiresAt: Date.now() + FS_SETTINGS_TTL_MS,
      });
    }
  }

  let firebaseUidDoc: User | null = null;
  if (!uidDoc && !emailDoc) {
    try {
      const fbUidSnap = await getDocs(
        query(collection(db, 'users'), where('firebaseUid', '==', uid), limit(10))
      );
      recordFirestoreReadOrigin('resolveUserByIdentity_uidFallback', fbUidSnap.size, true);
      if (!fbUidSnap.empty) {
        const docs = fbUidSnap.docs.map((d) => ({ id: d.id, ...d.data() } as User));
        firebaseUidDoc = mergeDuplicateUserRecords(docs, preferredTermsVersion);
      }
    } catch {
      // Fallback query is best-effort
    }
  }

  const secondaryDoc = emailDoc || firebaseUidDoc;

  if (!uidDoc && !secondaryDoc) return null;
  if (!uidDoc && secondaryDoc) {
    return {
      ...secondaryDoc,
      id: uid,
      firebaseUid: uid,
    };
  }
  if (uidDoc && !secondaryDoc) {
    return {
      ...uidDoc,
      id: uid,
      firebaseUid: uidDoc.firebaseUid || uid,
    };
  }

  // Both exist: merge preferring canonical UID doc for current onboarding/profile state,
  // while restoring any missing classification/terms/stats from the email-matched record.
  const merged = mergeDuplicateUserRecords(
    [
      { ...uidDoc!, id: uid, firebaseUid: uid },
      ...(secondaryDoc && secondaryDoc.id !== uid ? [{ ...secondaryDoc, id: uid, firebaseUid: uid }] : []),
    ],
    preferredTermsVersion
  );
  if (!merged) return null;

  return {
    ...merged,
    ...(uidDoc?.membershipCategory && VALID_MEMBERSHIP_CATEGORY_SET.has(uidDoc.membershipCategory)
      ? { membershipCategory: uidDoc.membershipCategory }
      : {}),
    ...(uidDoc?.termsAccepted === true &&
    (!preferredTermsVersion || uidDoc.termsVersion === preferredTermsVersion)
      ? {
          termsAccepted: true,
          ...(uidDoc.termsVersion ? { termsVersion: uidDoc.termsVersion } : {}),
          ...(uidDoc.termsAcceptedAt ? { termsAcceptedAt: uidDoc.termsAcceptedAt } : {}),
        }
      : {}),
  };
}

/**
 * Reconciles a single user's verified points, environmental metrics, and wiped profile metadata
 * from authoritative Cloud Firestore collections (approved submissions, pointsLedger, communityPosts, admins).
 */
export async function reconcileUserStatsFromFirestore(
  user: User,
  isAdminUser = false
): Promise<User> {
  if (!db || !user?.id) return user;
  try {
    const cleanEmail = (user.email || '').toLowerCase().trim();
    const candidateIds = Array.from(
      new Set([user.id, user.firebaseUid, auth?.currentUser?.uid].filter((v): v is string => Boolean(v && v.trim())))
    );

    const [ledgerSnaps, subSnaps] = await Promise.all([
      Promise.all(
        candidateIds.map((cid) =>
          getDocs(query(collection(db, 'pointsLedger'), where('userId', '==', cid), limit(100))).catch(() => ({
            docs: [],
          }))
        )
      ),
      Promise.all(
        candidateIds.map((cid) =>
          getDocs(query(collection(db, 'submissions'), where('userId', '==', cid), limit(100))).catch(() => ({
            docs: [],
          }))
        )
      ),
    ]);

    const subMap = new Map<string, ProofSubmission>();
    for (const snap of subSnaps) {
      for (const d of snap.docs || []) {
        const s = { id: d.id, ...d.data() } as ProofSubmission;
        const matchesUser =
          candidateIds.includes(s.userId) ||
          (cleanEmail && (s.userEmail || '').toLowerCase().trim() === cleanEmail);
        if (matchesUser) {
          subMap.set(d.id, s);
        }
      }
    }
    const userSubs = Array.from(subMap.values());
    const approvedSubs = userSubs.filter((s) => s.status === 'APPROVED');

    const needsProfileRecovery =
      isGenericDisplayName(user.fullName, cleanEmail) ||
      !user.membershipCategory ||
      (!user.profileImageUrl && !user.avatarUrl);

    const [settings, challengesList, postsSnap, adminSnap] = await Promise.all([
      approvedSubs.length > 0
        ? fetchImpactSettingsFromFirestore()
        : Promise.resolve(normalizeImpactSettings()),
      approvedSubs.length > 0
        ? fetchChallengesFromFirestore().catch(() => [] as Challenge[])
        : Promise.resolve([] as Challenge[]),
      needsProfileRecovery
        ? getDocs(
            query(collection(db, 'communityPosts'), where('userId', 'in', candidateIds.slice(0, 10)), limit(25))
          ).catch(() => ({
            docs: [],
          }))
        : Promise.resolve({ docs: [] }),
      isGenericDisplayName(user.fullName, cleanEmail)
        ? getDoc(doc(db, 'admins', user.id)).catch(() => null)
        : Promise.resolve(null),
    ]);
    recordFirestoreRequest('reconcileUserStats');
    const reconciledReadCount =
      ledgerSnaps.reduce((sum, s) => sum + (s.docs?.length || 0), 0) +
      subSnaps.reduce((sum, s) => sum + (s.docs?.length || 0), 0) +
      (postsSnap.docs?.length || 0) +
      (adminSnap ? 1 : 0);
    recordFirestoreReadDocs(reconciledReadCount, 'reconcileUserStats');

    const challengePointsMap = new Map<string, number>();
    challengesList.forEach((ch) => {
      challengePointsMap.set(ch.id, Number(ch.pointsReward) || 15);
    });

    let calcPoints = 0;
    let calcActions = 0;
    let calcReusable = 0;
    let calcBags = 0;
    let calcCo2Min = 0;
    let calcCo2Max = 0;

    for (const s of approvedSubs) {
      const isChallengeSub = s.submissionCategory === 'CHALLENGE' || Boolean(s.challengeId);
      const pts = Number(
        s.creditedPoints ??
          s.pointsAwarded ??
          s.calculatedPeerPoints ??
          (isChallengeSub
            ? s.originalChallengePoints || challengePointsMap.get(s.challengeId || '') || 15
            : settings.pointsPerApprovedAction)
      );
      const bags = Number(
        s.bagsAvoided ??
          s.bagsCountCredited ??
          BAGS_AVOIDED_PER_TRIP
      );
      const reusable = Number(
        s.reusableUsesCredited ?? (s.actionType === 'USED_REUSABLE_BAG' ? 1 : 0)
      );
      const subCo2 = calculateCo2eAvoidedRange(
        bags,
        settings.co2eMinGramsPerBag,
        settings.co2eMaxGramsPerBag
      );
      const co2Min = subCo2.co2eMin;
      const co2Max = subCo2.co2eMax;

      calcPoints += pts;
      calcActions += 1;
      calcReusable += reusable;
      calcBags += bags;
      calcCo2Min += co2Min;
      calcCo2Max += co2Max;
    }
    calcPoints = Number(calcPoints.toFixed(2));

    const ledgerMap = new Map<string, PointsTransaction>();
    for (const snap of ledgerSnaps) {
      for (const d of snap.docs || []) {
        ledgerMap.set(d.id, { id: d.id, ...d.data() } as PointsTransaction);
      }
    }
    const ledgerNet = Number(
      Array.from(ledgerMap.values())
        .reduce((sum, tx) => sum + (Number(tx.pointsDelta ?? tx.deltaPoints ?? 0)), 0)
        .toFixed(2)
    );

    const nextPoints = Math.max(Number(user.verifiedPoints) || 0, calcPoints, ledgerNet > 0 ? ledgerNet : 0);
    const nextActions = Math.max(Number(user.verifiedActionsCount) || 0, calcActions);
    const nextReusable = Math.max(Number(user.verifiedReusableBagUses) || 0, calcReusable);
    const nextBags = Math.max(Number(user.verifiedBagsAvoided) || 0, calcBags);
    const authoritativeCo2 = calculateCo2eAvoidedRange(
      nextBags > 0 ? nextBags : nextReusable > 0 ? nextReusable : nextActions,
      settings.co2eMinGramsPerBag,
      settings.co2eMaxGramsPerBag
    );
    const nextCo2Min = authoritativeCo2.co2eMin;
    const nextCo2Max = authoritativeCo2.co2eMax;

    // Recover wiped profile fields (fullName, profileImageUrl, membershipCategory) from trusted records
    const posts = (postsSnap.docs || []).map((d) => d.data() as CommunityPost);
    let recoveredName = user.fullName;
    if (isGenericDisplayName(recoveredName, cleanEmail)) {
      const authDisplay = auth?.currentUser?.displayName;
      const subName = userSubs.find((s) => !isGenericDisplayName(s.userName, cleanEmail))?.userName;
      const postName = posts.find((p) => !isGenericDisplayName(p.userName, cleanEmail))?.userName;
      const adminName = adminSnap?.exists() ? (adminSnap.data()?.name as string | undefined) : undefined;
      const bestCandidate = [authDisplay, subName, postName, adminName].find(
        (n) => n && !isGenericDisplayName(n, cleanEmail)
      );
      if (bestCandidate) {
        recoveredName = bestCandidate.trim().slice(0, 100);
      } else if (!recoveredName || recoveredName.trim().toLowerCase() === 'user') {
        recoveredName = cleanEmail.split('@')[0] || 'Movement Member';
      }
    }

    const recoveredPhoto =
      user.profileImageUrl ||
      user.avatarUrl ||
      posts.find((p) => p.userProfileImageUrl || p.userAvatarUrl)?.userProfileImageUrl ||
      posts.find((p) => p.userAvatarUrl)?.userAvatarUrl ||
      auth?.currentUser?.photoURL ||
      undefined;

    const recoveredCategory =
      user.membershipCategory ||
      posts.find((p) => p.userMembershipCategory)?.userMembershipCategory;

    const reconciled: User = {
      ...user,
      fullName: recoveredName,
      ...(recoveredPhoto ? { profileImageUrl: recoveredPhoto } : {}),
      ...(recoveredCategory ? { membershipCategory: recoveredCategory } : {}),
      verifiedPoints: nextPoints,
      verifiedActionsCount: nextActions,
      verifiedReusableBagUses: nextReusable,
      verifiedBagsAvoided: nextBags,
      verifiedCo2eAvoidedGramsMin: nextCo2Min,
      verifiedCo2eAvoidedGramsMax: nextCo2Max,
    };

    // Persist restored/normalized fields back to Firestore cleanly when appropriate
    const statsNeedRestore =
      nextPoints > (Number(user.verifiedPoints) || 0) ||
      nextActions > (Number(user.verifiedActionsCount) || 0) ||
      nextReusable > (Number(user.verifiedReusableBagUses) || 0) ||
      nextBags > (Number(user.verifiedBagsAvoided) || 0) ||
      nextCo2Min !== (Number(user.verifiedCo2eAvoidedGramsMin) || 0) ||
      nextCo2Max !== (Number(user.verifiedCo2eAvoidedGramsMax) || 0);

    const persistableRecoveredPhoto =
      recoveredPhoto && !recoveredPhoto.trim().startsWith('data:') ? recoveredPhoto : undefined;

    const profileNeedsRestore =
      recoveredName.trim() !== (user.fullName || '').trim() ||
      Boolean(persistableRecoveredPhoto && !user.profileImageUrl) ||
      Boolean(recoveredCategory && !user.membershipCategory);

    if (isAdminUser && (statsNeedRestore || profileNeedsRestore)) {
      const restorePayload: Record<string, any> = stripOversizedDataUrls({
        fullName: recoveredName,
        verifiedPoints: nextPoints,
        verifiedActionsCount: nextActions,
        verifiedReusableBagUses: nextReusable,
        verifiedBagsAvoided: nextBags,
        verifiedCo2eAvoidedGramsMin: nextCo2Min,
        verifiedCo2eAvoidedGramsMax: nextCo2Max,
        updatedAt: new Date().toISOString(),
        ...(persistableRecoveredPhoto ? { profileImageUrl: persistableRecoveredPhoto } : {}),
        ...(recoveredCategory ? { membershipCategory: recoveredCategory } : {}),
      });
      updateDoc(doc(db, 'users', user.id), restorePayload)
        .then(() => {
          recordFirestoreWriteOrigin('reconcileUserStats', 1);
        })
        .catch(() => {});
    } else if (profileNeedsRestore) {
      updateUserProfileFieldsInFirestore(
        user.id,
        {
          fullName: recoveredName,
          ...(persistableRecoveredPhoto ? { profileImageUrl: persistableRecoveredPhoto } : {}),
          ...(recoveredCategory ? { membershipCategory: recoveredCategory } : {}),
        },
        reconciled
      ).catch(() => {});
    }

    return reconciled;
  } catch (err) {
    console.warn('[Firestore] reconcileUserStats note:', err);
    return user;
  }
}

export interface ReconcileAndRecoverRosterOutcome {
  users: User[];
  submissions: ProofSubmission[];
  repairedCount: number;
  emailsRecoveredCount: number;
  datesRecoveredCount: number;
  createdUsersCount: number;
}

/**
 * Admin-authorized batch repair: restores cleared verified stats, missing emails,
 * earliest valid creation dates, roles, and wiped profile fields across all user
 * documents in Firestore from authoritative approved submissions, pointsLedger,
 * communityPosts, masterChallengeRegistrations, and admins.
 */
export async function reconcileAndRecoverUsersInFirestore(options?: {
  isTopAdmin?: boolean;
  impactSettingsOverride?: Partial<ImpactSettings>;
  recalculateSubmissions?: boolean;
}): Promise<ReconcileAndRecoverRosterOutcome> {
  if (!db || !auth?.currentUser) {
    return {
      users: [],
      submissions: [],
      repairedCount: 0,
      emailsRecoveredCount: 0,
      datesRecoveredCount: 0,
      createdUsersCount: 0,
    };
  }
  try {
    const [
      fetchedSettings,
      userDocs,
      subDocs,
      ledgerDocs,
      postDocs,
      regDocs,
      challengesList,
      adminsSnap,
    ] = await Promise.all([
      options?.impactSettingsOverride
        ? Promise.resolve(setActiveImpactSettings(options.impactSettingsOverride))
        : fetchImpactSettingsFromFirestore(),
      fetchQueryDocsPaginated(collection(db, 'users'), 300, 3000).catch(() => []),
      fetchQueryDocsPaginated(collection(db, 'submissions'), 400, 6000).catch(() => []),
      fetchQueryDocsPaginated(collection(db, 'pointsLedger'), 400, 6000).catch(() => []),
      fetchQueryDocsPaginated(collection(db, 'communityPosts'), 200, 1500).catch(() => []),
      fetchQueryDocsPaginated(collection(db, 'masterChallengeRegistrations'), 400, 3000).catch(
        () => []
      ),
      fetchChallengesFromFirestore().catch(() => [] as Challenge[]),
      getDocs(query(collection(db, 'admins'), limit(200))).catch(() => ({ docs: [] })),
    ]);

    recordFirestoreReadOrigin(
      'reconcileAllUsers',
      userDocs.length +
        subDocs.length +
        ledgerDocs.length +
        postDocs.length +
        regDocs.length +
        (adminsSnap.docs?.length || 0),
      true
    );

    const settings = normalizeImpactSettings(fetchedSettings);

    const challengePointsMap = new Map<string, number>();
    challengesList.forEach((ch) => {
      challengePointsMap.set(ch.id, Number(ch.pointsReward) || 15);
    });

    const subs = subDocs.map((d) => ({ id: d.id, ...d.data() } as ProofSubmission));
    const ledgerTxs = ledgerDocs.map((d) => ({ id: d.id, ...d.data() } as PointsTransaction));
    const posts = postDocs.map((d) => d.data() as CommunityPost);
    const registrations = regDocs.map((d) => d.data() as MasterChallengeRegistration);

    const adminMap = new Map<string, string>();
    const adminMetaById = new Map<
      string,
      { email?: string; name?: string; createdAt?: string; role?: 'TOP_ADMIN' | 'ADMIN'; status?: string }
    >();
    const adminMetaByEmail = new Map<
      string,
      { userId?: string; email?: string; name?: string; createdAt?: string; role?: 'TOP_ADMIN' | 'ADMIN'; status?: string }
    >();
    (adminsSnap.docs || []).forEach((d) => {
      const a = d.data() as AdminUserRecord;
      const cleanAdmEmail = (a.email || '').toLowerCase().trim();
      const createdIso = toValidIsoTimestamp(a.createdAt);
      if (a.name && a.userId) adminMap.set(a.userId, a.name);
      if (a.name && cleanAdmEmail) adminMap.set(cleanAdmEmail, a.name);
      const roleVal = a.role === 'TOP_ADMIN' || a.role === 'ADMIN' ? a.role : undefined;
      if (a.userId) {
        adminMetaById.set(a.userId, {
          email: cleanAdmEmail || undefined,
          name: a.name || undefined,
          createdAt: createdIso,
          role: roleVal,
          status: a.status,
        });
      }
      if (cleanAdmEmail) {
        adminMetaByEmail.set(cleanAdmEmail, {
          userId: a.userId || undefined,
          email: cleanAdmEmail,
          name: a.name || undefined,
          createdAt: createdIso,
          role: roleVal,
          status: a.status,
        });
      }
    });

    const authUserUid = auth.currentUser?.uid || '';
    const authUserEmail = (auth.currentUser?.email || '').toLowerCase().trim();
    const authUserCreatedIso = toValidIsoTimestamp(auth.currentUser?.metadata?.creationTime);

    let repairedCount = 0;
    let emailsRecoveredCount = 0;
    let datesRecoveredCount = 0;
    let createdUsersCount = 0;

    const repairedUsers: User[] = [];
    const knownIdentityIds = new Set<string>();
    const knownEmails = new Set<string>();

    const computeStatsAndProfileForIdentity = (
      baseUser: Partial<User> & { id: string },
      candidateIds: Set<string>,
      candidateEmail: string
    ) => {
      const userSubs = subs.filter(
        (s) =>
          candidateIds.has(s.userId) ||
          (candidateEmail && (s.userEmail || '').toLowerCase().trim() === candidateEmail)
      );
      const approved = userSubs.filter((s) => s.status === 'APPROVED');
      const userPosts = posts.filter((p) => candidateIds.has(p.userId));
      const userRegs = registrations.filter((r) => candidateIds.has(r.userId));
      const userLedgerNet = Number(
        ledgerTxs
          .filter((tx) => candidateIds.has(tx.userId))
          .reduce((sum, tx) => sum + Number(tx.pointsDelta ?? tx.deltaPoints ?? 0), 0)
          .toFixed(2)
      );

      let calcPoints = 0;
      let calcActions = 0;
      let calcReusable = 0;
      let calcBags = 0;
      let calcCo2Min = 0;
      let calcCo2Max = 0;

      for (const s of approved) {
        const isChallengeSub = s.submissionCategory === 'CHALLENGE' || Boolean(s.challengeId);
        const pts = Number(
          s.creditedPoints ??
            s.pointsAwarded ??
            s.calculatedPeerPoints ??
            (isChallengeSub
              ? s.originalChallengePoints || challengePointsMap.get(s.challengeId || '') || 15
              : settings.pointsPerApprovedAction)
        );
        const bags = Number(
          s.bagsAvoided ??
            s.bagsCountCredited ??
            BAGS_AVOIDED_PER_TRIP
        );
        const reusable = Number(
          s.reusableUsesCredited ?? (s.actionType === 'USED_REUSABLE_BAG' ? 1 : 0)
        );
        const subCo2 = calculateCo2eAvoidedRange(
          bags,
          settings.co2eMinGramsPerBag,
          settings.co2eMaxGramsPerBag
        );
        const co2Min = subCo2.co2eMin;
        const co2Max = subCo2.co2eMax;

        calcPoints += pts;
        calcActions += 1;
        calcReusable += reusable;
        calcBags += bags;
        calcCo2Min += co2Min;
        calcCo2Max += co2Max;
      }
      calcPoints = Number(calcPoints.toFixed(2));
      const authoritativePoints = Math.max(calcPoints, userLedgerNet > 0 ? userLedgerNet : 0);

      const adminMeta =
        adminMetaById.get(baseUser.id) ||
        (baseUser.firebaseUid ? adminMetaById.get(baseUser.firebaseUid) : undefined) ||
        (candidateEmail ? adminMetaByEmail.get(candidateEmail) : undefined);

      const recoveredEmail =
        candidateEmail ||
        adminMeta?.email ||
        userSubs
          .map((s) => (s.userEmail || '').toLowerCase().trim())
          .find((e) => Boolean(e)) ||
        (authUserUid && candidateIds.has(authUserUid) ? authUserEmail : '') ||
        '';

      const existingCreatedMs = parseValidIsoTimestamp(baseUser.createdAt);
      const earliestCreatedIso = pickEarliestValidIsoDate([
        baseUser.createdAt,
        baseUser.termsAcceptedAt,
        adminMeta?.createdAt,
        ...(authUserUid && candidateIds.has(authUserUid) ? [authUserCreatedIso] : []),
        ...userSubs.map((s) => s.submittedAt || (s as any).createdAt),
        ...userPosts.map((p) => p.createdAt),
        ...userRegs.map((r) => r.registeredAt),
      ]);
      const earliestCreatedMs = earliestCreatedIso ? Date.parse(earliestCreatedIso) : null;

      let resolvedName = typeof baseUser.fullName === 'string' ? baseUser.fullName.trim() : '';
      if (isGenericDisplayName(resolvedName, recoveredEmail)) {
        const bestName = [
          userSubs.find((s) => !isGenericDisplayName(s.userName, recoveredEmail))?.userName,
          userPosts.find((p) => !isGenericDisplayName(p.userName, recoveredEmail))?.userName,
          adminMap.get(baseUser.id),
          recoveredEmail ? adminMap.get(recoveredEmail) : undefined,
        ].find((n) => n && !isGenericDisplayName(n, recoveredEmail));
        if (bestName) {
          resolvedName = bestName.trim().slice(0, 100);
        } else if (!resolvedName) {
          resolvedName = (recoveredEmail ? recoveredEmail.split('@')[0] : 'Movement Member').slice(0, 100);
        }
      }

      const postImg = userPosts.find((p) => p.userProfileImageUrl || p.userAvatarUrl);
      const candidateImg = sanitizePublicRankingAvatar(
        postImg?.userProfileImageUrl ||
          postImg?.userAvatarUrl ||
          userSubs.find((s) => s.userProfileImageUrl)?.userProfileImageUrl
      );

      const candidateCat = [
        baseUser.membershipCategory,
        userPosts.find((p) => p.userMembershipCategory)?.userMembershipCategory,
        (userSubs.find((s) => (s as any).userMembershipCategory) as any)?.userMembershipCategory,
      ].find((c) => typeof c === 'string' && VALID_MEMBERSHIP_CATEGORY_SET.has(c)) as
        | User['membershipCategory']
        | undefined;

      const resolvedRole: User['role'] =
        baseUser.role === 'TOP_ADMIN' || baseUser.role === 'ADMIN' || baseUser.role === 'REGISTERED_USER'
          ? baseUser.role
          : adminMeta?.status === 'ACTIVE' && adminMeta.role
          ? adminMeta.role
          : 'REGISTERED_USER';

      return {
        userSubs,
        authoritativePoints,
        calcActions,
        calcReusable,
        calcBags,
        calcCo2Min,
        calcCo2Max,
        recoveredEmail,
        earliestCreatedIso,
        earliestCreatedMs,
        existingCreatedMs,
        resolvedName,
        candidateImg,
        candidateCat,
        resolvedRole,
      };
    };

    for (const uDoc of userDocs) {
      const u = { id: uDoc.id, ...uDoc.data() } as User;
      const existingEmail = (u.email || '').toLowerCase().trim();
      const ids = new Set([u.id, u.firebaseUid].filter(Boolean) as string[]);
      ids.forEach((idVal) => knownIdentityIds.add(idVal));
      if (existingEmail) knownEmails.add(existingEmail);

      const meta = computeStatsAndProfileForIdentity(u, ids, existingEmail);
      if (meta.recoveredEmail) knownEmails.add(meta.recoveredEmail);

      const updates: Record<string, any> = {};
      if (meta.authoritativePoints > (Number(u.verifiedPoints) || 0)) {
        updates.verifiedPoints = meta.authoritativePoints;
      }
      if (meta.calcActions > (Number(u.verifiedActionsCount) || 0)) {
        updates.verifiedActionsCount = meta.calcActions;
      }
      if (meta.calcReusable > (Number(u.verifiedReusableBagUses) || 0)) {
        updates.verifiedReusableBagUses = meta.calcReusable;
      }
      if (meta.calcBags > (Number(u.verifiedBagsAvoided) || 0)) {
        updates.verifiedBagsAvoided = meta.calcBags;
      }
      const resolvedUserBags =
        updates.verifiedBagsAvoided ??
        (Number(u.verifiedBagsAvoided) > 0
          ? Number(u.verifiedBagsAvoided)
          : updates.verifiedReusableBagUses ??
            (Number(u.verifiedReusableBagUses) > 0
              ? Number(u.verifiedReusableBagUses)
              : updates.verifiedActionsCount ?? (Number(u.verifiedActionsCount) || 0)));
      const authoritativeCo2 = calculateCo2eAvoidedRange(
        resolvedUserBags,
        settings.co2eMinGramsPerBag,
        settings.co2eMaxGramsPerBag
      );
      if (authoritativeCo2.co2eMin !== (Number(u.verifiedCo2eAvoidedGramsMin) || 0)) {
        updates.verifiedCo2eAvoidedGramsMin = authoritativeCo2.co2eMin;
      }
      if (authoritativeCo2.co2eMax !== (Number(u.verifiedCo2eAvoidedGramsMax) || 0)) {
        updates.verifiedCo2eAvoidedGramsMax = authoritativeCo2.co2eMax;
      }

      if (isGenericDisplayName(u.fullName, meta.recoveredEmail) && meta.resolvedName && meta.resolvedName !== u.fullName) {
        updates.fullName = meta.resolvedName.slice(0, 100);
      }

      if (!u.profileImageUrl && !u.avatarUrl && meta.candidateImg) {
        updates.profileImageUrl = meta.candidateImg;
      }

      if (!u.membershipCategory && meta.candidateCat) {
        updates.membershipCategory = meta.candidateCat;
      }

      if (options?.isTopAdmin) {
        if (!existingEmail && meta.recoveredEmail && meta.recoveredEmail.length <= 120) {
          updates.email = meta.recoveredEmail;
          emailsRecoveredCount += 1;
        }
        if (
          meta.earliestCreatedIso &&
          (meta.existingCreatedMs === null ||
            (meta.earliestCreatedMs !== null && meta.earliestCreatedMs < meta.existingCreatedMs - 60_000))
        ) {
          updates.createdAt = meta.earliestCreatedIso;
          datesRecoveredCount += 1;
        }
        if (!u.role || (u.role !== 'TOP_ADMIN' && u.role !== 'ADMIN' && u.role !== 'REGISTERED_USER')) {
          updates.role = meta.resolvedRole;
        }
        if (!u.accountStatus) {
          updates.accountStatus = 'ACTIVE';
        }
      }

      const nextUser: User = {
        ...u,
        ...updates,
        email: (updates.email ?? existingEmail) || '',
        createdAt: updates.createdAt || toValidIsoTimestamp(u.createdAt) || toValidIsoTimestamp(u.termsAcceptedAt) || '',
      };

      if (Object.keys(updates).length > 0) {
        updates.updatedAt = new Date().toISOString();
        nextUser.updatedAt = updates.updatedAt;
        try {
          await updateDoc(uDoc.ref, updates);
          recordFirestoreWriteOrigin('reconcileAllUsers', 1);
          repairedCount += 1;
        } catch {
          // Non-fatal: still return reconciled roster to Top Admin UI
        }
      }

      repairedUsers.push(nextUser);
    }

    // Also normalize/repair drifted CO2e fields on approved submissions in Firestore so stored submission records match impactSettings
    if (options?.isTopAdmin || options?.recalculateSubmissions) {
      for (let i = 0; i < subDocs.length; i++) {
        const sDoc = subDocs[i];
        const s = subs[i];
        if (!s || s.status !== 'APPROVED') continue;
        const bags = Number(s.bagsAvoided ?? s.bagsCountCredited ?? BAGS_AVOIDED_PER_TRIP);
        const targetCo2 = calculateCo2eAvoidedRange(
          bags,
          settings.co2eMinGramsPerBag,
          settings.co2eMaxGramsPerBag
        );
        if (
          Number(s.co2eGramsMin) !== targetCo2.co2eMin ||
          Number(s.co2eGramsMax) !== targetCo2.co2eMax ||
          Number(s.co2eMinCredited) !== targetCo2.co2eMin ||
          Number(s.co2eMaxCredited) !== targetCo2.co2eMax
        ) {
          subs[i] = {
            ...s,
            co2eGramsMin: targetCo2.co2eMin,
            co2eGramsMax: targetCo2.co2eMax,
            co2eMinCredited: targetCo2.co2eMin,
            co2eMaxCredited: targetCo2.co2eMax,
          };
          try {
            await updateDoc(sDoc.ref, {
              co2eGramsMin: targetCo2.co2eMin,
              co2eGramsMax: targetCo2.co2eMax,
              co2eMinCredited: targetCo2.co2eMin,
              co2eMaxCredited: targetCo2.co2eMax,
            });
            recordFirestoreWriteOrigin('reconcileSubmissionCo2e', 1);
          } catch {
            // Non-fatal: still use recalculated values in memory and cache
          }
        }
      }
    }

    // Reconstruct missing user documents for approved-submission authors whose user profile doc was lost
    if (options?.isTopAdmin) {
      const orphanByUid = new Map<string, ProofSubmission[]>();
      for (const s of subs) {
        const uid = typeof s.userId === 'string' ? s.userId.trim() : '';
        const sEmail = (s.userEmail || '').toLowerCase().trim();
        if (!uid) continue;
        if (knownIdentityIds.has(uid) || (sEmail && knownEmails.has(sEmail))) continue;
        if (!orphanByUid.has(uid)) orphanByUid.set(uid, []);
        orphanByUid.get(uid)!.push(s);
      }

      for (const [uid, orphanSubs] of orphanByUid.entries()) {
        if (!orphanSubs.some((s) => s.status === 'APPROVED')) continue;
        const ids = new Set([uid]);
        const initialEmail =
          orphanSubs.map((s) => (s.userEmail || '').toLowerCase().trim()).find((e) => Boolean(e)) || '';
        const meta = computeStatsAndProfileForIdentity({ id: uid }, ids, initialEmail);
        const safeEmail = (meta.recoveredEmail || '').slice(0, 120);
        const safeName = (meta.resolvedName || 'Movement Member').slice(0, 100);
        const createdIso = meta.earliestCreatedIso || new Date().toISOString();
        const newDocPayload: User = {
          id: uid,
          firebaseUid: uid,
          fullName: safeName,
          email: safeEmail,
          role: meta.resolvedRole,
          accountStatus: 'ACTIVE',
          createdAt: createdIso,
          updatedAt: new Date().toISOString(),
          verifiedPoints: meta.authoritativePoints,
          verifiedActionsCount: meta.calcActions,
          verifiedReusableBagUses: meta.calcReusable,
          verifiedBagsAvoided: meta.calcBags,
          verifiedCo2eAvoidedGramsMin: meta.calcCo2Min,
          verifiedCo2eAvoidedGramsMax: meta.calcCo2Max,
          ...(meta.candidateImg ? { profileImageUrl: meta.candidateImg } : {}),
          ...(meta.candidateCat ? { membershipCategory: meta.candidateCat } : {}),
        };
        try {
          await setDoc(doc(db, 'users', uid), newDocPayload, { merge: true });
          recordFirestoreWriteOrigin('recoverOrphanUser', 1);
          createdUsersCount += 1;
          repairedCount += 1;
          if (safeEmail) emailsRecoveredCount += 1;
          if (meta.earliestCreatedIso) datesRecoveredCount += 1;
        } catch {
          // Still surface recovered account in memory even if rules reject unusual ID
        }
        knownIdentityIds.add(uid);
        if (safeEmail) knownEmails.add(safeEmail);
        repairedUsers.push(newDocPayload);
      }
    }

    fsValueCache.delete('leaderboard');
    if (repairedUsers.length > 0) {
      await setCachedCategory('registeredUsers', repairedUsers).catch(() => {});
    } else if (repairedCount > 0) {
      await invalidateCachedCategory('registeredUsers').catch(() => {});
    }
    if (subs.length > 0) {
      await setCachedCategory('adminSubmissions', subs).catch(() => {});
    }

    return {
      users: repairedUsers,
      submissions: subs,
      repairedCount,
      emailsRecoveredCount,
      datesRecoveredCount,
      createdUsersCount,
    };
  } catch (err) {
    console.warn('[Firestore] reconcileAndRecoverUsers note:', err);
    return {
      users: [],
      submissions: [],
      repairedCount: 0,
      emailsRecoveredCount: 0,
      datesRecoveredCount: 0,
      createdUsersCount: 0,
    };
  }
}

export async function reconcileAllUsersFromSubmissionsInFirestore(): Promise<number> {
  const outcome = await reconcileAndRecoverUsersInFirestore({ isTopAdmin: false });
  return outcome.repairedCount;
}

export async function getUserFromFirestore(userId: string, bypassCache = false): Promise<User | null> {
  if (!db || !userId) return null;
  try {
    if (bypassCache) {
      invalidateFirestoreCache('userDoc_' + userId);
    }
    return await cachedFirestoreRead(
      'userDoc_' + userId,
      async () => {
        const userRef = doc(db!, 'users', userId);
        const snap = await getDoc(userRef);
        recordFirestoreReadDocs(snap.exists() ? 1 : 0, 'userDoc_' + userId);
        if (snap.exists()) {
          return { id: snap.id, ...snap.data() } as User;
        }
        return null;
      },
      FS_USER_TTL_MS
    );
  } catch (err: any) {
    reportFirestoreError(err, 'getUserFromFirestore');
    logStructuredFirestoreError(err, 'get', `users/${userId}`, auth?.currentUser?.uid);
    const cat = classifyFirestoreError(err);
    throw new FirestoreOperationError(formatFirestoreErrorMessage(err), cat, {
      code: err?.code,
      operation: 'get',
      path: `users/${userId}`,
      cause: err,
    });
  }
}

export async function getCachedPublicUserFromFirestore(
  userId: string,
  bypassCache = false
): Promise<User | null> {
  if (!userId) return null;
  const previousCached = await getCachedCategory<User>('publicUserProfiles', {
    subKey: userId,
    allowExpired: true,
  }).catch(() => null);

  const res = await readOrFetchCategory<User | null>({
    category: 'publicUserProfiles',
    subKey: userId,
    force: bypassCache,
    emptyIsValid: true,
    isValidResult: (u) => u !== null,
    fetcher: async () => {
      if (!auth?.currentUser) return previousCached?.data ?? null;
      const remote = await getUserFromFirestore(userId, bypassCache);
      if (remote && remote.bio === undefined && previousCached?.data?.bio !== undefined) {
        return { ...remote, bio: previousCached.data.bio };
      }
      return remote;
    },
  });
  return res.data;
}

/**
 * Resolves multiple public user profiles in a single batched `documentId() in [...]`
 * Firestore query (instead of N individual `getDoc` calls) while honoring IndexedDB
 * `publicUserProfiles` and L1 read-through TTL caching.
 */
export async function batchGetPublicUsersFromFirestore(
  userIds: string[]
): Promise<Map<string, User>> {
  const result = new Map<string, User>();
  const uniqueIds = Array.from(new Set(userIds.map((id) => String(id || '').trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return result;

  const missingIds: string[] = [];
  const previousCachedMap = new Map<string, User>();

  await Promise.all(
    uniqueIds.map(async (uid) => {
      const cached = await getCachedCategory<User>('publicUserProfiles', {
        subKey: uid,
        allowExpired: true,
      }).catch(() => null);
      if (cached?.data) {
        previousCachedMap.set(uid, cached.data);
        if (cached.freshness === 'fresh') {
          result.set(uid, cached.data);
          return;
        }
      }
      missingIds.push(uid);
    })
  );

  if (missingIds.length === 0 || !db || !auth?.currentUser || isQuotaCircuitOpen()) {
    // Serve stale cache gracefully if circuit is open or offline
    for (const uid of missingIds) {
      const fallback = previousCachedMap.get(uid);
      if (fallback) result.set(uid, fallback);
    }
    return result;
  }

  try {
    const fetchedMap = await sharedFirestoreReadCache.batchResolveByIds<Record<string, any>>(
      db,
      'users',
      missingIds,
      {
        ttlMs: FS_USER_TTL_MS,
        onNetworkChunkFetched: ({ returnedDocsCount }) => {
          recordFirestoreRequest('batchUsers');
          recordFirestoreReadDocs(returnedDocsCount, 'batchUsers');
        },
      }
    );
    resetQuotaCircuit();

    await Promise.all(
      missingIds.map(async (uid) => {
        const remote = fetchedMap.get(uid) as User | null | undefined;
        if (remote) {
          const prev = previousCachedMap.get(uid);
          const merged =
            remote.bio === undefined && prev?.bio !== undefined ? { ...remote, bio: prev.bio } : remote;
          result.set(uid, merged);
          await setCachedCategory('publicUserProfiles', merged, { subKey: uid }).catch(() => {});
        } else {
          const prev = previousCachedMap.get(uid);
          if (prev) result.set(uid, prev);
        }
      })
    );
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      tripQuotaCircuit();
    }
    for (const uid of missingIds) {
      const fallback = previousCachedMap.get(uid);
      if (fallback && !result.has(uid)) result.set(uid, fallback);
    }
  }

  return result;
}

export function subscribeToUserDoc(userId: string, callback: (user: Partial<User> | null) => void) {
  if (!db || !userId || !auth?.currentUser?.uid) return () => {};
  let isActive = true;
  try {
    const userRef = doc(db, 'users', userId);
    const wrappedUnsub = registerActiveFirestoreListener(
      onSnapshot(
        userRef,
        (snap) => {
          if (!isActive) return;
          const activeUid = getActiveSessionUid();
          if (activeUid && activeUid !== userId) return;
          if (!snap.metadata?.fromCache) {
            recordFirestoreReadOrigin('subscribeToUserDoc', snap.exists() ? 1 : 0, true);
          }
          if (snap.exists()) {
            callback({ id: snap.id, ...snap.data() } as User);
          } else {
            callback(null);
          }
        },
        (err) => {
          if (!isActive) return;
          warnFirestore('User doc listener error', err);
        }
      )
    );
    return () => {
      isActive = false;
      wrappedUnsub();
    };
  } catch {
    return () => {};
  }
}

// ----------------------------------------------------
// SUBMISSIONS COLLECTION
// ----------------------------------------------------

export async function createSubmissionInFirestore(
  submission: ProofSubmission,
  throwOnError = false
): Promise<void> {
  if (!db || !submission?.id) return;
  try {
    const subRef = doc(db, 'submissions', submission.id);
    const cleanPayload: Record<string, any> = {
      id: submission.id,
      userId: submission.userId,
      userName: submission.userName,
      userEmail: submission.userEmail,
      actionType: submission.actionType,
      description: submission.description,
      evidenceUrl: submission.evidenceUrl,
      submittedAt: submission.submittedAt,
      submittedAtServer: serverTimestamp(),
      status: submission.status,
      submissionCategory: submission.submissionCategory || (submission.challengeId ? 'CHALLENGE' : 'PERSONAL'),
      creditedPoints: submission.creditedPoints ?? 0,
      deductedPoints: submission.deductedPoints ?? 0,
      currentPointsEntitlement: submission.currentPointsEntitlement ?? 0,
      pointsEntitlementStatus: submission.pointsEntitlementStatus || 'NONE',
    };

    const optionalFields: Array<keyof ProofSubmission> = [
      'userProfileImageUrl',
      'proofImageUrl',
      'videoUrl',
      'mediaType',
      'cloudinaryPublicId',
      'cloudinarySecureUrl',
      'reviewedBy',
      'reviewerEmail',
      'reviewedAt',
      'reviewNote',
      'pointsAwarded',
      'bagsAvoided',
      'co2eGramsMin',
      'co2eGramsMax',
      'challengeId',
      'challengeTitle',
      'originalChallengePoints',
      'peerReviewEnabled',
      'peerReviewStatus',
      'peerReviewVotes',
      'peerReviewCompletedCount',
      'peerReviewApprovalCount',
      'peerReviewRejectionCount',
      'calculatedPeerPoints',
      'peerReviewAvailabilityWaitStartedAt',
      'peerReviewAvailabilityReleasedAt',
      'peerReviewFallbackApplied',
      'peerReviewFallbackAppliedAt',
      'editedAt',
      'editCount',
      'editHistory',
      'lastSubmittedAt',
      'integrityFlag',
      'evidenceFingerprintId',
      'isMasterChallenge',
      'masterContainerId',
      'parentMasterChallengeId',
      'masterGroupId',
      'masterGroupName',
      'operationId',
    ];
    for (const key of optionalFields) {
      if (submission[key] !== undefined) {
        cleanPayload[key] = submission[key];
      }
    }

    await setDoc(subRef, stripOversizedDataUrls(cleanPayload));
    recordFirestoreWriteOrigin('createSubmission', 1);
    await patchUserSubmissionInLocalCache(submission.userId, submission).catch(() => {});
    fsValueCache.delete(`peerReviewQueue_${submission.userId}`);
    void markCategoryStale('peerQueueItems', { uid: submission.userId }).catch(() => {});
    void markCategoryStale('adminSubmissions').catch(() => {});
  } catch (err: any) {
    warnFirestore('createSubmission error', err);
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'createSubmissionInFirestore');
    }
    if (throwOnError) {
      const code = String(err?.code || '');
      if (code.includes('permission-denied')) {
        throw new Error(
          'Submission could not be saved. Verify the challenge is still active and your Secret Group ID registration is valid.'
        );
      }
      throw err instanceof Error ? err : new Error('Failed to save proof submission.');
    }
  }
}

export async function fetchUserSubmissionsFromFirestore(
  userId: string,
  throwOnError = false,
  bypassCache = false
): Promise<ProofSubmission[]> {
  if (!db || !userId) return [];
  try {
    const sortSubs = (a: ProofSubmission, b: ProofSubmission) =>
      new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime();

    const fetchAllForUser = async () => {
      recordFirestoreRequest(`userSubmissions_${userId}`);
      try {
        const snap = await getDocs(
          query(collection(db!, 'submissions'), where('userId', '==', userId), limit(100))
        );
        recordFirestoreReadDocs(snap.size, 'userSubmissions');
        resetQuotaCircuit();
        const items = snap.docs
          .map((d) => ({ id: d.id, ...d.data() } as ProofSubmission))
          .filter((s) => s.userId === userId)
          .sort(sortSubs);
        return { items };
      } catch (err) {
        if (isTransientOrQuotaFirestoreError(err)) {
          tripQuotaCircuit();
        }
        throw err;
      }
    };

    const outcome = await runIncrementalSync<ProofSubmission>({
      category: 'userSubmissions',
      uid: userId,
      force: bypassCache,
      reconcileIntervalMs: 4 * 60 * 60 * 1000,
      sortBy: sortSubs,
      extractTimestamps: (s) => [s.reviewedAt, s.editedAt, s.submittedAt],
      fetchFull: fetchAllForUser,
      fetchDelta: async (hw, existingItems, checkpoint) => {
        recordFirestoreRequest(`userSubmissions_delta_${userId}`);
        try {
          const openItems = existingItems
            .filter(
              (s) =>
                s?.id &&
                (s.status === 'PENDING' ||
                  s.peerReviewStatus === 'AWAITING_OBLIGATION' ||
                  s.peerReviewStatus === 'PENDING_REVIEWS' ||
                  s.pointsEntitlementStatus === 'PENDING_OBLIGATION')
            )
            .slice(0, 15);

          const updatedMap = new Map<string, ProofSubmission>();
          const deletedIds: string[] = [];

          if (openItems.length > 0) {
            const openIds = openItems.map((s) => s.id);
            const resolvedMap = await sharedFirestoreReadCache.batchResolveByIds<Record<string, any>>(
              db,
              'submissions',
              openIds,
              {
                ttlMs: FS_USER_DATA_TTL_MS,
                bypassCache,
                onNetworkChunkFetched: ({ returnedDocsCount }) => {
                  recordFirestoreRequest('userSubmissions_openBatch');
                  recordFirestoreReadDocs(returnedDocsCount, 'userSubmissions_openBatch');
                },
              }
            );
            openIds.forEach((id) => {
              const row = resolvedMap.get(id) as ProofSubmission | null | undefined;
              if (!row) {
                deletedIds.push(id);
              } else {
                updatedMap.set(id, row);
              }
            });
          }

          let compositeUnsupported = Boolean(checkpoint.compositeIndexUnsupported);
          if (!compositeUnsupported) {
            try {
              const newSnap = await getDocs(
                query(
                  collection(db!, 'submissions'),
                  where('userId', '==', userId),
                  where('submittedAt', '>', hw),
                  limit(40)
                )
              );
              recordFirestoreReadDocs(newSnap.size, 'userSubmissions_delta');
              newSnap.docs.forEach((d) => {
                updatedMap.set(d.id, { id: d.id, ...d.data() } as ProofSubmission);
              });
            } catch (deltaErr) {
              if (isMissingIndexError(deltaErr)) {
                compositeUnsupported = true;
              } else {
                throw deltaErr;
              }
            }
          }

          resetQuotaCircuit();
          return {
            items: Array.from(updatedMap.values()),
            deletedIds,
            compositeIndexUnsupported: compositeUnsupported,
          };
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
    });
    return outcome.data;
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'fetchUserSubmissionsFromFirestore');
    }
    warnFirestore('fetchUserSubmissions error', err);
    if (throwOnError) throw err;
    return [];
  }
}

// ----------------------------------------------------
// CHALLENGES COLLECTION
// ----------------------------------------------------

const SWEPT_CHALLENGE_KEYS_STORAGE = 'agm_swept_challenge_keys_v1';
const sweptChallengeCycleKeys = new Set<string>(
  readSafeJson<string[]>(SWEPT_CHALLENGE_KEYS_STORAGE) || []
);
const nonAdminDeferredSweepKeys = new Set<string>();

function markChallengeCycleSwept(key: string): void {
  if (sweptChallengeCycleKeys.has(key)) return;
  sweptChallengeCycleKeys.add(key);
  const recent = Array.from(sweptChallengeCycleKeys).slice(-200);
  writeSafeJson(SWEPT_CHALLENGE_KEYS_STORAGE, recent);
}

function applyLocalChallengeStatusTick(list: Challenge[], now = Date.now()): {
  swept: Challenge[];
  needsServerSweep: Challenge[];
} {
  const swept: Challenge[] = [];
  const needsServerSweep: Challenge[] = [];
  for (const ch of list) {
    if (ch.status === 'INACTIVE') {
      swept.push(ch);
      continue;
    }
    const isMasterScope = isAnyMasterScopeChallenge(ch);
    const startMs = getChallengeStartMs(ch);
    const effectiveEndDate = isMasterScope
      ? ch.endDate
      : Number.isFinite(startMs) && startMs > 0
      ? new Date(startMs + SEVEN_DAYS_MS).toISOString()
      : ch.endDate;
    let nextStatus = ch.status;
    const cycleKey = `${ch.id}_${ch.renewalCount || 0}`;
    if (isChallengeExpired(ch, now)) {
      nextStatus = 'COMPLETED';
      if (
        ch.status !== 'COMPLETED' &&
        !sweptChallengeCycleKeys.has(`exp_${cycleKey}`) &&
        !nonAdminDeferredSweepKeys.has(`exp_${cycleKey}`)
      ) {
        needsServerSweep.push(ch);
      }
    } else if (Number.isFinite(startMs) && startMs <= now && ch.status === 'UPCOMING') {
      nextStatus = 'ACTIVE';
      if (
        !sweptChallengeCycleKeys.has(`act_${cycleKey}`) &&
        !nonAdminDeferredSweepKeys.has(`act_${cycleKey}`)
      ) {
        needsServerSweep.push(ch);
      }
    }
    swept.push(
      nextStatus !== ch.status || effectiveEndDate !== ch.endDate
        ? { ...ch, endDate: effectiveEndDate, status: nextStatus }
        : ch
    );
  }
  return { swept, needsServerSweep };
}

export async function fetchChallengesFromFirestore(
  throwOnError = false,
  bypassCache = false
): Promise<Challenge[]> {
  if (!db) return [];
  try {
    const sortCh = (a: Challenge, b: Challenge) =>
      new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();

    const outcome = await runIncrementalSync<Challenge>({
      category: 'challenges',
      force: bypassCache,
      reconcileIntervalMs: 6 * 60 * 60 * 1000,
      reconcileFullOnVersionChange: true,
      emptyIsValid: false,
      sortBy: sortCh,
      extractTimestamps: (c) => [c.updatedAt, c.renewedAt, c.expiredAt, c.createdAt],
      checkVersionUnchanged: async (checkpoint) => {
        if (!checkpoint.versionTag) return 'unavailable';
        const versions = await fetchCatalogVersionsFromFirestore(bypassCache);
        if (!versions?.challengesUpdatedAt) return 'unavailable';
        return checkpoint.versionTag === versions.challengesUpdatedAt ? 'unchanged' : 'changed';
      },
      fetchFull: async () => {
        recordFirestoreRequest('challenges');
        try {
          const snap = await getDocs(query(collection(db!, 'challenges'), limit(200)));
          if (snap.empty && snap.metadata?.fromCache) {
            throw new Error('Offline Firestore cache returned empty challenges while server sync pending.');
          }
          recordFirestoreReadDocs(snap.size, 'challenges');
          resetQuotaCircuit();
          const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() } as Challenge));
          const swept = await sweepChallengeExpirationsInFirestore(docs);
          const sorted = swept.sort(sortCh);
          const versions = await fetchCatalogVersionsFromFirestore();
          return {
            items: sorted,
            ...(sorted.length > 0
              ? { versionTag: versions?.challengesUpdatedAt || computeStaticVersionTag(sorted) }
              : {}),
          };
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
      fetchDelta: async (hw) => {
        recordFirestoreRequest('challenges_delta');
        try {
          const colRef = collection(db!, 'challenges');
          let firstErr: unknown = null;
          let anyOk = false;
          const [createdSnap, updatedSnap, expiredSnap] = await Promise.all([
            getDocs(query(colRef, where('createdAt', '>', hw), limit(50)))
              .then((s) => {
                anyOk = true;
                return s;
              })
              .catch((e) => {
                if (!firstErr) firstErr = e;
                return { docs: [], size: 0 };
              }),
            getDocs(query(colRef, where('updatedAt', '>', hw), limit(50)))
              .then((s) => {
                anyOk = true;
                return s;
              })
              .catch((e) => {
                if (!firstErr) firstErr = e;
                return { docs: [], size: 0 };
              }),
            getDocs(query(colRef, where('expiredAt', '>', hw), limit(50)))
              .then((s) => {
                anyOk = true;
                return s;
              })
              .catch((e) => {
                if (!firstErr) firstErr = e;
                return { docs: [], size: 0 };
              }),
          ]);
          if (!anyOk && firstErr) {
            throw firstErr;
          }
          recordFirestoreReadDocs(
            (createdSnap.docs?.length || 0) +
              (updatedSnap.docs?.length || 0) +
              (expiredSnap.docs?.length || 0),
            'challenges_delta'
          );
          resetQuotaCircuit();
          const deltaMap = new Map<string, Challenge>();
          [...(createdSnap.docs || []), ...(updatedSnap.docs || []), ...(expiredSnap.docs || [])].forEach(
            (d: any) => {
              deltaMap.set(d.id, { id: d.id, ...d.data() } as Challenge);
            }
          );
          const deltaList = Array.from(deltaMap.values());
          const sweptDeltas =
            deltaList.length > 0 ? await sweepChallengeExpirationsInFirestore(deltaList) : [];
          return { items: sweptDeltas };
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
    });

    const { swept, needsServerSweep } = applyLocalChallengeStatusTick(outcome.data);
    if (needsServerSweep.length > 0 && auth?.currentUser && isDeviceOnline()) {
      const cachedAdmin = await getCachedCategory<{ isAdmin?: boolean }>('adminCheck', {
        uid: auth.currentUser.uid,
        allowExpired: true,
      }).catch(() => null);
      if (cachedAdmin?.data?.isAdmin !== false) {
        void sweepChallengeExpirationsInFirestore(needsServerSweep).catch(() => {});
      }
    }
    return swept;
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'fetchChallengesFromFirestore');
    }
    warnFirestore('fetchChallenges error', err);
    if (throwOnError) throw err;
    return readPublicSnapshot()?.challenges || [];
  }
}

export async function sweepChallengeExpirationsInFirestore(challengesList?: Challenge[]): Promise<Challenge[]> {
  const list = challengesList || [];
  if (!db || list.length === 0) return list;

  const now = Date.now();
  let canPersistSweeps = false;
  if (auth?.currentUser?.uid) {
    const cachedAdmin = await getCachedCategory<{ isAdmin?: boolean }>('adminCheck', {
      uid: auth.currentUser.uid,
      allowExpired: true,
    }).catch(() => null);
    if (cachedAdmin?.data) {
      canPersistSweeps = Boolean(cachedAdmin.data.isAdmin);
    } else {
      canPersistSweeps = await checkIfUserIsAdminInFirestore(
        auth.currentUser.uid,
        auth.currentUser.email || undefined
      ).catch(() => false);
    }
  }
  if (!canPersistSweeps) {
    for (const ch of list) {
      const cycleKey = `${ch.id}_${ch.renewalCount || 0}`;
      nonAdminDeferredSweepKeys.add(`exp_${cycleKey}`);
      nonAdminDeferredSweepKeys.add(`act_${cycleKey}`);
    }
    return applyLocalChallengeStatusTick(list, now).swept;
  }
  const updatedList: Challenge[] = [];
  let didMutateChallenge = false;

  for (const ch of list) {
    const isMasterScope = isAnyMasterScopeChallenge(ch);
    const isMasterContainer = isMasterChallenge(ch);
    const isHostedChild = isMasterHostedChildChallenge(ch);
    const startMs = getChallengeStartMs(ch);
    const effectiveEndDate = isMasterScope
      ? ch.endDate
      : Number.isFinite(startMs) && startMs > 0
      ? new Date(startMs + SEVEN_DAYS_MS).toISOString()
      : ch.endDate;
    let nextStatus = ch.status;
    const cycleKey = `${ch.id}_${ch.renewalCount || 0}`;

    if (ch.status !== 'INACTIVE') {
      if (isChallengeExpired(ch, now)) {
        nextStatus = 'COMPLETED';
        if (ch.status !== 'COMPLETED' && canPersistSweeps && !sweptChallengeCycleKeys.has(`exp_${cycleKey}`)) {
          markChallengeCycleSwept(`exp_${cycleKey}`);
          await setDoc(
            doc(db, 'challenges', ch.id),
            {
              status: 'COMPLETED',
              ...(isMasterScope ? {} : { endDate: effectiveEndDate }),
              expiredAt: new Date(now).toISOString(),
              updatedAt: new Date(now).toISOString(),
            },
            { merge: true }
          )
            .then(() => {
              didMutateChallenge = true;
              recordFirestoreWriteOrigin('sweepChallengeExpiration', 1);
            })
            .catch(() => {});

          await createNotificationInFirestore({
            id: `notif_ALL_chal_expired_${ch.id}_${ch.renewalCount || 0}`,
            userId: 'ALL',
            title: `Challenge Ended: ${ch.title}`,
            message: isHostedChild
              ? `The Master Event "${ch.title}" has ended and moved to challenge history.`
              : isMasterContainer
              ? `The Master Challenge "${ch.title}" has ended and moved to challenge history.`
              : `The 7-day challenge "${ch.title}" has ended and moved to challenge history.`,
            type: 'CHALLENGE_EXPIRED',
            read: false,
            createdAt: new Date(now).toISOString(),
            linkTab: 'challenges',
            actionLabel: 'View Challenges',
            eventKey: `chal_expired_${ch.id}_${ch.renewalCount || 0}`,
            metadata: { challengeId: ch.id },
          });
        }
      } else if (Number.isFinite(startMs) && startMs <= now && ch.status === 'UPCOMING') {
        nextStatus = 'ACTIVE';
        if (canPersistSweeps && !sweptChallengeCycleKeys.has(`act_${cycleKey}`)) {
          markChallengeCycleSwept(`act_${cycleKey}`);
          await setDoc(
            doc(db, 'challenges', ch.id),
            {
              status: 'ACTIVE',
              ...(isMasterScope ? {} : { endDate: effectiveEndDate }),
              updatedAt: new Date(now).toISOString(),
            },
            { merge: true }
          )
            .then(() => {
              didMutateChallenge = true;
              recordFirestoreWriteOrigin('sweepChallengeExpiration', 1);
            })
            .catch(() => {});
        }
      }

      if (
        nextStatus === 'ACTIVE' &&
        isChallengeExpiringSoon(ch, now) &&
        canPersistSweeps &&
        !sweptChallengeCycleKeys.has(`soon_${cycleKey}`)
      ) {
        markChallengeCycleSwept(`soon_${cycleKey}`);
        const remaining = getChallengeRemainingLabel(ch, now);
        await createNotificationInFirestore({
          id: `notif_ALL_chal_expiring_${ch.id}_${ch.renewalCount || 0}`,
          userId: 'ALL',
          title: `Challenge Ending Soon: ${ch.title} ⏳`,
          message: isMasterScope
            ? `"${ch.title}" expires in ${remaining}. Submit your verified proof before it closes!`
            : `"${ch.title}" expires in ${remaining}. Submit your verified proof before the 7-day window closes!`,
          type: 'CHALLENGE_EXPIRING_SOON',
          read: false,
          createdAt: new Date(now).toISOString(),
          linkTab: 'challenges',
          actionLabel: 'Join Challenge',
          eventKey: `chal_expiring_${ch.id}_${ch.renewalCount || 0}`,
          metadata: { challengeId: ch.id },
        });
      }
    }

    updatedList.push({
      ...ch,
      endDate: effectiveEndDate,
      status: nextStatus,
    });
  }

  if (didMutateChallenge) {
    void bumpCatalogVersionInFirestore({ challengesUpdatedAt: new Date(now).toISOString() });
  }

  return updatedList;
}

export async function saveChallengeToFirestore(challenge: Challenge): Promise<void> {
  if (!db || !challenge?.id) return;
  try {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const isMasterContainer = isMasterChallenge(challenge);
    const isMasterScope = isAnyMasterScopeChallenge(challenge);
    const stdSchedule = isMasterScope
      ? null
      : resolveStandardChallengeSchedule(challenge.startDate || nowIso, nowMs);
    const startIso = isMasterScope
      ? challenge.startDate || nowIso
      : stdSchedule!.startDate;
    const resolvedEnd = isMasterScope
      ? challenge.endDate || new Date((challenge.startAtMs ?? Date.parse(startIso)) + 86400000).toISOString()
      : stdSchedule!.endDate;
    const resolvedStartMs = isMasterScope
      ? (challenge.startAtMs ?? Date.parse(startIso))
      : stdSchedule!.startAtMs;
    const resolvedEndMs = isMasterScope
      ? (challenge.endAtMs ?? Date.parse(resolvedEnd))
      : stdSchedule!.endAtMs;
    const cRef = doc(db, 'challenges', challenge.id);
    const sanitized = stripUndefinedFields({
      ...challenge,
      startDate: startIso,
      endDate: resolvedEnd,
      startAtMs: Number.isFinite(resolvedStartMs) ? resolvedStartMs : nowMs,
      endAtMs: Number.isFinite(resolvedEndMs) ? resolvedEndMs : nowMs + SEVEN_DAYS_MS,
      updatedAt: nowIso,
      ...(isMasterContainer
        ? {
            isMasterChallenge: true,
            challengeType: 'MASTER',
          }
        : isMasterScope
        ? {
            isMasterChallenge: false,
            challengeType: 'MASTER_CHILD',
          }
        : {}),
      peerReviewEnabled: challenge.peerReviewEnabled === true,
    });
    await setDoc(cRef, sanitized, { merge: true });
    recordFirestoreWriteOrigin('saveChallenge', 1);
    await patchChallengeInLocalCache({ ...challenge, ...sanitized } as Challenge).catch(() => {});
    void bumpCatalogVersionInFirestore({ challengesUpdatedAt: nowIso });
  } catch (err) {
    console.warn('[Firestore] saveChallenge error:', err);
    throw err;
  }
}

export async function updateChallengeDetailsInFirestore(
  challengeId: string,
  updates: {
    title: string;
    description: string;
    pointsReward: number;
    eligibleCategories?: User['membershipCategory'][];
    eligibilityRequirements?: string;
    requiredActions?: string[];
    rules?: string[];
    startDate?: string;
    status?: Challenge['status'];
  },
  adminUser?: User | null,
  options?: { isTopAdmin?: boolean }
): Promise<Challenge> {
  if (!db || !challengeId) {
    throw new Error('Database or challenge identifier unavailable.');
  }
  const cRef = doc(db, 'challenges', challengeId);
  const snap = await getDoc(cRef);
  recordFirestoreReadOrigin('updateChallengeDetails_check', snap.exists() ? 1 : 0, true);
  if (!snap.exists()) {
    throw new Error('Challenge not found.');
  }
  const existing = { id: snap.id, ...snap.data() } as Challenge;
  const isMasterScope = isAnyMasterScopeChallenge(existing);
  const callerIsTopAdmin =
    options?.isTopAdmin === true || adminUser?.role === 'TOP_ADMIN';

  if (isMasterScope && !callerIsTopAdmin) {
    throw new Error('Only Top Admins can modify Master Challenges.');
  }

  const cleanTitle = String(updates.title || '').trim().slice(0, 200);
  const cleanDescription = String(updates.description || '').slice(0, 10000);
  const parsedPoints = Number(updates.pointsReward);
  if (!cleanTitle || !cleanDescription.trim()) {
    throw new Error('Challenge title and description are required.');
  }
  if (!Number.isFinite(parsedPoints) || parsedPoints < 1 || parsedPoints > 5000) {
    throw new Error('Points per qualifying action must be between 1 and 5000.');
  }

  const safeCategories = Array.isArray(updates.eligibleCategories)
    ? updates.eligibleCategories.filter((c): c is NonNullable<User['membershipCategory']> =>
        VALID_MEMBERSHIP_CATEGORY_SET.has(String(c))
      )
    : existing.eligibleCategories || [];

  if (safeCategories.length === 0) {
    throw new Error('Please select at least one eligible participant category.');
  }

  const nowMs = Date.now();
  const resolvedStd = !isMasterScope
    ? resolveStandardChallengeSchedule(updates.startDate || existing.startDate, nowMs)
    : null;
  const cleanStartIso = isMasterScope
    ? updates.startDate
      ? new Date(updates.startDate).toISOString()
      : existing.startDate || new Date(nowMs).toISOString()
    : resolvedStd!.startDate;
  const cleanEndIso = isMasterScope
    ? existing.endDate
    : resolvedStd!.endDate;
  const cleanStartAtMs = isMasterScope
    ? (updates.startDate ? Date.parse(cleanStartIso) : (existing.startAtMs ?? Date.parse(cleanStartIso)))
    : resolvedStd!.startAtMs;
  const cleanEndAtMs = isMasterScope
    ? (existing.endAtMs ?? Date.parse(cleanEndIso))
    : resolvedStd!.endAtMs;

  const nextStatus =
    updates.status === 'INACTIVE'
      ? 'INACTIVE'
      : Date.parse(cleanStartIso) > nowMs
      ? 'UPCOMING'
      : updates.status || existing.status || 'ACTIVE';

  const nowIso = new Date(nowMs).toISOString();
  // Strictly omit protected Master/peerReview keys when regular Admin edits a standard challenge
  const updatePayload: Record<string, any> = stripUndefinedFields({
    title: cleanTitle,
    description: cleanDescription,
    pointsReward: Math.round(parsedPoints),
    eligibleCategories: safeCategories,
    eligibilityRequirements:
      updates.eligibilityRequirements?.trim() ||
      `Eligible: ${safeCategories.join(', ')}`,
    ...(Array.isArray(updates.requiredActions)
      ? { requiredActions: updates.requiredActions.map((s) => s.trim()).filter(Boolean) }
      : {}),
    ...(Array.isArray(updates.rules)
      ? { rules: updates.rules.map((s) => s.trim()).filter(Boolean) }
      : {}),
    startDate: cleanStartIso,
    endDate: cleanEndIso,
    ...(Number.isFinite(cleanStartAtMs) ? { startAtMs: cleanStartAtMs } : {}),
    ...(Number.isFinite(cleanEndAtMs) ? { endAtMs: cleanEndAtMs } : {}),
    status: nextStatus,
    updatedAt: nowIso,
  });

  await updateDoc(cRef, updatePayload);
  recordFirestoreWriteOrigin('updateChallengeDetails', 1);
  const updatedChallenge = { ...existing, ...updatePayload } as Challenge;
  await patchChallengeInLocalCache(updatedChallenge).catch(() => {});
  void bumpCatalogVersionInFirestore({ challengesUpdatedAt: nowIso });

  // Best-effort immutable audit log entry for challenge edits (existing approved points remain preserved)
  const auditId = `aud_chal_edit_${challengeId}_${Date.now()}`;
  await setDoc(doc(db, 'auditLogs', auditId), {
    id: auditId,
    adminId: adminUser?.id || auth?.currentUser?.uid || 'admin',
    adminEmail: adminUser?.email || auth?.currentUser?.email || 'admin',
    action: 'CHALLENGE_UPDATED',
    targetId: challengeId,
    targetType: 'CHALLENGE',
    details: `Updated challenge "${cleanTitle}" (pointsReward: ${existing.pointsReward} -> ${Math.round(parsedPoints)}; future submissions only, prior approved submissions preserved).`,
    timestamp: new Date().toISOString(),
  })
    .then(() => {
      recordFirestoreWriteOrigin('auditLog_challengeEdit', 1);
    })
    .catch(() => {});

  return updatedChallenge;
}

export async function syncChallengePeerReviewModeInFirestore(
  challengeId: string,
  peerReviewEnabled: boolean
): Promise<void> {
  if (!db || !challengeId) return;
  try {
    const snap = await getDocs(
      query(collection(db, 'submissions'), where('challengeId', '==', challengeId), limit(200))
    );
    recordFirestoreReadOrigin('syncChallengePeerReviewMode', snap.size, true);
    let updatedCount = 0;
    await Promise.all(
      snap.docs.map(async (d) => {
        const sub = d.data() as ProofSubmission;
        if (sub.status !== 'PENDING' || sub.peerReviewStatus === 'OVERRIDDEN') {
          return;
        }
        const completed = Number(sub.peerReviewCompletedCount ?? (sub.peerReviewVotes?.length || 0));
        const nextPeerStatus = peerReviewEnabled
          ? completed >= 5
            ? 'FINALIZED'
            : completed >= 4
            ? 'AWAITING_OBLIGATION'
            : 'PENDING_REVIEWS'
          : 'NOT_APPLICABLE';

        const updates: Record<string, any> = {
          peerReviewEnabled,
          peerReviewStatus: nextPeerStatus,
        };
        if (!peerReviewEnabled && sub.pointsEntitlementStatus === 'PENDING_OBLIGATION') {
          updates.pointsEntitlementStatus = 'NONE';
        }
        const ok = await updateDoc(d.ref, updates)
          .then(() => true)
          .catch(() => false);
        if (ok) updatedCount += 1;
      })
    );
    if (updatedCount > 0) {
      recordFirestoreWriteOrigin('syncChallengePeerReviewMode', updatedCount);
    }
    await Promise.all([
      markCategoryStale('challenges'),
      markCategoryStale('peerQueueItems'),
      markCategoryStale('adminSubmissions'),
    ]).catch(() => {});
    void bumpCatalogVersionInFirestore({ challengesUpdatedAt: new Date().toISOString() });
  } catch (err) {
    console.warn('[Firestore] syncChallengePeerReviewMode error:', err);
  }
}

export async function renewChallengeInFirestore(
  challengeId: string,
  adminUser?: User | null
): Promise<Challenge | null> {
  if (!db || !challengeId) return null;
  try {
    const cRef = doc(db, 'challenges', challengeId);
    const snap = await getDoc(cRef);
    recordFirestoreReadOrigin('renewChallenge_check', snap.exists() ? 1 : 0, true);
    if (!snap.exists()) return null;

    const current = { id: snap.id, ...snap.data() } as Challenge;
    if (isAnyMasterScopeChallenge(current)) {
      throw new Error('Master Challenges use configured start and expiration dates rather than 7-day renewals.');
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nextEndMs = nowMs + SEVEN_DAYS_MS;
    const nextEnd = new Date(nextEndMs).toISOString();
    const nextRenewalCount = (current.renewalCount || 0) + 1;

    const updated: Challenge = {
      ...current,
      startDate: nowIso,
      endDate: nextEnd,
      startAtMs: nowMs,
      endAtMs: nextEndMs,
      status: 'ACTIVE',
      renewedAt: nowIso,
      renewedBy: adminUser?.email || adminUser?.id || 'admin',
      renewalCount: nextRenewalCount,
      updatedAt: nowIso,
    };

    await setDoc(cRef, updated, { merge: true });
    recordFirestoreWriteOrigin('renewChallenge', 1);

    await createNotificationInFirestore({
      id: `notif_ALL_chal_renewed_${challengeId}_${nextRenewalCount}`,
      userId: 'ALL',
      title: `Challenge Renewed: ${current.title} 🔄`,
      message: `"${current.title}" has been renewed for a new 7-day cycle (${current.pointsReward} pts). Submit proof to participate!`,
      type: 'CHALLENGE_RENEWED',
      read: false,
      createdAt: nowIso,
      linkTab: 'challenges',
      actionLabel: 'View Challenge',
      eventKey: `chal_renewed_${challengeId}_${nextRenewalCount}`,
      metadata: { challengeId, renewalCount: nextRenewalCount },
    });

    await patchChallengeInLocalCache(updated).catch(() => {});
    void bumpCatalogVersionInFirestore({ challengesUpdatedAt: nowIso });
    return updated;
  } catch (err) {
    console.warn('[Firestore] renewChallenge error:', err);
    return null;
  }
}

// ----------------------------------------------------
// PRIZES COLLECTION
// ----------------------------------------------------

export async function fetchPrizesFromFirestore(
  throwOnError = false,
  bypassCache = false
): Promise<Prize[]> {
  if (!db) return [];
  try {
    const sortPrizes = (a: Prize, b: Prize) =>
      new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();

    const outcome = await runIncrementalSync<Prize>({
      category: 'prizes',
      force: bypassCache,
      reconcileIntervalMs: 12 * 60 * 60 * 1000,
      reconcileFullOnVersionChange: true,
      emptyIsValid: false,
      sortBy: sortPrizes,
      extractTimestamps: (p) => [p.updatedAt, p.createdAt],
      checkVersionUnchanged: async (checkpoint) => {
        if (!checkpoint.versionTag) return 'unavailable';
        const versions = await fetchCatalogVersionsFromFirestore(bypassCache);
        if (!versions?.prizesUpdatedAt) return 'unavailable';
        return checkpoint.versionTag === versions.prizesUpdatedAt ? 'unchanged' : 'changed';
      },
      fetchFull: async () => {
        recordFirestoreRequest('prizes');
        try {
          const snap = await getDocs(query(collection(db!, 'prizes'), limit(200)));
          if (snap.empty && snap.metadata?.fromCache) {
            throw new Error('Offline Firestore cache returned empty prizes while server sync pending.');
          }
          recordFirestoreReadDocs(snap.size, 'prizes');
          resetQuotaCircuit();
          const items = snap.docs
            .map((d) => ({ id: d.id, ...d.data() } as Prize))
            .sort(sortPrizes);
          const versions = await fetchCatalogVersionsFromFirestore();
          return {
            items,
            ...(items.length > 0
              ? { versionTag: versions?.prizesUpdatedAt || computeStaticVersionTag(items) }
              : {}),
          };
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
      fetchDelta: async (hw) => {
        recordFirestoreRequest('prizes_delta');
        try {
          const colRef = collection(db!, 'prizes');
          let firstErr: unknown = null;
          let anyOk = false;
          const [createdSnap, updatedSnap] = await Promise.all([
            getDocs(query(colRef, where('createdAt', '>', hw), limit(50)))
              .then((s) => {
                anyOk = true;
                return s;
              })
              .catch((e) => {
                if (!firstErr) firstErr = e;
                return { docs: [] };
              }),
            getDocs(query(colRef, where('updatedAt', '>', hw), limit(50)))
              .then((s) => {
                anyOk = true;
                return s;
              })
              .catch((e) => {
                if (!firstErr) firstErr = e;
                return { docs: [] };
              }),
          ]);
          if (!anyOk && firstErr) {
            throw firstErr;
          }
          recordFirestoreReadDocs(
            (createdSnap.docs?.length || 0) + (updatedSnap.docs?.length || 0),
            'prizes_delta'
          );
          resetQuotaCircuit();
          const map = new Map<string, Prize>();
          [...(createdSnap.docs || []), ...(updatedSnap.docs || [])].forEach((d: any) => {
            map.set(d.id, { id: d.id, ...d.data() } as Prize);
          });
          return { items: Array.from(map.values()) };
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
    });
    return outcome.data;
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'fetchPrizesFromFirestore');
    }
    warnFirestore('fetchPrizes error', err);
    if (throwOnError) throw err;
    return readPublicSnapshot()?.prizes || [];
  }
}

export async function savePrizeToFirestore(prize: Prize): Promise<void> {
  if (!db || !prize?.id) return;
  try {
    const nowIso = new Date().toISOString();
    const saved = { ...prize, updatedAt: nowIso };
    const pRef = doc(db, 'prizes', prize.id);
    await setDoc(pRef, saved, { merge: true });
    recordFirestoreWriteOrigin('savePrize', 1);
    await patchPrizeInLocalCache(saved).catch(() => {});
    void bumpCatalogVersionInFirestore({ prizesUpdatedAt: nowIso });
  } catch (err) {
    console.warn('[Firestore] savePrize error:', err);
  }
}

// ----------------------------------------------------
// COMMUNITY POSTS COLLECTION
// ----------------------------------------------------

async function enrichCommunityPostAuthors(
  rawPosts: CommunityPost[]
): Promise<CommunityPost[]> {
  const userById = new Map<string, User>();
  if (auth?.currentUser) {
    const missingAuthorIds = Array.from(
      new Set(
        rawPosts
          .filter(
            (p) =>
              Boolean(p.userId) &&
              ((!p.userProfileImageUrl && !p.userAvatarUrl) ||
                isGenericDisplayName(p.userName) ||
                !p.userMembershipCategory)
          )
          .map((p) => p.userId)
      )
    ).slice(0, 10);

    if (missingAuthorIds.length > 0) {
      const resolvedAuthorsMap = await batchGetPublicUsersFromFirestore(missingAuthorIds);
      resolvedAuthorsMap.forEach((u) => {
        if (u.id) userById.set(u.id, u);
        if (u.firebaseUid) userById.set(u.firebaseUid, u);
      });
    }
  }

  return rawPosts.map((post) => {
    const author = post.userId ? userById.get(post.userId) : undefined;
    const resolvedAvatar =
      author?.profileImageUrl ||
      author?.avatarUrl ||
      (author as any)?.photoURL ||
      post.userProfileImageUrl ||
      post.userAvatarUrl;
    const resolvedName =
      author?.fullName && !isGenericDisplayName(author.fullName, author.email)
        ? author.fullName
        : !isGenericDisplayName(post.userName)
        ? post.userName
        : post.userName || author?.fullName || 'Movement Member';
    const resolvedCategory = author?.membershipCategory || post.userMembershipCategory;

    return {
      ...post,
      userName: resolvedName,
      ...(resolvedAvatar
        ? { userProfileImageUrl: resolvedAvatar, userAvatarUrl: resolvedAvatar }
        : {}),
      ...(resolvedCategory ? { userMembershipCategory: resolvedCategory } : {}),
    } as CommunityPost;
  });
}

export async function fetchCommunityPostsPageFromFirestore(options?: {
  pageSize?: number;
  cursor?: any | null;
  bypassCache?: boolean;
  checkForUpdates?: boolean;
  throwOnError?: boolean;
}): Promise<{ posts: CommunityPost[]; lastCursor: any | null; hasMore: boolean }> {
  const pageSize = Math.max(1, options?.pageSize ?? CONNECT_FEED_PAGE_SIZE);
  const cursor = options?.cursor ?? null;
  const bypassCache = Boolean(options?.bypassCache);
  const checkForUpdates = Boolean(options?.checkForUpdates);
  const throwOnError = Boolean(options?.throwOnError);

  if (!db) {
    return { posts: [], lastCursor: null, hasMore: false };
  }

  const cacheKey = `communityPosts_page1_${pageSize}`;

  const runPage1 = async () => {
    const pinnedPromise = getDocs(
      query(collection(db!, 'communityPosts'), where('isPinned', '==', true), limit(15))
    ).catch(() => ({ docs: [] as any[] }));

    let orderedQueryUsed = true;
    let mainDocs: any[] = [];
    try {
      const mainSnap = await getDocs(
        query(collection(db!, 'communityPosts'), orderBy('createdAt', 'desc'), limit(pageSize + 1))
      );
      mainDocs = mainSnap.docs || [];
    } catch (err) {
      if (!isTransientOrQuotaFirestoreError(err) && isMissingIndexError(err)) {
        orderedQueryUsed = false;
        const fallbackSnap = await getDocs(query(collection(db!, 'communityPosts'), limit(pageSize + 1)));
        mainDocs = fallbackSnap.docs || [];
      } else {
        throw err;
      }
    }

    const pinnedSnap = await pinnedPromise;
    recordFirestoreReadDocs((pinnedSnap.docs?.length || 0) + mainDocs.length, 'communityPosts_page1');
    const hasMore = orderedQueryUsed && mainDocs.length > pageSize;
    const pageMainDocs = hasMore ? mainDocs.slice(0, pageSize) : mainDocs;
    const lastCursor = hasMore && pageMainDocs.length > 0 ? pageMainDocs[pageMainDocs.length - 1] : null;

    const rawMap = new Map<string, CommunityPost>();
    [...(pinnedSnap.docs || []), ...pageMainDocs].forEach((d) => {
      rawMap.set(d.id, { id: d.id, ...d.data() } as CommunityPost);
    });
    const enriched = await enrichCommunityPostAuthors(Array.from(rawMap.values()));
    return {
      posts: mergeCommunityPostsPage([], enriched),
      lastCursor,
      hasMore,
    };
  };

  try {
    if (!cursor) {
      const outcome = await syncConnectPostsPage1({
        pageSize,
        bypassCache,
        checkForUpdates,
        isMissingIndexError,
        clearMemoryCache: () => {
          fsValueCache.delete(cacheKey);
        },
        getMemoryCursor: () => fsValueCache.get('connectPostsPage1_cursor')?.value || null,
        setMemoryCursor: (nextCursor) => {
          if (nextCursor) {
            fsValueCache.set('connectPostsPage1_cursor', {
              value: nextCursor,
              expiresAt: Date.now() + FS_CACHE_TTL_MS,
            });
          } else {
            fsValueCache.delete('connectPostsPage1_cursor');
          }
        },
        fetchDeltaSince: async (highWaterTimestamp) => {
          recordFirestoreRequest('communityPosts_delta');
          const deltaSnap = await getDocs(
            query(
              collection(db!, 'communityPosts'),
              where('createdAt', '>', highWaterTimestamp),
              orderBy('createdAt', 'desc'),
              limit(pageSize)
            )
          );
          recordFirestoreReadDocs(deltaSnap.size, 'communityPosts_delta');
          resetQuotaCircuit();

          const rawDeltas = deltaSnap.docs.map((d) => ({ id: d.id, ...d.data() } as CommunityPost));
          const enrichedDeltas =
            rawDeltas.length > 0 ? await enrichCommunityPostAuthors(rawDeltas) : [];
          return { posts: enrichedDeltas };
        },
        fetchFullPage1: () => cachedFirestoreRead(cacheKey, runPage1),
      });

      return {
        posts: outcome.posts,
        lastCursor: outcome.lastCursor,
        hasMore: outcome.hasMore,
      };
    }

    recordFirestoreRequest('communityPosts_nextPage');
    const nextSnap = await getDocs(
      query(
        collection(db, 'communityPosts'),
        orderBy('createdAt', 'desc'),
        startAfter(cursor),
        limit(pageSize + 1)
      )
    );
    recordFirestoreReadDocs(nextSnap.size, 'communityPosts_nextPage');
    resetQuotaCircuit();
    const docs = nextSnap.docs || [];
    const hasMore = docs.length > pageSize;
    const pageDocs = hasMore ? docs.slice(0, pageSize) : docs;
    const lastCursor = hasMore && pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;
    const rawPosts = pageDocs.map((d) => ({ id: d.id, ...d.data() } as CommunityPost));
    const enriched = await enrichCommunityPostAuthors(rawPosts);
    return {
      posts: mergeCommunityPostsPage([], enriched),
      lastCursor,
      hasMore,
    };
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      tripQuotaCircuit();
      reportFirestoreError(err, 'fetchCommunityPostsFromFirestore');
    }
    warnFirestore('fetchCommunityPosts error', err);
    if (throwOnError) throw err;
    return { posts: [], lastCursor: null, hasMore: false };
  }
}

export async function fetchCommunityPostsFromFirestore(
  throwOnError = false,
  pageSize = CONNECT_FEED_PAGE_SIZE
): Promise<CommunityPost[]> {
  const res = await fetchCommunityPostsPageFromFirestore({
    pageSize,
    throwOnError,
  });
  return res.posts;
}

export async function addCommunityPostToFirestore(
  post: CommunityPost,
  throwOnError = false
): Promise<void> {
  if (!db || !post?.id) return;
  try {
    const postRef = doc(db, 'communityPosts', post.id);
    const cleaned = stripOversizedDataUrls(stripUndefinedFields(post as Record<string, any>));
    await setDoc(postRef, cleaned);
    recordFirestoreWriteOrigin('addCommunityPost', 1);
    await prependCommunityPostInLocalCache(post).catch(() => {});
    fsValueCache.delete('communityPosts_page1_' + CONNECT_FEED_PAGE_SIZE);
  } catch (err) {
    warnFirestore('addCommunityPost error', err);
    if (throwOnError) throw err;
  }
}

export async function toggleReactionInFirestore(
  postId: string,
  emoji: string,
  userId: string
): Promise<Record<string, string[]> | null> {
  if (!db || !postId || !emoji || !userId) return null;
  try {
    const postRef = doc(db, 'communityPosts', postId);
    const snap = await getDoc(postRef);
    recordFirestoreReadOrigin('toggleReaction_read', snap.exists() ? 1 : 0, true);
    if (!snap.exists()) return null;

    const data = snap.data();
    const reactions: Record<string, string[]> = { ...(data.reactions || {}) };
    const currentList: string[] = [...(reactions[emoji] || [])];
    const userIndex = currentList.indexOf(userId);

    if (userIndex > -1) {
      currentList.splice(userIndex, 1);
    } else {
      currentList.push(userId);
    }
    reactions[emoji] = currentList;

    const totalLikes = Object.values(reactions).reduce((sum, list) => sum + list.length, 0);

    await updateDoc(postRef, {
      reactions,
      likesCount: totalLikes,
    });
    recordFirestoreWriteOrigin('toggleReaction', 1);
    await patchCommunityPostReactionsInLocalCache(postId, reactions).catch(() => {});
    fsValueCache.delete('communityPosts_page1_' + CONNECT_FEED_PAGE_SIZE);

    return reactions;
  } catch (err) {
    console.warn('[Firestore] toggleReactionInFirestore error:', err);
    return null;
  }
}

export async function togglePinInFirestore(
  postId: string,
  isPinned: boolean,
  adminUser?: User | null
): Promise<boolean> {
  if (!db || !postId) return false;
  try {
    const postRef = doc(db, 'communityPosts', postId);
    const updatePayload: Record<string, any> = {
      isPinned,
    };
    if (isPinned) {
      updatePayload.pinnedAt = new Date().toISOString();
      updatePayload.pinnedBy = adminUser?.fullName || adminUser?.email || 'Admin';
    } else {
      updatePayload.pinnedAt = null;
      updatePayload.pinnedBy = null;
    }

    await updateDoc(postRef, updatePayload);
    recordFirestoreWriteOrigin('togglePin', 1);
    await patchCommunityPostPinInLocalCache(
      postId,
      isPinned,
      updatePayload.pinnedAt,
      updatePayload.pinnedBy
    ).catch(() => {});
    fsValueCache.delete('communityPosts_page1_' + CONNECT_FEED_PAGE_SIZE);
    return true;
  } catch (err) {
    console.warn('[Firestore] togglePinInFirestore error:', err);
    return false;
  }
}

export async function deleteCommunityPostFromFirestore(postId: string): Promise<boolean> {
  if (!db || !postId) return false;
  try {
    const postRef = doc(db, 'communityPosts', postId);
    await deleteDoc(postRef);
    recordFirestoreWriteOrigin('deleteCommunityPost', 1);
    await removeCommunityPostFromLocalCache(postId).catch(() => {});
    fsValueCache.delete('communityPosts_page1_' + CONNECT_FEED_PAGE_SIZE);
    return true;
  } catch (err) {
    console.warn('[Firestore] deleteCommunityPostFromFirestore error:', err);
    return false;
  }
}

export async function fetchPostCommentsFromFirestore(
  postId: string,
  bypassCache = false
): Promise<ConnectComment[]> {
  if (!db || !postId) return [];
  try {
    const sortComments = (a: ConnectComment, b: ConnectComment) =>
      new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();

    const outcome = await runIncrementalSync<ConnectComment>({
      category: 'postComments',
      subKey: postId,
      force: bypassCache,
      reconcileIntervalMs: 30 * 60 * 1000,
      sortBy: sortComments,
      extractTimestamps: (c) => [c.createdAt],
      fetchFull: async () => {
        recordFirestoreRequest(`postComments_${postId}`);
        const snap = await getDocs(
          query(collection(db!, 'communityPosts', postId, 'comments'), limit(150))
        );
        recordFirestoreReadDocs(snap.size, 'postComments');
        resetQuotaCircuit();
        const items = snap.docs
          .map((d) => ({ id: d.id, postId, ...d.data() } as ConnectComment))
          .sort(sortComments);
        return { items };
      },
      fetchDelta: async (hw) => {
        recordFirestoreRequest(`postComments_delta_${postId}`);
        const snap = await getDocs(
          query(
            collection(db!, 'communityPosts', postId, 'comments'),
            where('createdAt', '>', hw),
            limit(50)
          )
        );
        recordFirestoreReadDocs(snap.size, 'postComments_delta');
        resetQuotaCircuit();
        return {
          items: snap.docs.map((d) => ({ id: d.id, postId, ...d.data() } as ConnectComment)),
        };
      },
    });
    return outcome.data;
  } catch (err) {
    warnFirestore('fetchPostComments error', err);
    return [];
  }
}

export async function addPostCommentInFirestore(
  postId: string,
  comment: ConnectComment
): Promise<ConnectComment> {
  if (!db || !postId || !comment?.id) {
    throw new Error('Database or comment data unavailable.');
  }
  const commentRef = doc(db, 'communityPosts', postId, 'comments', comment.id);
  const cleanComment = stripOversizedDataUrls(
    stripUndefinedFields({
      ...comment,
      postId,
      content: comment.content.trim().slice(0, 2000),
      createdAt: comment.createdAt || new Date().toISOString(),
    })
  ) as ConnectComment;

  await setDoc(commentRef, cleanComment);
  recordFirestoreWriteOrigin('addPostComment', 1);
  await patchPostCommentInLocalCache(postId, cleanComment).catch(() => {});
  fsValueCache.delete('communityPosts_page1_' + CONNECT_FEED_PAGE_SIZE);
  return cleanComment;
}

export async function deletePostCommentInFirestore(
  postId: string,
  commentId: string
): Promise<boolean> {
  if (!db || !postId || !commentId) return false;
  try {
    await deleteDoc(doc(db, 'communityPosts', postId, 'comments', commentId));
    recordFirestoreWriteOrigin('deletePostComment', 1);
    await removePostCommentFromLocalCache(postId, commentId).catch(() => {});
    fsValueCache.delete('communityPosts_page1_' + CONNECT_FEED_PAGE_SIZE);
    return true;
  } catch (err) {
    console.warn('[Firestore] deletePostComment error:', err);
    return false;
  }
}

// ----------------------------------------------------
// SETTINGS COLLECTION
// ----------------------------------------------------

export async function saveSettingToFirestore(key: string, data: any): Promise<string> {
  if (!db || !key) {
    throw new Error('Database service is unavailable.');
  }
  try {
    const requestedUpdatedAt =
      typeof data?.updatedAt === 'string' && toValidIsoTimestamp(data.updatedAt)
        ? toValidIsoTimestamp(data.updatedAt)!
        : new Date().toISOString();
    const rawPayload =
      key === 'impactSettings' || key === 'impact'
        ? normalizeImpactSettings({ ...(data || {}), updatedAt: requestedUpdatedAt })
        : { ...(data || {}), updatedAt: requestedUpdatedAt };
    const payload = stripOversizedDataUrls(rawPayload);
    const sRef = doc(db, 'settings', key);
    await setDoc(sRef, payload, { merge: true });
    recordFirestoreWriteOrigin(`saveSetting_${key}`, 1);
    for (const k of Array.from(fsValueCache.keys())) {
      if (k.startsWith(key)) fsValueCache.delete(k);
    }
    if (key === 'orgProfile') {
      const mergedOrg = { ...DEFAULT_ORGANIZATION_PROFILE, ...payload } as OrganizationProfile;
      await setCachedCategory('orgProfile', mergedOrg).catch(() => {});
      await commitSyncCheckpoint('orgProfile', {
        versionTag: requestedUpdatedAt,
        highWaterTimestamp: requestedUpdatedAt,
        lastFullReconcileAt: requestedUpdatedAt,
        itemCount: 1,
      }).catch(() => {});
      await bumpCatalogVersionInFirestore({ orgProfileUpdatedAt: requestedUpdatedAt }).catch(() => {});
    }
    if (key === 'appearance') {
      const normalized = normalizeAppearanceConfig(payload as Partial<AppearanceConfig>);
      await setCachedCategory('appearance', normalized).catch(() => {});
      await commitSyncCheckpoint('appearance', {
        versionTag: requestedUpdatedAt,
        highWaterTimestamp: requestedUpdatedAt,
        lastFullReconcileAt: requestedUpdatedAt,
        itemCount: 1,
      }).catch(() => {});
      await bumpCatalogVersionInFirestore({ appearanceUpdatedAt: requestedUpdatedAt }).catch(() => {});
    }
    if (key === 'impactSettings' || key === 'impact') {
      const normalizedImpact = setActiveImpactSettings(payload as Partial<ImpactSettings>);
      await setCachedCategory('impactSettings', normalizedImpact).catch(() => {});
      await commitSyncCheckpoint('impactSettings', {
        versionTag: requestedUpdatedAt,
        highWaterTimestamp: requestedUpdatedAt,
        lastFullReconcileAt: requestedUpdatedAt,
        itemCount: 1,
      }).catch(() => {});
      await bumpCatalogVersionInFirestore({ impactSettingsUpdatedAt: requestedUpdatedAt }).catch(() => {});
    }
    return requestedUpdatedAt;
  } catch (err) {
    warnFirestore('saveSetting error', err);
    throw err;
  }
}

export async function fetchSettingFromFirestore<T>(key: string): Promise<T | null> {
  if (!db || !key) return null;
  try {
    const sRef = doc(db, 'settings', key);
    const snap = await getDoc(sRef);
    recordFirestoreReadOrigin(`fetchSetting_${key}`, snap.exists() ? 1 : 0, true);
    if (snap.exists()) {
      return snap.data() as T;
    }
    return null;
  } catch (err) {
    console.warn('[Firestore] fetchSetting error:', err);
    return null;
  }
}

export async function saveOrgProfileToFirestore(profile: OrganizationProfile): Promise<void> {
  const cleanLogo =
    typeof profile.logoUrl === 'string' &&
    profile.logoUrl.trim() &&
    !profile.logoUrl.trim().startsWith('blob:')
      ? profile.logoUrl.trim()
      : DEFAULT_ORGANIZATION_PROFILE.logoUrl;
  await saveSettingToFirestore('orgProfile', {
    ...profile,
    logoUrl: cleanLogo,
  });
}

export async function fetchOrgProfileFromFirestore(
  throwOnError = false,
  bypassCache = false
): Promise<OrganizationProfile> {
  if (!db) return DEFAULT_ORGANIZATION_PROFILE;
  try {
    const cached = await getCachedCategory<OrganizationProfile>('orgProfile', {
      allowExpired: true,
    });
    if (cached && cached.freshness === 'fresh' && !bypassCache) {
      return cached.data;
    }
    if (cached && isDeviceOnline()) {
      const [checkpoint, versions] = await Promise.all([
        getSyncCheckpoint('orgProfile'),
        fetchCatalogVersionsFromFirestore(bypassCache),
      ]);
      if (
        versions?.orgProfileUpdatedAt &&
        checkpoint?.versionTag &&
        checkpoint.versionTag === versions.orgProfileUpdatedAt
      ) {
        await touchCachedCategoryFreshness('orgProfile');
        await commitSyncCheckpoint('orgProfile', { itemCount: 1 });
        recordStaticVersionSkip();
        return cached.data;
      }
    }

    const res = await readOrFetchCategory<OrganizationProfile>({
      category: 'orgProfile',
      force: bypassCache,
      isValidResult: (p) => Boolean(p && p.orgName),
      fetcher: async () => {
        recordFirestoreRequest('orgProfile');
        try {
          const snap = await getDoc(doc(db!, 'settings', 'orgProfile'));
          recordFirestoreReadDocs(1, 'orgProfile');
          resetQuotaCircuit();
          const profile = snap.exists() ? (snap.data() as Partial<OrganizationProfile>) : null;
          let resolved: OrganizationProfile = DEFAULT_ORGANIZATION_PROFILE;
          if (profile && profile.orgName) {
            const cleanLogo =
              typeof profile.logoUrl === 'string' &&
              profile.logoUrl.trim() &&
              !profile.logoUrl.trim().startsWith('blob:')
                ? profile.logoUrl.trim()
                : DEFAULT_ORGANIZATION_PROFILE.logoUrl;
            resolved = {
              ...DEFAULT_ORGANIZATION_PROFILE,
              ...profile,
              logoUrl: cleanLogo,
            };
          }
          const versions = await fetchCatalogVersionsFromFirestore();
          await commitSyncCheckpoint('orgProfile', {
            versionTag:
              versions?.orgProfileUpdatedAt ||
              resolved.updatedAt ||
              computeStaticVersionTag(resolved),
            highWaterTimestamp: resolved.updatedAt || new Date().toISOString(),
            lastFullReconcileAt: new Date().toISOString(),
            itemCount: 1,
          });
          return resolved;
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
    });
    return res.data;
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'fetchOrgProfileFromFirestore');
    }
    warnFirestore('fetchOrgProfile error', err);
    if (throwOnError) throw err;
    return DEFAULT_ORGANIZATION_PROFILE;
  }
}

export async function saveAppearanceToFirestore(
  config: AppearanceConfig
): Promise<AppearanceConfig> {
  const nowIso = new Date().toISOString();
  const normalized = normalizeAppearanceConfig({
    ...config,
    updatedAt: nowIso,
  });
  const savedUpdatedAt = await saveSettingToFirestore('appearance', normalized);
  return savedUpdatedAt === normalized.updatedAt
    ? normalized
    : normalizeAppearanceConfig({ ...normalized, updatedAt: savedUpdatedAt });
}

export async function fetchAppearanceFromFirestore(
  throwOnError = false,
  bypassCache = false
): Promise<AppearanceConfig> {
  if (!db) return normalizeAppearanceConfig(DEFAULT_ORIGINAL_APPEARANCE);
  try {
    const cached = await getCachedCategory<AppearanceConfig>('appearance', {
      allowExpired: true,
    });
    if (cached && cached.freshness === 'fresh' && !bypassCache) {
      return normalizeAppearanceConfig(cached.data);
    }
    if (cached && isDeviceOnline()) {
      const [checkpoint, versions] = await Promise.all([
        getSyncCheckpoint('appearance'),
        fetchCatalogVersionsFromFirestore(bypassCache),
      ]);
      if (
        versions?.appearanceUpdatedAt &&
        checkpoint?.versionTag &&
        checkpoint.versionTag === versions.appearanceUpdatedAt
      ) {
        await touchCachedCategoryFreshness('appearance');
        await commitSyncCheckpoint('appearance', { itemCount: 1 });
        recordStaticVersionSkip();
        return normalizeAppearanceConfig(cached.data);
      }
    }

    const res = await readOrFetchCategory<AppearanceConfig>({
      category: 'appearance',
      force: bypassCache,
      isValidResult: (a) => Boolean(a && typeof a.themeId === 'string'),
      fetcher: async () => {
        recordFirestoreRequest('appearance');
        try {
          const snap = await getDoc(doc(db!, 'settings', 'appearance'));
          recordFirestoreReadDocs(1, 'appearance');
          resetQuotaCircuit();
          const raw = snap.exists() ? (snap.data() as Partial<AppearanceConfig>) : null;
          const resolved = normalizeAppearanceConfig(raw);
          const versions = await fetchCatalogVersionsFromFirestore();
          await commitSyncCheckpoint('appearance', {
            versionTag:
              versions?.appearanceUpdatedAt ||
              resolved.updatedAt ||
              computeStaticVersionTag(resolved),
            highWaterTimestamp: resolved.updatedAt || new Date().toISOString(),
            lastFullReconcileAt: new Date().toISOString(),
            itemCount: 1,
          });
          return resolved;
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
    });
    return normalizeAppearanceConfig(res.data);
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'fetchAppearanceFromFirestore');
    }
    warnFirestore('fetchAppearance error', err);
    if (throwOnError) throw err;
    return normalizeAppearanceConfig(DEFAULT_ORIGINAL_APPEARANCE);
  }
}

// ----------------------------------------------------
// ADMIN SUBMISSIONS MANAGEMENT
// ----------------------------------------------------

export async function fetchAdminSubmissionsFromFirestore(
  statusFilter?: string,
  throwOnError = false,
  bypassCache = false
): Promise<ProofSubmission[]> {
  if (!db) return [];
  const adminUid = auth?.currentUser?.uid || 'admin';
  const sortSubs = (a: ProofSubmission, b: ProofSubmission) =>
    new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime();

  try {
    const outcome = await runIncrementalSync<ProofSubmission>({
      category: 'adminSubmissions',
      uid: adminUid,
      force: bypassCache,
      reconcileIntervalMs: 2 * 60 * 60 * 1000,
      sortBy: sortSubs,
      extractTimestamps: (s) => [s.reviewedAt, s.editedAt, s.submittedAt],
      fetchFull: async () => {
        recordFirestoreRequest('adminSubmissions');
        try {
          const docs = await fetchQueryDocsPaginated(collection(db!, 'submissions'), 400, 6000);
          recordFirestoreReadDocs(docs.length, 'adminSubmissions');
          resetQuotaCircuit();
          const items = docs
            .map((d) => ({ id: d.id, ...d.data() } as ProofSubmission))
            .sort(sortSubs);
          return { items };
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
      fetchDelta: async (hw) => {
        recordFirestoreRequest('adminSubmissions_delta');
        try {
          const colRef = collection(db!, 'submissions');
          let firstErr: unknown = null;
          let anyOk = false;
          const [subSnap, revSnap, editSnap] = await Promise.all([
            getDocs(query(colRef, where('submittedAt', '>', hw), limit(80)))
              .then((s) => {
                anyOk = true;
                return s;
              })
              .catch((e) => {
                if (!firstErr) firstErr = e;
                return { docs: [] };
              }),
            getDocs(query(colRef, where('reviewedAt', '>', hw), limit(80)))
              .then((s) => {
                anyOk = true;
                return s;
              })
              .catch((e) => {
                if (!firstErr) firstErr = e;
                return { docs: [] };
              }),
            getDocs(query(colRef, where('editedAt', '>', hw), limit(50)))
              .then((s) => {
                anyOk = true;
                return s;
              })
              .catch((e) => {
                if (!firstErr) firstErr = e;
                return { docs: [] };
              }),
          ]);
          if (!anyOk && firstErr) {
            throw firstErr;
          }
          recordFirestoreReadDocs(
            (subSnap.docs?.length || 0) + (revSnap.docs?.length || 0) + (editSnap.docs?.length || 0),
            'adminSubmissions_delta'
          );
          resetQuotaCircuit();
          const deltaMap = new Map<string, ProofSubmission>();
          [...(subSnap.docs || []), ...(revSnap.docs || []), ...(editSnap.docs || [])].forEach(
            (d: any) => {
              deltaMap.set(d.id, { id: d.id, ...d.data() } as ProofSubmission);
            }
          );
          return { items: Array.from(deltaMap.values()) };
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
    });

    let results = outcome.data;
    if (statusFilter && statusFilter !== 'ALL') {
      results = results.filter((s) => s.status === statusFilter);
    }
    return results;
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'fetchAdminSubmissionsFromFirestore');
    }
    warnFirestore('fetchAdminSubmissions error', err);
    if (throwOnError) throw err;
    return [];
  }
}

export async function ensureAdminRecordInFirestore(
  userId: string,
  email: string,
  name?: string,
  role: 'TOP_ADMIN' | 'ADMIN' = 'TOP_ADMIN'
): Promise<void> {
  if (!db || !userId) return;
  const cleanEmail = email.toLowerCase().trim();
  const adminData: AdminUserRecord = {
    adminId: 'adm_' + userId,
    userId,
    email: cleanEmail,
    name: name || cleanEmail.split('@')[0],
    role,
    status: 'ACTIVE',
    createdAt: new Date().toISOString(),
    createdBy: 'SYSTEM_BOOTSTRAP',
    creatorEmail: cleanEmail,
  };

  try {
    const adminDocRef = doc(db, 'admins', userId);
    const hasDistinctEmailDoc = Boolean(cleanEmail && cleanEmail !== userId);
    const emailDocRef = hasDistinctEmailDoc ? doc(db, 'admins', cleanEmail) : null;
    const [existingSnap, existingEmailSnap] = await Promise.all([
      getDoc(adminDocRef),
      emailDocRef ? getDoc(emailDocRef).catch(() => null) : Promise.resolve(null),
    ]);
    let resolvedStatus: 'ACTIVE' | 'INACTIVE' = 'ACTIVE';

    if (existingSnap.exists()) {
      const existing = existingSnap.data() as AdminUserRecord;
      // Never re-activate an administrator that was deactivated by the Top Admin
      if (role !== 'TOP_ADMIN' && existing.status === 'INACTIVE') {
        resolvedStatus = 'INACTIVE';
      }
    }

    const resolvedName = (name || cleanEmail.split('@')[0]).trim();
    const matchesExisting = (snap: typeof existingSnap | null): boolean => {
      if (!snap || !snap.exists()) return false;
      const d = snap.data() as AdminUserRecord;
      return (
        d.role === role &&
        d.status === resolvedStatus &&
        (d.email || '').toLowerCase().trim() === cleanEmail &&
        (d.name || '').trim() === resolvedName &&
        d.userId === userId
      );
    };

    const primaryMatches = matchesExisting(existingSnap);
    const emailMatches = !hasDistinctEmailDoc || matchesExisting(existingEmailSnap);
    if (primaryMatches && emailMatches) {
      return;
    }

    const adminData: Partial<AdminUserRecord> = {
      adminId: 'adm_' + userId,
      userId,
      email: cleanEmail,
      name: resolvedName,
      role,
      status: resolvedStatus,
      createdAt: existingSnap.exists() ? (existingSnap.data().createdAt || new Date().toISOString()) : new Date().toISOString(),
      createdBy: existingSnap.exists() ? (existingSnap.data().createdBy || 'SYSTEM_BOOTSTRAP') : 'SYSTEM_BOOTSTRAP',
      creatorEmail: existingSnap.exists() ? (existingSnap.data().creatorEmail || cleanEmail) : cleanEmail,
    };

    const writes: Promise<unknown>[] = [];
    if (!primaryMatches) {
      writes.push(setDoc(adminDocRef, adminData, { merge: true }));
    }
    if (emailDocRef && !emailMatches) {
      writes.push(setDoc(emailDocRef, adminData, { merge: true }));
    }
    if (writes.length > 0) {
      await Promise.all(writes);
      recordFirestoreWriteOrigin('ensureAdminRecord', writes.length);
    }
  } catch (err) {
    console.warn('[Firestore] ensureAdminRecord note:', err);
  }
}

export function compressImageToDataUrl(
  file: File,
  maxDimension = 1000,
  quality = 0.72
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (file.type === 'image/svg+xml') {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(file);
      return;
    }

    const reader = new FileReader();
    reader.onload = (e) => {
      const src = e.target?.result as string;
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDimension || height > maxDimension) {
          if (width > height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, width, height);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, width, height);
          try {
            const jpegDataUrl = canvas.toDataURL('image/jpeg', quality);
            resolve(jpegDataUrl);
          } catch {
            resolve(canvas.toDataURL('image/jpeg', 0.75));
          }
        } else {
          resolve(src);
        }
      };
      img.onerror = () => resolve(src);
      img.src = src;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export async function reviewSubmissionInFirestore(
  submissionId: string,
  reviewData: {
    status: 'APPROVED' | 'REJECTED';
    reviewNote?: string;
    customPoints?: number;
    isOverride?: boolean;
  },
  reviewerUser?: User | null,
  fallbackSubmission?: ProofSubmission | null
): Promise<{ success: boolean; message: string; submission?: ProofSubmission }> {
  if (!db || !submissionId) return { success: false, message: 'Database unavailable' };

  try {
    const settings = await fetchImpactSettingsFromFirestore();
    const co2eMinPerBag = settings.co2eMinGramsPerBag;
    const co2eMaxPerBag = settings.co2eMaxGramsPerBag;
    const personalDefaultPoints = settings.pointsPerApprovedAction;

    let subRef = doc(db, 'submissions', submissionId);
    let preSubSnap = await getDoc(subRef);
    let adminReadDocs = preSubSnap.exists() ? 1 : 0;

    // Ensure target user doc exists / can be located before transaction
    const existingData = preSubSnap.exists()
      ? ({ id: preSubSnap.id, ...preSubSnap.data() } as ProofSubmission)
      : fallbackSubmission || null;

    let resolvedUserId = existingData?.userId || '';
    if (resolvedUserId) {
      const checkUserSnap = await getDoc(doc(db, 'users', resolvedUserId)).catch(() => null);
      if (checkUserSnap?.exists()) adminReadDocs += 1;
      if (!checkUserSnap?.exists() && existingData?.userEmail) {
        const userQ = query(
          collection(db, 'users'),
          where('email', '==', existingData.userEmail.toLowerCase().trim()),
          limit(1)
        );
        const uSnap = await getDocs(userQ);
        adminReadDocs += uSnap.size;
        if (!uSnap.empty) {
          resolvedUserId = uSnap.docs[0].id;
        }
      }
    }

    let challengePointsFallback = existingData?.originalChallengePoints;
    if (existingData?.challengeId && !challengePointsFallback) {
      const chSnap = await getDoc(doc(db, 'challenges', existingData.challengeId)).catch(() => null);
      if (chSnap?.exists()) {
        adminReadDocs += 1;
        challengePointsFallback = Number(chSnap.data()?.pointsReward) || 15;
      }
    }
    recordFirestoreReadOrigin('adminReview_reads', adminReadDocs + 2, true);

    const reviewerDisplayName =
      reviewerUser?.fullName?.trim() ||
      reviewerUser?.email?.split('@')[0] ||
      auth?.currentUser?.displayName?.trim() ||
      'Administrator';
    const reviewerAvatarUrl =
      reviewerUser?.profileImageUrl ||
      reviewerUser?.avatarUrl ||
      (reviewerUser as any)?.photoURL ||
      auth?.currentUser?.photoURL ||
      '';

    const txResult = await runTransaction(db, async (transaction) => {
      let finalSubmission!: ProofSubmission;
      let pointsDelta = 0;
      let actionTypePerformed: 'AWARD' | 'REVERSAL' | 'RESTORE' | 'NONE' = 'NONE';
      let notificationTitle = '';
      let notificationBody = '';
      let notificationType: AppNotification['type'] = 'ACTION_APPROVED';
      const subSnap = await transaction.get(subRef);
      let currentSub: ProofSubmission;
      if (subSnap.exists()) {
        currentSub = { id: subSnap.id, ...subSnap.data() } as ProofSubmission;
      } else if (fallbackSubmission) {
        currentSub = { ...fallbackSubmission };
      } else {
        throw new Error('Submission not found.');
      }

      const reviewerIds = new Set(
        [reviewerUser?.id, reviewerUser?.firebaseUid, auth?.currentUser?.uid].filter(
          (v): v is string => Boolean(v && v.trim())
        )
      );
      const cleanReviewerEmail = (
        reviewerUser?.email ||
        auth?.currentUser?.email ||
        ''
      )
        .toLowerCase()
        .trim();
      const cleanSubEmail = (currentSub.userEmail || '').toLowerCase().trim();
      if (
        reviewerIds.has(currentSub.userId) ||
        (cleanReviewerEmail && cleanSubEmail && cleanReviewerEmail === cleanSubEmail)
      ) {
        throw new Error(
          'Admins and Top Admins cannot review or override their own submissions. Another Admin or peer must review it.'
        );
      }

      const targetUserId = resolvedUserId || currentSub.userId;
      const userRef = targetUserId ? doc(db, 'users', targetUserId) : null;
      const userSnap = userRef ? await transaction.get(userRef) : null;

      const isChallengeSubmission =
        currentSub.submissionCategory === 'CHALLENGE' || Boolean(currentSub.challengeId);

      // Feature 4: Fixed points integrity (ordinary admin reviews NEVER edit challenge points or inflate personal posts)
      const fixedChallengePoints = Number(
        currentSub.originalChallengePoints ?? challengePointsFallback ?? 15
      );
      const targetPointsIfApproved = isChallengeSubmission
        ? fixedChallengePoints
        : personalDefaultPoints;

      const prevCreditedPoints = Number(
        currentSub.creditedPoints ?? (currentSub.status === 'APPROVED' ? (currentSub.pointsAwarded || 0) : 0)
      );
      const prevActionCredited =
        currentSub.actionCredited ?? (currentSub.status === 'APPROVED' ? 1 : 0);
      const prevBagsCredited = Number(
        currentSub.bagsCountCredited ?? (currentSub.status === 'APPROVED' ? (currentSub.bagsAvoided || 0) : 0)
      );
      const prevReusableCredited = Number(
        currentSub.reusableUsesCredited ??
          (currentSub.status === 'APPROVED' && currentSub.actionType === 'USED_REUSABLE_BAG' ? 1 : 0)
      );
      const prevCo2MinCredited = Number(
        currentSub.co2eMinCredited ?? (currentSub.status === 'APPROVED' ? (currentSub.co2eGramsMin || 0) : 0)
      );
      const prevCo2MaxCredited = Number(
        currentSub.co2eMaxCredited ?? (currentSub.status === 'APPROVED' ? (currentSub.co2eGramsMax || 0) : 0)
      );

      const nowIso = new Date().toISOString();
      const actorId = auth?.currentUser?.uid || reviewerUser?.id || 'admin';
      const actorEmail = auth?.currentUser?.email || reviewerUser?.email || 'admin@movement.org';
      const cleanNote = (reviewData.reviewNote || '').trim();
      const wasPreviouslyRejected = currentSub.status === 'REJECTED' || (currentSub.deductedPoints || 0) > 0;

      const isApproving = reviewData.status === 'APPROVED';
      const targetBags = calculateBagsAvoidedForSubmission(isApproving);
      const targetReusable = isApproving && currentSub.actionType === 'USED_REUSABLE_BAG' ? 1 : 0;
      const targetCo2Min = targetBags * co2eMinPerBag;
      const targetCo2Max = targetBags * co2eMaxPerBag;
      const targetActions = isApproving ? 1 : 0;
      const targetPoints = isApproving ? targetPointsIfApproved : 0;

      pointsDelta = Number((targetPoints - prevCreditedPoints).toFixed(2));
      const actionDelta = targetActions - prevActionCredited;
      const bagsDelta = targetBags - prevBagsCredited;
      const reusableDelta = targetReusable - prevReusableCredited;
      const co2MinDelta = targetCo2Min - prevCo2MinCredited;
      const co2MaxDelta = targetCo2Max - prevCo2MaxCredited;

      if (pointsDelta > 0) {
        actionTypePerformed = wasPreviouslyRejected ? 'RESTORE' : 'AWARD';
      } else if (pointsDelta < 0) {
        actionTypePerformed = 'REVERSAL';
      }

      const nextDeductedPoints =
        pointsDelta < 0
          ? Number(((currentSub.deductedPoints || 0) + Math.abs(pointsDelta)).toFixed(2))
          : currentSub.deductedPoints || 0;

      const shouldMarkOverridden = Boolean(
        reviewData.isOverride || (isChallengeSubmission && currentSub.peerReviewEnabled)
      );

      if (shouldMarkOverridden && !cleanNote) {
        throw new Error('An explanation note is required when overriding a peer-reviewed submission.');
      }

      const overrideRecord = shouldMarkOverridden
        ? [
            ...(currentSub.overrideHistory || []),
            {
              adminId: actorId,
              adminEmail: actorEmail,
              adminName: reviewerDisplayName,
              adminRole: reviewerUser?.role || 'ADMIN',
              previousStatus: currentSub.status,
              newStatus: reviewData.status,
              previousPoints: prevCreditedPoints,
              newPoints: targetPoints,
              note: cleanNote,
              timestamp: nowIso,
            },
          ]
        : currentSub.overrideHistory;

      const updatePayload: Partial<ProofSubmission> = {
        status: reviewData.status,
        reviewedBy: actorId,
        reviewerEmail: actorEmail,
        reviewedAt: nowIso,
        reviewNote: cleanNote,
        pointsAwarded: targetPoints,
        bagsAvoided: targetBags,
        co2eGramsMin: targetCo2Min,
        co2eGramsMax: targetCo2Max,
        creditedPoints: targetPoints,
        deductedPoints: nextDeductedPoints,
        currentPointsEntitlement: targetPoints,
        pointsEntitlementStatus: isApproving
          ? 'CREDITED'
          : prevCreditedPoints > 0
          ? 'REVERSED'
          : currentSub.pointsEntitlementStatus === 'REVERSED'
          ? 'REVERSED'
          : 'NONE',
        actionCredited: targetActions,
        bagsCountCredited: targetBags,
        reusableUsesCredited: targetReusable,
        co2eMinCredited: targetCo2Min,
        co2eMaxCredited: targetCo2Max,
        ...(shouldMarkOverridden
          ? {
              peerReviewStatus: 'OVERRIDDEN',
              overriddenBy: actorEmail,
              overriddenAt: nowIso,
              overrideNote: cleanNote,
              overrideHistory: overrideRecord,
            }
          : !isChallengeSubmission
          ? { peerReviewStatus: 'FINALIZED' }
          : {}),
      };

      finalSubmission = {
        ...currentSub,
        ...updatePayload,
      };

      if (subSnap.exists()) {
        transaction.update(subRef, updatePayload as Record<string, any>);
      } else {
        transaction.set(subRef, finalSubmission);
      }

      if (userSnap && userSnap.exists() && userRef) {
        const u = userSnap.data() as User;
        transaction.update(userRef, {
          verifiedPoints: Math.max(0, Number(((Number(u.verifiedPoints) || 0) + pointsDelta).toFixed(2))),
          verifiedActionsCount: Math.max(0, (Number(u.verifiedActionsCount) || 0) + actionDelta),
          verifiedReusableBagUses: Math.max(0, (Number(u.verifiedReusableBagUses) || 0) + reusableDelta),
          verifiedBagsAvoided: Math.max(0, (Number(u.verifiedBagsAvoided) || 0) + bagsDelta),
          verifiedCo2eAvoidedGramsMin: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMin) || 0) + co2MinDelta),
          verifiedCo2eAvoidedGramsMax: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMax) || 0) + co2MaxDelta),
        });
      }

      if (pointsDelta !== 0 && targetUserId) {
        const txId = `tx_${submissionId}_${Date.now()}`;
        const ledgerEntry: PointsTransaction = {
          id: txId,
          userId: targetUserId,
          submissionId,
          ...(currentSub.challengeId ? { challengeId: currentSub.challengeId } : {}),
          type: actionTypePerformed === 'REVERSAL' ? 'REVERSAL' : actionTypePerformed === 'RESTORE' ? 'RESTORE' : 'AWARD',
          pointsDelta,
          balanceBefore: userSnap?.exists() ? Number(userSnap.data().verifiedPoints) || 0 : 0,
          balanceAfter: Math.max(
            0,
            Number(((Number(userSnap?.data()?.verifiedPoints) || 0) + pointsDelta).toFixed(2))
          ),
          reason:
            actionTypePerformed === 'REVERSAL'
              ? `Submission rejected by ${reviewerDisplayName} after prior approval${cleanNote ? `: ${cleanNote}` : ''}`
              : actionTypePerformed === 'RESTORE'
              ? `Submission re-approved by ${reviewerDisplayName} after prior rejection${cleanNote ? `: ${cleanNote}` : ''}`
              : `Submission approved by ${reviewerDisplayName}${cleanNote ? `: ${cleanNote}` : ''}`,
          actorId,
          actorEmail,
          createdAt: nowIso,
        };
        transaction.set(doc(db, 'pointsLedger', txId), ledgerEntry);
      }

      // Prepare user notification copy naming the reviewer explicitly
      if (isApproving) {
        if (shouldMarkOverridden) {
          notificationType = 'ADMIN_OVERRIDE';
          notificationTitle = 'Submission Approved by Admin Override';
          notificationBody = `${reviewerDisplayName} reviewed your submission and applied an override approval (+${targetPoints} pts).`;
        } else if (actionTypePerformed === 'RESTORE') {
          notificationType = 'POINTS_RESTORED';
          notificationTitle = 'Submission Re-Approved & Points Restored';
          notificationBody = `${reviewerDisplayName} reviewed and re-approved your submission (+${pointsDelta} pts restored).`;
        } else {
          notificationType = 'ACTION_APPROVED';
          notificationTitle = 'Action Proof Approved! 🎉';
          notificationBody = `${reviewerDisplayName} reviewed and approved your submission (+${targetPoints} pts awarded, ${targetBags} single-use bags avoided).`;
        }
      } else {
        if (actionTypePerformed === 'REVERSAL') {
          notificationType = 'POINTS_DEDUCTED';
          notificationTitle = 'Submission Rejected & Points Reversed';
          notificationBody = `${reviewerDisplayName} reviewed your submission and reversed ${Math.abs(pointsDelta)} points.${cleanNote ? ` Note: ${cleanNote}` : ''}`;
        } else {
          notificationType = 'ACTION_REJECTED';
          notificationTitle = 'Submission Review Notice ⚠️';
          notificationBody = `${reviewerDisplayName} reviewed your submission and did not approve it.${cleanNote ? ` Note: ${cleanNote}` : ''}`;
        }
      }
      return {
        finalSubmission,
        pointsDelta,
        actionTypePerformed,
        notificationTitle,
        notificationBody,
        notificationType,
        decision: isApproving ? ('APPROVE' as const) : ('REJECT' as const),
      };
    });

    const {
      finalSubmission,
      pointsDelta,
      actionTypePerformed,
      notificationTitle,
      notificationBody,
      notificationType,
      decision,
    } = txResult;

    recordFirestoreWriteOrigin('adminReviewTransaction', pointsDelta !== 0 ? 3 : 1);

    if (finalSubmission?.userId && notificationTitle) {
      const actorId = auth?.currentUser?.uid || reviewerUser?.id || 'admin';
      await createNotificationInFirestore({
        id: `notif_${finalSubmission.userId}_rev_${submissionId}_${Date.now()}`,
        userId: finalSubmission.userId,
        title: notificationTitle,
        message: notificationBody,
        type: notificationType,
        read: false,
        createdAt: new Date().toISOString(),
        linkTab: reviewData.status === 'APPROVED' ? 'rank' : 'proof',
        actionLabel: reviewData.status === 'APPROVED' ? 'View Standings' : 'View Submissions',
        metadata: {
          submissionId,
          pointsDelta,
          reviewerId: actorId,
          reviewerName: reviewerDisplayName,
          ...(reviewerAvatarUrl ? { reviewerProfileImageUrl: reviewerAvatarUrl } : {}),
          reviewers: [
            {
              id: actorId,
              name: reviewerDisplayName,
              ...(reviewerAvatarUrl ? { profileImageUrl: reviewerAvatarUrl } : {}),
              decision,
            },
          ],
        },
      });
    }

    if (finalSubmission?.userId) {
      await patchUserSubmissionInLocalCache(finalSubmission.userId, finalSubmission).catch(() => {});
    }
    const reviewerUid = auth?.currentUser?.uid || reviewerUser?.id;
    if (reviewerUid && finalSubmission) {
      await patchAdminSubmissionInLocalCache(reviewerUid, finalSubmission).catch(() => {});
    }
    fsValueCache.delete('leaderboard');
    await Promise.all([
      markCategoryStale('userSubmissions', { uid: finalSubmission?.userId }),
      markCategoryStale('peerQueueItems'),
      markCategoryStale('rankings'),
      markCategoryStale('registeredUsers'),
      markCategoryStale('systemStats'),
    ]).catch(() => {});

    return {
      success: true,
      submission: finalSubmission,
      message:
        actionTypePerformed === 'REVERSAL'
          ? `Submission rejected and ${Math.abs(pointsDelta)} previously credited points reversed.`
          : actionTypePerformed === 'RESTORE'
          ? `Submission re-approved and +${pointsDelta} points restored without duplication.`
          : `Submission ${reviewData.status === 'APPROVED' ? 'approved' : 'rejected'} successfully!`,
    };
  } catch (err: any) {
    console.error('[Firestore] reviewSubmission error:', err);
    throw new Error(err.message || 'Failed to record review in Firestore');
  }
}

// ----------------------------------------------------
// PEER REVIEW SYSTEM (FEATURES 8, 9, 10)
// ----------------------------------------------------

function stripUndefinedFields<T extends Record<string, any>>(obj: T): Record<string, any> {
  const cleaned: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

export async function fetchMyMasterChallengeRegistrationsFromFirestore(
  userId?: string,
  bypassCache = false
): Promise<MasterChallengeRegistration[]> {
  const activeUid = auth?.currentUser?.uid || userId || '';
  const storageKey = activeUid ? `areuse_master_regs_${activeUid}` : '';
  const readCached = (): MasterChallengeRegistration[] => {
    if (!storageKey || typeof window === 'undefined') return [];
    try {
      const raw = window.localStorage.getItem(storageKey);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  if (!db || !activeUid) return readCached();
  try {
    const res = await readOrFetchCategory<MasterChallengeRegistration[]>({
      category: 'masterRegistrations',
      uid: activeUid,
      force: bypassCache,
      emptyIsValid: true,
      fetcher: async () => {
        recordFirestoreRequest(`myMasterRegs_${activeUid}`);
        try {
          const candidateUids = Array.from(
            new Set([activeUid, userId].filter((v): v is string => Boolean(v && v.trim())))
          );
          const snaps = await Promise.all(
            candidateUids.map((uid) =>
              getDocs(
                query(collection(db!, 'masterChallengeRegistrations'), where('userId', '==', uid), limit(100))
              )
            )
          );
          recordFirestoreReadDocs(
            snaps.reduce((sum, s) => sum + (s.docs?.length || 0), 0),
            'myMasterRegs'
          );
          resetQuotaCircuit();
          const regMap = new Map<string, MasterChallengeRegistration>();
          snaps.forEach((snap) => {
            snap.docs.forEach((d) => {
              const reg = { id: d.id, ...d.data() } as MasterChallengeRegistration;
              if (reg.challengeId) {
                regMap.set(reg.challengeId, reg);
              }
            });
          });
          const list = Array.from(regMap.values());
          if (storageKey && typeof window !== 'undefined') {
            try {
              window.localStorage.setItem(
                storageKey,
                JSON.stringify(sanitizeMasterRegistrationsForCache(list))
              );
            } catch {
              // ignore storage quota errors
            }
          }
          return list;
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
    });
    return res.data;
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'fetchMyMasterChallengeRegistrationsFromFirestore');
    }
    warnFirestore('fetchMyMasterChallengeRegistrations error', err);
    return readCached();
  }
}

export async function fetchMasterChallengeGroupsFromFirestore(
  challengeId?: string
): Promise<MasterChallengeGroup[]> {
  if (!db) return [];
  try {
    const q = challengeId
      ? query(collection(db, 'masterChallengeGroups'), where('challengeId', '==', challengeId), limit(200))
      : query(collection(db, 'masterChallengeGroups'), limit(300));
    const snap = await getDocs(q);
    recordFirestoreReadOrigin('masterChallengeGroups', snap.size, true);
    return snap.docs
      .map((d) => ({ id: d.id, ...d.data() } as MasterChallengeGroup))
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  } catch (err) {
    warnFirestore('fetchMasterChallengeGroups error', err);
    return [];
  }
}

export async function fetchPeerReviewQueueFromFirestore(
  userId: string,
  challengeId?: string,
  userEmail?: string,
  existingChallenges?: Challenge[],
  bypassCache = false
): Promise<{
  assignments: PeerReviewQueueItem[];
  obligations: Record<string, { completed: number; required: number; challengeTitle: string }>;
  degraded?: boolean;
}> {
  if (!db || !userId) return { assignments: [], obligations: {} };
  const activeUid = auth?.currentUser?.uid || userId;
  const l1CacheKey = `peerReviewQueue_${activeUid}`;
  const selfIds = new Set([userId, activeUid].filter(Boolean));
  const selfEmails = new Set(
    [userEmail, auth?.currentUser?.email]
      .filter((e): e is string => Boolean(e && e.trim()))
      .map((e) => e.toLowerCase().trim())
  );

  const flightKey = `peerQueueOuter_${activeUid}_${challengeId || 'all'}`;
  if (!bypassCache) {
    const outerFlight = fsInFlightCache.get(flightKey);
    if (outerFlight) {
      recordDeduplicatedRequest();
      return outerFlight as Promise<{
        assignments: PeerReviewQueueItem[];
        obligations: Record<string, { completed: number; required: number; challengeTitle: string }>;
        degraded?: boolean;
      }>;
    }
  }

  const executeOuter = async () => {
  if (!challengeId) {
    const [cachedPeer, cachedObligations] = await Promise.all([
      getCachedCategory<PeerReviewQueueItem[]>('peerQueueItems', {
        uid: activeUid,
        allowExpired: true,
      }).catch(() => null),
      getCachedCategory<
        Record<string, { completed: number; required: number; challengeTitle: string }>
      >('peerObligations', {
        uid: activeUid,
        allowExpired: true,
      }).catch(() => null),
    ]);

    if (!bypassCache && cachedPeer?.freshness === 'fresh' && Array.isArray(cachedPeer.data)) {
      return {
        assignments: cachedPeer.data,
        obligations: cachedObligations?.data || {},
      };
    }

    if ((!isDeviceOnline() || isQuotaCircuitOpen()) && cachedPeer && Array.isArray(cachedPeer.data)) {
      return {
        assignments: cachedPeer.data,
        obligations: cachedObligations?.data || {},
        degraded: true,
      };
    }

    if (bypassCache) {
      fsValueCache.delete(l1CacheKey);
    }
  }

  const isOwnSub = (s: ProofSubmission) =>
    selfIds.has(s.userId) ||
    (Boolean(s.userEmail) && selfEmails.has(s.userEmail.toLowerCase().trim()));

  const runFetch = async () => {
    const peerCheckpoint = !challengeId
      ? await getSyncCheckpoint('peerQueueItems', { uid: activeUid }).catch(() => null)
      : null;
    const lastIndexCheckMs = peerCheckpoint?.lastFullReconcileAt
      ? Date.parse(peerCheckpoint.lastFullReconcileAt)
      : 0;
    let skipMissingIndexes =
      !bypassCache &&
      Boolean(peerCheckpoint?.compositeIndexUnsupported) &&
      Number.isFinite(lastIndexCheckMs) &&
      Date.now() - lastIndexCheckMs < 6 * 60 * 60 * 1000;
    let detectedMissingIndex = false;

    const ownSubsQuery = query(
      collection(db!, 'submissions'),
      where('userId', '==', activeUid),
      limit(50)
    );
    const ownPeerVotesQuery = query(
      collection(db!, 'peerReviews'),
      where('reviewerId', '==', activeUid),
      limit(150)
    );

    const fetchPersonalPendingSubs = async () => {
      if (challengeId) return { docs: [] as any[] };
      if (!skipMissingIndexes) {
        try {
          return await getDocs(
            query(
              collection(db!, 'submissions'),
              where('submissionCategory', '==', 'PERSONAL'),
              where('status', '==', 'PENDING'),
              limit(40)
            )
          );
        } catch (err) {
          if (!isMissingIndexError(err)) throw err;
          detectedMissingIndex = true;
          skipMissingIndexes = true;
        }
      }
      return getDocs(
        query(
          collection(db!, 'submissions'),
          where('submissionCategory', '==', 'PERSONAL'),
          limit(50)
        )
      );
    };

    const [personalSnap, ownSnap, reviewsSnap, challengesList, myMasterRegs] =
      await Promise.all([
        fetchPersonalPendingSubs(),
        getDocs(ownSubsQuery),
        getDocs(ownPeerVotesQuery),
        existingChallenges && existingChallenges.length > 0
          ? Promise.resolve(existingChallenges)
          : fetchChallengesFromFirestore(true),
        fetchMyMasterChallengeRegistrationsFromFirestore(activeUid).catch(
          () => [] as MasterChallengeRegistration[]
        ),
      ]);
    recordFirestoreRequest('fetchPeerReviewQueue');
    let peerQueueDocsRead =
      (personalSnap.docs?.length || 0) +
      (ownSnap.docs?.length || 0) +
      (reviewsSnap.docs?.length || 0);

    const ownSubmissions = (ownSnap.docs || []).map(
      (d) => ({ id: d.id, ...d.data() } as ProofSubmission)
    );
    const allVotes = (reviewsSnap.docs || []).map(
      (d) => d.data() as PeerReviewVote & { submissionId: string; challengeId: string }
    );
    const votedSubIds = new Set(
      allVotes
        .filter((v) => v?.submissionId && selfIds.has(v.reviewerId))
        .map((v) => v.submissionId)
    );

    const { eligibleChallengeIds } = selectEligiblePeerReviewChallengeIds({
      challenges: challengesList,
      ownSubmissions,
      ownVotes: allVotes,
      selfIds,
      challengeIdFilter: challengeId,
    });

    const subMap = new Map<string, ProofSubmission>();
    [...(personalSnap.docs || []), ...(ownSnap.docs || [])].forEach((d) => {
      subMap.set(d.id, { id: d.id, ...d.data() } as ProofSubmission);
    });

    let usedLegacyBroadQuery = false;
    for (const cId of eligibleChallengeIds) {
      if (usedLegacyBroadQuery) break;

      let strictQuerySucceeded = false;
      let strictDocs: any[] = [];

      if (skipMissingIndexes) {
        usedLegacyBroadQuery = true;
        const legacySnap = await getDocs(
          query(
            collection(db!, 'submissions'),
            where('peerReviewEnabled', '==', true),
            limit(80)
          )
        );
        strictDocs = legacySnap.docs || [];
        peerQueueDocsRead += strictDocs.length;
      } else {
        try {
          const strictSnap = await getDocs(
            query(
              collection(db!, 'submissions'),
              where('challengeId', '==', cId),
              where('peerReviewEnabled', '==', true),
              where('status', '==', 'PENDING'),
              limit(40)
            )
          );
          strictQuerySucceeded = true;
          strictDocs = strictSnap.docs || [];
          peerQueueDocsRead += strictDocs.length;
        } catch (err) {
          if (!isMissingIndexError(err)) throw err;
          detectedMissingIndex = true;
          try {
            const perChallengeSnap = await getDocs(
              query(
                collection(db!, 'submissions'),
                where('challengeId', '==', cId),
                where('peerReviewEnabled', '==', true),
                limit(50)
              )
            );
            strictDocs = perChallengeSnap.docs || [];
            peerQueueDocsRead += strictDocs.length;
          } catch (err2) {
            if (!isMissingIndexError(err2)) throw err2;
            detectedMissingIndex = true;
            skipMissingIndexes = true;
            usedLegacyBroadQuery = true;
            const legacySnap = await getDocs(
              query(
                collection(db!, 'submissions'),
                where('peerReviewEnabled', '==', true),
                limit(80)
              )
            );
            strictDocs = legacySnap.docs || [];
            peerQueueDocsRead += strictDocs.length;
          }
        }
      }

      strictDocs.forEach((d) => {
        subMap.set(d.id, { id: d.id, ...d.data() } as ProofSubmission);
      });

      // Preserve >5 extra reviews on active/obligation challenges if fewer than 10 PENDING candidates are unvoted
      if (strictQuerySucceeded) {
        const pendingCandidateCount = strictDocs.filter((d) => {
          const s = { id: d.id, ...d.data() } as ProofSubmission;
          if (isOwnSub(s) || s.peerReviewStatus === 'OVERRIDDEN') return false;
          const alreadyVoted =
            votedSubIds.has(s.id) ||
            (s.peerReviewVotes || []).some((v) => selfIds.has(v.reviewerId));
          return !alreadyVoted;
        }).length;

        if (pendingCandidateCount < 10) {
          try {
            const extraSnap = await getDocs(
              query(
                collection(db!, 'submissions'),
                where('challengeId', '==', cId),
                where('peerReviewEnabled', '==', true),
                where('status', 'in', ['APPROVED', 'REJECTED']),
                limit(25)
              )
            );
            peerQueueDocsRead += extraSnap.docs?.length || 0;
            (extraSnap.docs || []).forEach((d) => {
              subMap.set(d.id, { id: d.id, ...d.data() } as ProofSubmission);
            });
          } catch (extraErr) {
            if (!isMissingIndexError(extraErr)) {
              warnFirestore('fetchPeerReviewQueue extra reviews note', extraErr);
            }
          }
        }
      }
    }

    recordFirestoreReadDocs(peerQueueDocsRead, 'fetchPeerReviewQueue');

    if (!challengeId) {
      await commitSyncCheckpoint(
        'peerQueueItems',
        {
          compositeIndexUnsupported: detectedMissingIndex || skipMissingIndexes,
          ...(detectedMissingIndex ? { lastFullReconcileAt: new Date().toISOString() } : {}),
        },
        { uid: activeUid }
      ).catch(() => {});
    }

    const allSubs = Array.from(subMap.values());
    const challengeMap = new Map<string, Challenge>();
    challengesList.forEach((c) => challengeMap.set(c.id, c));

    const { eligibleToReview, obligations } = filterAndSortPeerReviewCandidates({
      submissions: allSubs,
      ownSubmissions,
      ownVotes: allVotes,
      challenges: challengesList,
      myMasterRegs,
      selfIds,
      selfEmails,
      challengeIdFilter: challengeId,
    });

    // Resolve missing owner names/avatars only for the few eligible items via cached single-doc reads (never a 300-user scan)
    const userById = new Map<string, User>();
    const missingOwnerIds = Array.from(
      new Set(
        eligibleToReview
          .filter(
            (s) =>
              Boolean(s.userId) &&
              (isGenericDisplayName(s.userName, s.userEmail) || !s.userProfileImageUrl)
          )
          .map((s) => s.userId)
      )
    ).slice(0, 10);

    if (missingOwnerIds.length > 0) {
      const ownersMap = await batchGetPublicUsersFromFirestore(missingOwnerIds);
      ownersMap.forEach((u) => {
        if (u.id) userById.set(u.id, u);
        if (u.firebaseUid) userById.set(u.firebaseUid, u);
      });
    }

    const assignments: PeerReviewQueueItem[] = eligibleToReview.map((s) => {
      const isPersonal =
        s.submissionCategory === 'PERSONAL' || (!s.challengeId && s.submissionCategory !== 'CHALLENGE');
      const owner = userById.get(s.userId);
      const resolvedOwnerName = !isGenericDisplayName(s.userName, s.userEmail)
        ? s.userName
        : owner?.fullName && !isGenericDisplayName(owner.fullName, owner.email)
        ? owner.fullName
        : s.userName || owner?.fullName || s.userEmail?.split('@')[0] || 'Movement Member';
      const resolvedOwnerAvatar =
        s.userProfileImageUrl ||
        owner?.profileImageUrl ||
        owner?.avatarUrl ||
        (owner as any)?.photoURL ||
        '';

      return {
        submission: {
          ...s,
          userName: resolvedOwnerName,
          ...(resolvedOwnerAvatar ? { userProfileImageUrl: resolvedOwnerAvatar } : {}),
        },
        challengeTitle: isPersonal
          ? 'Personal Activity'
          : s.challengeTitle || challengeMap.get(s.challengeId || '')?.title || 'Challenge',
        completedReviews: s.peerReviewCompletedCount ?? (s.peerReviewVotes?.length || 0),
        maxReviews: isPersonal ? 1 : 5,
      };
    });

    return { assignments, obligations };
  };

  try {
    if (!challengeId) {
      const res = await cachedFirestoreRead(
        l1CacheKey,
        runFetch,
        FS_USER_DATA_TTL_MS,
        null
      );
      await Promise.all([
        setCachedCategory('peerQueueItems', res.assignments, { uid: activeUid }),
        setCachedCategory('peerObligations', res.obligations || {}, { uid: activeUid }),
      ]).catch(() => {});
      return res;
    }
    return await runFetch();
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'fetchPeerReviewQueueFromFirestore');
    }
    console.warn('[Firestore] fetchPeerReviewQueue error:', err);
    if (!challengeId) {
      const [staleCached, staleObligations] = await Promise.all([
        getCachedCategory<PeerReviewQueueItem[]>('peerQueueItems', {
          uid: activeUid,
          allowExpired: true,
        }).catch(() => null),
        getCachedCategory<Record<string, { completed: number; required: number; challengeTitle: string }>>(
          'peerObligations',
          {
            uid: activeUid,
            allowExpired: true,
          }
        ).catch(() => null),
      ]);
      if (staleCached && Array.isArray(staleCached.data)) {
        return {
          assignments: staleCached.data,
          obligations: staleObligations?.data || {},
          degraded: true,
        };
      }
    }
    return { assignments: [], obligations: {}, degraded: true };
  }
  };

  if (bypassCache) {
    return executeOuter();
  }
  const outerPromise = executeOuter().finally(() => {
    fsInFlightCache.delete(flightKey);
  });
  fsInFlightCache.set(flightKey, outerPromise);
  return outerPromise;
}

export async function submitPeerReviewInFirestore(
  submissionId: string,
  decision: PeerReviewDecision,
  reviewerUser: User,
  comment?: string
): Promise<{
  submission: ProofSubmission;
  reviewerObligationCount: number;
  releasedCount: number;
  message: string;
}> {
  if (!db || !submissionId || !reviewerUser?.id) {
    throw new Error('Authentication and submission ID are required.');
  }
  if (auth && !auth.currentUser) {
    throw new Error('Your login session expired or is still initializing. Please sign in again to submit your review.');
  }

  const reviewerUid = auth?.currentUser?.uid || reviewerUser.id;
  const reviewerIds = new Set([reviewerUid, reviewerUser.id, reviewerUser.firebaseUid].filter(Boolean) as string[]);
  const reviewerEmailClean = (reviewerUser.email || auth?.currentUser?.email || '').toLowerCase().trim();
  const reviewerDisplayName =
    reviewerUser.fullName?.trim() ||
    reviewerEmailClean.split('@')[0] ||
    'Member';
  const reviewerAvatar =
    reviewerUser.profileImageUrl ||
    reviewerUser.avatarUrl ||
    (reviewerUser as any).photoURL ||
    '';

  const targetPreSnap = await getDoc(doc(db, 'submissions', submissionId));
  let peerReviewReads = targetPreSnap.exists() ? 1 : 0;
  if (!targetPreSnap.exists()) {
    recordFirestoreReadOrigin('peerReviewSubmit_reads', peerReviewReads, true);
    throw new Error('Submission not found.');
  }
  const targetPreData = { id: targetPreSnap.id, ...targetPreSnap.data() } as ProofSubmission;
  const isPersonalSub =
    targetPreData.submissionCategory === 'PERSONAL' ||
    (!targetPreData.challengeId && targetPreData.submissionCategory !== 'CHALLENGE');
  const challengeId = isPersonalSub ? '' : targetPreData.challengeId || '';

  let reviewerMasterGroupId: string | null = null;
  let masterContainerId = getSubmissionMasterContainerId(targetPreData);
  let isMasterScopeSub = Boolean(masterContainerId) || targetPreData.isMasterChallenge === true;

  if (!isPersonalSub && challengeId) {
    const chSnap = await getDoc(doc(db, 'challenges', challengeId)).catch(() => null);
    if (chSnap?.exists()) {
      peerReviewReads += 1;
      const chData = { id: chSnap.id, ...chSnap.data() } as Challenge;
      if (chData.peerReviewEnabled !== true) {
        recordFirestoreReadOrigin('peerReviewSubmit_reads', peerReviewReads, true);
        throw new Error('Peer review has been switched to Admin Review mode for this challenge.');
      }
      if (isAnyMasterScopeChallenge(chData)) {
        isMasterScopeSub = true;
        masterContainerId = masterContainerId || getMasterContainerId(chData) || challengeId;
      }
    }
    if (isMasterScopeSub) {
      const regKeyId = masterContainerId || challengeId;
      const regSnap = await getDoc(
        doc(db, 'masterChallengeRegistrations', `${regKeyId}_${reviewerUid}`)
      ).catch(() => null);
      if (!regSnap?.exists()) {
        recordFirestoreReadOrigin('peerReviewSubmit_reads', peerReviewReads, true);
        throw new Error(
          'You must register with a Secret Group ID for this Master Challenge before reviewing submissions.'
        );
      }
      peerReviewReads += 1;
      reviewerMasterGroupId = String(regSnap.data()?.groupRecordId || '');
      if (
        !reviewerMasterGroupId ||
        !targetPreData.masterGroupId ||
        reviewerMasterGroupId === targetPreData.masterGroupId
      ) {
        recordFirestoreReadOrigin('peerReviewSubmit_reads', peerReviewReads, true);
        throw new Error('You cannot review submissions from members of your own group.');
      }
    }
  }

  const [submitterVotesSnap, reviewerVotesSnap, reviewerOwnSubsSnap, settings] = await Promise.all([
    !isPersonalSub && challengeId
      ? getDocs(
          query(
            collection(db, 'peerReviews'),
            where('challengeId', '==', challengeId),
            where('reviewerId', '==', targetPreData.userId),
            limit(100)
          )
        ).catch(() => ({ docs: [] }))
      : Promise.resolve({ docs: [] }),
    !isPersonalSub && challengeId
      ? getDocs(
          query(
            collection(db, 'peerReviews'),
            where('challengeId', '==', challengeId),
            where('reviewerId', '==', reviewerUid),
            limit(100)
          )
        ).catch(() => ({ docs: [] }))
      : Promise.resolve({ docs: [] }),
    !isPersonalSub && challengeId
      ? getDocs(
          query(
            collection(db, 'submissions'),
            where('challengeId', '==', challengeId),
            where('userId', '==', reviewerUid),
            limit(50)
          )
        ).catch(() => ({ docs: [] }))
      : Promise.resolve({ docs: [] }),
    fetchImpactSettingsFromFirestore(),
  ]);
  peerReviewReads +=
    (submitterVotesSnap.docs?.length || 0) +
    (reviewerVotesSnap.docs?.length || 0) +
    (reviewerOwnSubsSnap.docs?.length || 0) +
    4;
  recordFirestoreReadOrigin('peerReviewSubmit_reads', peerReviewReads, true);

  const co2eMinPerBag = settings.co2eMinGramsPerBag;
  const co2eMaxPerBag = settings.co2eMaxGramsPerBag;
  const personalDefaultPoints = settings.pointsPerApprovedAction || 10;

  const voteDocId = `${submissionId}_${reviewerUid}`;
  const reviewerPriorVoteCount = reviewerVotesSnap.docs.filter((d) => d.id !== voteDocId).length;
  const reviewerNewObligationCount = !isPersonalSub ? reviewerPriorVoteCount + 1 : 0;
  const submitterObligationCount = !isPersonalSub ? submitterVotesSnap.docs.length : 0;
  const reviewerOwnHeldSubIds = !isPersonalSub
    ? reviewerOwnSubsSnap.docs
        .map((d) => ({ id: d.id, ...d.data() } as ProofSubmission))
        .filter((s) => s.pointsEntitlementStatus === 'PENDING_OBLIGATION' && (s.peerReviewCompletedCount || 0) >= 4)
        .map((s) => s.id)
    : [];

  const peerTxResult = await runTransaction(db, async (transaction) => {
    let updatedTargetSub!: ProofSubmission;
    let releasedCount = 0;
    const releasedNotifications: Array<{ title: string; message: string; points: number }> = [];
    let submitterNotif: {
      title: string;
      message: string;
      type: AppNotification['type'];
      linkTab: string;
      actionLabel: string;
      reviewers: Array<{ id?: string; name: string; profileImageUrl?: string; decision?: string }>;
    } | null = null;
    const subRef = doc(db, 'submissions', submissionId);
    const voteRef = doc(db, 'peerReviews', voteDocId);
    const submitterUserRef = doc(db, 'users', targetPreData.userId);
    const reviewerUserRef = doc(db, 'users', reviewerUid);

    const [subSnap, voteSnap, submitterUserSnap, reviewerUserSnap] = await Promise.all([
      transaction.get(subRef),
      transaction.get(voteRef),
      transaction.get(submitterUserRef),
      transaction.get(reviewerUserRef),
    ]);

    const heldSnaps = await Promise.all(
      reviewerOwnHeldSubIds.map((id) => transaction.get(doc(db, 'submissions', id)))
    );

    if (!subSnap.exists()) throw new Error('Submission not found.');
    const currentSub = { id: subSnap.id, ...subSnap.data() } as ProofSubmission;
    const txIsPersonal =
      currentSub.submissionCategory === 'PERSONAL' ||
      (!currentSub.challengeId && currentSub.submissionCategory !== 'CHALLENGE');

    const subEmailClean = (currentSub.userEmail || '').toLowerCase().trim();
    if (
      reviewerIds.has(currentSub.userId) ||
      (reviewerEmailClean && subEmailClean && reviewerEmailClean === subEmailClean)
    ) {
      throw new Error('You cannot review your own submission.');
    }
    if (!txIsPersonal && !currentSub.peerReviewEnabled) {
      throw new Error('Peer review is not enabled for this challenge.');
    }
    if (
      !txIsPersonal &&
      (isMasterScopeSub || currentSub.isMasterChallenge === true || Boolean(currentSub.masterContainerId)) &&
      (!reviewerMasterGroupId || !currentSub.masterGroupId || reviewerMasterGroupId === currentSub.masterGroupId)
    ) {
      throw new Error('You cannot review submissions from members of your own group.');
    }
    if (currentSub.peerReviewStatus === 'OVERRIDDEN') {
      throw new Error('This submission was already finalized by an administrator override.');
    }
    if (voteSnap.exists() || (currentSub.peerReviewVotes || []).some((v) => reviewerIds.has(v.reviewerId))) {
      throw new Error('You have already reviewed this submission.');
    }
    const currentVotes = [...(currentSub.peerReviewVotes || [])];
    if (txIsPersonal) {
      if (currentSub.status !== 'PENDING' || currentVotes.length >= 1) {
        throw new Error('This personal activity submission has already been reviewed.');
      }
    }
    // Challenge submissions can accept > 5 peer reviews (all extra reviews remain eligible and scored proportionally)

    const nowIso = new Date().toISOString();
    const trimmedComment = comment ? comment.trim() : '';
    const newVote: PeerReviewVote = stripUndefinedFields({
      id: voteDocId,
      submissionId,
      challengeId: txIsPersonal ? 'PERSONAL' : challengeId,
      reviewerId: reviewerUid,
      reviewerName: reviewerDisplayName,
      ...(reviewerAvatar ? { reviewerProfileImageUrl: reviewerAvatar } : {}),
      decision,
      ...(trimmedComment ? { comment: trimmedComment } : {}),
      createdAt: nowIso,
    }) as PeerReviewVote;

    const nextVotes = [...currentVotes, newVote];
    const completedCount = nextVotes.length;
    const approvalCount = nextVotes.filter((v) => v.decision === 'APPROVE').length;
    const rejectionCount = nextVotes.filter((v) => v.decision === 'REJECT').length;
    const editSuffix = Number(currentSub.editCount || 0) > 0 ? `_e${Number(currentSub.editCount || 0)}` : '';

    const reviewersList = nextVotes.map((v) => ({
      id: v.reviewerId,
      name: v.reviewerName || 'Member',
      ...(v.reviewerProfileImageUrl ? { profileImageUrl: v.reviewerProfileImageUrl } : {}),
      decision: v.decision,
    }));
    const reviewerNamesFormatted = (() => {
      const names = reviewersList.map((r) => r.name).filter(Boolean);
      if (names.length <= 1) return names[0] || reviewerDisplayName;
      if (names.length === 2) return `${names[0]} and ${names[1]}`;
      return `${names.slice(0, 2).join(', ')} and ${names.length - 2} other${names.length - 2 > 1 ? 's' : ''}`;
    })();

    let calculatedPeerPoints: number | undefined =
      typeof currentSub.calculatedPeerPoints === 'number' && !Number.isNaN(currentSub.calculatedPeerPoints)
        ? currentSub.calculatedPeerPoints
        : undefined;
    let nextStatus = currentSub.status;
    let nextPeerStatus = currentSub.peerReviewStatus || 'PENDING_REVIEWS';
    let nextEntitlementStatus = currentSub.pointsEntitlementStatus || 'NONE';
    const prevCreditedPoints = Number(currentSub.creditedPoints || 0);
    let nextCreditedPoints = prevCreditedPoints;
    let nextActionCredited = Number(currentSub.actionCredited || 0);
    let nextBagsCredited = Number(currentSub.bagsCountCredited || 0);
    let nextReusableCredited = Number(currentSub.reusableUsesCredited || 0);
    let nextCo2MinCredited = Number(currentSub.co2eMinCredited || 0);
    let nextCo2MaxCredited = Number(currentSub.co2eMaxCredited || 0);
    let nextBagsAvoided = currentSub.bagsAvoided;
    let nextCo2eGramsMin = currentSub.co2eGramsMin;
    let nextCo2eGramsMax = currentSub.co2eGramsMax;

    if (txIsPersonal) {
      // Personal Activity Submissions finalize upon at least 1 peer review & update user points immediately
      const isApproved = decision === 'APPROVE';
      const earnedPoints = isApproved ? personalDefaultPoints : 0;
      calculatedPeerPoints = earnedPoints;

      const targetBags = calculateBagsAvoidedForSubmission(isApproved);
      const targetReusable = isApproved && currentSub.actionType === 'USED_REUSABLE_BAG' ? 1 : 0;
      const targetActions = isApproved ? 1 : 0;
      const targetCo2Min = targetBags * co2eMinPerBag;
      const targetCo2Max = targetBags * co2eMaxPerBag;

      const pointsDelta = Number((earnedPoints - nextCreditedPoints).toFixed(2));
      const actionDelta = targetActions - nextActionCredited;
      const bagsDelta = targetBags - nextBagsCredited;
      const reusableDelta = targetReusable - nextReusableCredited;
      const co2MinDelta = targetCo2Min - nextCo2MinCredited;
      const co2MaxDelta = targetCo2Max - nextCo2MaxCredited;

      nextStatus = isApproved ? 'APPROVED' : 'REJECTED';
      nextPeerStatus = 'FINALIZED';
      nextEntitlementStatus = isApproved ? 'CREDITED' : 'NONE';
      nextCreditedPoints = earnedPoints;
      nextActionCredited = targetActions;
      nextBagsCredited = targetBags;
      nextReusableCredited = targetReusable;
      nextCo2MinCredited = targetCo2Min;
      nextCo2MaxCredited = targetCo2Max;
      nextBagsAvoided = targetBags;
      nextCo2eGramsMin = targetCo2Min;
      nextCo2eGramsMax = targetCo2Max;

      if (
        submitterUserSnap.exists() &&
        (pointsDelta !== 0 || actionDelta !== 0 || bagsDelta !== 0 || co2MinDelta !== 0 || co2MaxDelta !== 0)
      ) {
        const u = submitterUserSnap.data() as User;
        const prevBal = Number(u.verifiedPoints) || 0;
        const nextBal = Math.max(0, Number((prevBal + pointsDelta).toFixed(2)));
        transaction.update(submitterUserRef, {
          verifiedPoints: nextBal,
          verifiedActionsCount: Math.max(0, (Number(u.verifiedActionsCount) || 0) + actionDelta),
          verifiedReusableBagUses: Math.max(0, (Number(u.verifiedReusableBagUses) || 0) + reusableDelta),
          verifiedBagsAvoided: Math.max(0, (Number(u.verifiedBagsAvoided) || 0) + bagsDelta),
          verifiedCo2eAvoidedGramsMin: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMin) || 0) + co2MinDelta),
          verifiedCo2eAvoidedGramsMax: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMax) || 0) + co2MaxDelta),
          lastPeerCreditedSubmissionId: submissionId,
        });

        if (pointsDelta !== 0) {
          const txId = `tx_peer_${submissionId}${editSuffix}_1`.slice(0, 128);
          transaction.set(
            doc(db, 'pointsLedger', txId),
            stripUndefinedFields({
              id: txId,
              userId: currentSub.userId,
              submissionId,
              type: 'AWARD',
              pointsDelta,
              balanceBefore: prevBal,
              balanceAfter: nextBal,
              reason: `Personal activity approved via peer review by ${reviewerDisplayName}`,
              actorId: reviewerUid,
              actorEmail: reviewerUser.email,
              createdAt: nowIso,
            } satisfies PointsTransaction)
          );
        }
      }

      submitterNotif = isApproved
        ? {
            title: 'Personal Proof Approved by Peer! 🎉',
            message: `${reviewerDisplayName} reviewed and approved your submission (+${earnedPoints} pts awarded, ${targetBags} bags avoided).`,
            type: 'POINTS_AWARDED',
            linkTab: 'rank',
            actionLabel: 'View Standings',
            reviewers: reviewersList,
          }
        : {
            title: 'Personal Submission Reviewed ⚠️',
            message: `${reviewerDisplayName} reviewed your submission and did not approve it.${trimmedComment ? ` Note: ${trimmedComment}` : ''}`,
            type: 'ACTION_REJECTED',
            linkTab: 'proof',
            actionLabel: 'View Submissions',
            reviewers: reviewersList,
          };
    } else if (completedCount >= 4) {
      const originalPoints = Number(currentSub.originalChallengePoints || 15);
      calculatedPeerPoints = Number(((approvalCount / completedCount) * originalPoints).toFixed(2));

      if (submitterObligationCount >= 5) {
        const targetBags = calculateBagsAvoidedForSubmission(calculatedPeerPoints > 0);
        const targetReusable = calculatedPeerPoints > 0 && currentSub.actionType === 'USED_REUSABLE_BAG' ? 1 : 0;
        const targetActions = calculatedPeerPoints > 0 ? 1 : 0;
        const targetCo2Min = targetBags * co2eMinPerBag;
        const targetCo2Max = targetBags * co2eMaxPerBag;

        const pointsDelta = Number((calculatedPeerPoints - nextCreditedPoints).toFixed(2));
        const actionDelta = targetActions - nextActionCredited;
        const bagsDelta = targetBags - nextBagsCredited;
        const reusableDelta = targetReusable - nextReusableCredited;
        const co2MinDelta = targetCo2Min - nextCo2MinCredited;
        const co2MaxDelta = targetCo2Max - nextCo2MaxCredited;

        nextStatus = calculatedPeerPoints > 0 ? 'APPROVED' : 'REJECTED';
        nextPeerStatus = completedCount >= 5 ? 'FINALIZED' : 'INITIAL_CALCULATED';
        nextEntitlementStatus = calculatedPeerPoints > 0 ? 'CREDITED' : 'NONE';
        nextCreditedPoints = calculatedPeerPoints;
        nextActionCredited = targetActions;
        nextBagsCredited = targetBags;
        nextReusableCredited = targetReusable;
        nextCo2MinCredited = targetCo2Min;
        nextCo2MaxCredited = targetCo2Max;
        nextBagsAvoided = targetBags;
        nextCo2eGramsMin = targetCo2Min;
        nextCo2eGramsMax = targetCo2Max;

        if (
          submitterUserSnap.exists() &&
          (pointsDelta !== 0 || actionDelta !== 0 || bagsDelta !== 0 || co2MinDelta !== 0 || co2MaxDelta !== 0)
        ) {
          const u = submitterUserSnap.data() as User;
          const prevBal = Number(u.verifiedPoints) || 0;
          const nextBal = Math.max(0, Number((prevBal + pointsDelta).toFixed(2)));
          transaction.update(submitterUserRef, {
            verifiedPoints: nextBal,
            verifiedActionsCount: Math.max(0, (Number(u.verifiedActionsCount) || 0) + actionDelta),
            verifiedReusableBagUses: Math.max(0, (Number(u.verifiedReusableBagUses) || 0) + reusableDelta),
            verifiedBagsAvoided: Math.max(0, (Number(u.verifiedBagsAvoided) || 0) + bagsDelta),
            verifiedCo2eAvoidedGramsMin: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMin) || 0) + co2MinDelta),
            verifiedCo2eAvoidedGramsMax: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMax) || 0) + co2MaxDelta),
            lastPeerCreditedSubmissionId: submissionId,
          });

          if (pointsDelta !== 0) {
            const txId = `tx_peer_${submissionId}${editSuffix}_${completedCount}`.slice(0, 128);
            transaction.set(
              doc(db, 'pointsLedger', txId),
              stripUndefinedFields({
                id: txId,
                userId: currentSub.userId,
                submissionId,
                ...(challengeId ? { challengeId } : {}),
                type: prevCreditedPoints > 0 ? 'ADJUSTMENT' : 'AWARD',
                pointsDelta,
                balanceBefore: prevBal,
                balanceAfter: nextBal,
                reason: `Peer review score (${approvalCount}/${completedCount} approvals × ${originalPoints} pts)`,
                actorId: reviewerUid,
                actorEmail: reviewerUser.email,
                createdAt: nowIso,
              } satisfies PointsTransaction)
            );
          }

          submitterNotif = {
            title: completedCount >= 5 && prevCreditedPoints > 0 ? 'Peer Review Score Updated' : 'Challenge Points Awarded! 🎉',
            message:
              completedCount >= 5 && prevCreditedPoints > 0
                ? `${reviewerDisplayName} (with ${reviewerNamesFormatted}) reviewed your submission (${approvalCount}/${completedCount} approvals), adjusting your score to ${calculatedPeerPoints} pts.`
                : `${reviewerNamesFormatted} reviewed your challenge submission (${approvalCount}/${completedCount} approvals) and earned ${calculatedPeerPoints} points!`,
            type: 'POINTS_AWARDED',
            linkTab: 'rank',
            actionLabel: 'View Standings',
            reviewers: reviewersList,
          };
        }
      } else {
        nextPeerStatus = 'AWAITING_OBLIGATION';
        nextEntitlementStatus = 'PENDING_OBLIGATION';
        submitterNotif = {
          title: 'Peer Reviews Complete — Action Needed',
          message: `${reviewerNamesFormatted} reviewed your submission (${approvalCount}/${completedCount} approvals, ${calculatedPeerPoints} pts). Complete ${5 - submitterObligationCount} more peer review(s) to unlock your points!`,
          type: 'PEER_REVIEW_OBLIGATION',
          linkTab: 'challenges',
          actionLabel: 'View Peer Reviews',
          reviewers: reviewersList,
        };
      }
    }

    const subUpdatePayload = stripUndefinedFields({
      status: nextStatus,
      peerReviewVotes: nextVotes,
      peerReviewCompletedCount: completedCount,
      peerReviewApprovalCount: approvalCount,
      peerReviewRejectionCount: rejectionCount,
      ...(calculatedPeerPoints !== undefined ? { calculatedPeerPoints } : {}),
      peerReviewStatus: nextPeerStatus,
      pointsEntitlementStatus: nextEntitlementStatus,
      creditedPoints: nextCreditedPoints,
      currentPointsEntitlement: calculatedPeerPoints ?? 0,
      pointsAwarded: nextCreditedPoints,
      ...(nextBagsAvoided !== undefined ? { bagsAvoided: nextBagsAvoided } : {}),
      ...(nextCo2eGramsMin !== undefined ? { co2eGramsMin: nextCo2eGramsMin } : {}),
      ...(nextCo2eGramsMax !== undefined ? { co2eGramsMax: nextCo2eGramsMax } : {}),
      actionCredited: nextActionCredited,
      bagsCountCredited: nextBagsCredited,
      reusableUsesCredited: nextReusableCredited,
      co2eMinCredited: nextCo2MinCredited,
      co2eMaxCredited: nextCo2MaxCredited,
    }) as Partial<ProofSubmission>;

    updatedTargetSub = { ...currentSub, ...subUpdatePayload };

    transaction.set(voteRef, newVote);
    transaction.update(subRef, subUpdatePayload as Record<string, any>);

    if (!txIsPersonal && reviewerNewObligationCount >= 5 && heldSnaps.length > 0 && reviewerUserSnap.exists()) {
      const rUser = reviewerUserSnap.data() as User;
      let runningBal = Number(rUser.verifiedPoints) || 0;
      let runningActions = Number(rUser.verifiedActionsCount) || 0;
      let runningReusable = Number(rUser.verifiedReusableBagUses) || 0;
      let runningBags = Number(rUser.verifiedBagsAvoided) || 0;
      let runningCo2Min = Number(rUser.verifiedCo2eAvoidedGramsMin) || 0;
      let runningCo2Max = Number(rUser.verifiedCo2eAvoidedGramsMax) || 0;
      let lastReleasedSubId = '';

      for (const hSnap of heldSnaps) {
        if (!hSnap.exists()) continue;
        const heldSub = { id: hSnap.id, ...hSnap.data() } as ProofSubmission;
        if (heldSub.pointsEntitlementStatus !== 'PENDING_OBLIGATION') continue;
        if (heldSub.peerReviewStatus === 'OVERRIDDEN') continue;

        const earned = Number(heldSub.calculatedPeerPoints || 0);
        const alreadyCredited = Number(heldSub.creditedPoints || 0);
        const delta = Number((earned - alreadyCredited).toFixed(2));
        const tBags = calculateBagsAvoidedForSubmission(earned > 0);
        const tReusable = earned > 0 && heldSub.actionType === 'USED_REUSABLE_BAG' ? 1 : 0;
        const tActions = earned > 0 ? 1 : 0;
        const tCo2Min = tBags * co2eMinPerBag;
        const tCo2Max = tBags * co2eMaxPerBag;

        const prevBal = runningBal;
        runningBal = Math.max(0, Number((runningBal + delta).toFixed(2)));
        runningActions += tActions - (heldSub.actionCredited || 0);
        runningReusable += tReusable - (heldSub.reusableUsesCredited || 0);
        runningBags += tBags - (heldSub.bagsCountCredited || 0);
        runningCo2Min += tCo2Min - (heldSub.co2eMinCredited || 0);
        runningCo2Max += tCo2Max - (heldSub.co2eMaxCredited || 0);

        transaction.update(
          hSnap.ref,
          stripUndefinedFields({
            status: earned > 0 ? 'APPROVED' : 'REJECTED',
            peerReviewStatus: (heldSub.peerReviewCompletedCount || 0) >= 5 ? 'FINALIZED' : 'INITIAL_CALCULATED',
            pointsEntitlementStatus: earned > 0 ? 'CREDITED' : 'NONE',
            creditedPoints: earned,
            currentPointsEntitlement: earned,
            pointsAwarded: earned,
            bagsAvoided: tBags,
            co2eGramsMin: tCo2Min,
            co2eGramsMax: tCo2Max,
            actionCredited: tActions,
            bagsCountCredited: tBags,
            reusableUsesCredited: tReusable,
            co2eMinCredited: tCo2Min,
            co2eMaxCredited: tCo2Max,
          })
        );

        if (delta !== 0) {
          const heldEditSuffix = Number(heldSub.editCount || 0) > 0 ? `_e${Number(heldSub.editCount || 0)}` : '';
          const txId = `tx_release_${heldSub.id}${heldEditSuffix}`.slice(0, 128);
          transaction.set(
            doc(db, 'pointsLedger', txId),
            stripUndefinedFields({
              id: txId,
              userId: reviewerUid,
              submissionId: heldSub.id,
              ...(challengeId ? { challengeId } : {}),
              type: 'AWARD',
              pointsDelta: delta,
              balanceBefore: prevBal,
              balanceAfter: runningBal,
              reason: 'Peer review participation requirement (5 reviews) fulfilled; points released.',
              actorId: reviewerUid,
              actorEmail: reviewerUser.email,
              createdAt: nowIso,
            } satisfies PointsTransaction)
          );
        }

        lastReleasedSubId = heldSub.id;
        releasedCount += 1;
        releasedNotifications.push({
          title: 'Challenge Points Unlocked! 🎉',
          message: `You completed 5 peer reviews and unlocked +${earned} points from your challenge submission!`,
          points: earned,
        });
      }

      if (releasedCount > 0) {
        transaction.update(reviewerUserRef, {
          verifiedPoints: runningBal,
          verifiedActionsCount: Math.max(0, runningActions),
          verifiedReusableBagUses: Math.max(0, runningReusable),
          verifiedBagsAvoided: Math.max(0, runningBags),
          verifiedCo2eAvoidedGramsMin: Math.max(0, runningCo2Min),
          verifiedCo2eAvoidedGramsMax: Math.max(0, runningCo2Max),
          lastReleasedSubmissionId: lastReleasedSubId,
        });
      }
    }

    return {
      updatedTargetSub,
      releasedCount,
      releasedNotifications,
      submitterNotif,
      txIsPersonal,
    };
  });

  const {
    updatedTargetSub,
    releasedCount,
    releasedNotifications,
    submitterNotif,
    txIsPersonal,
  } = peerTxResult;

  recordFirestoreWriteOrigin('peerReviewTransaction', 2 + releasedCount);

  if (submitterNotif) {
    await createNotificationInFirestore({
      id: `notif_${targetPreData.userId}_pr_${submissionId}_${updatedTargetSub.peerReviewCompletedCount}`,
      userId: targetPreData.userId,
      title: submitterNotif.title,
      message: submitterNotif.message,
      type: submitterNotif.type,
      read: false,
      createdAt: new Date().toISOString(),
      linkTab: submitterNotif.linkTab,
      actionLabel: submitterNotif.actionLabel,
      metadata: {
        submissionId,
        reviewerId: reviewerUid,
        reviewerName: reviewerDisplayName,
        ...(reviewerAvatar ? { reviewerProfileImageUrl: reviewerAvatar } : {}),
        reviewers: submitterNotif.reviewers,
      },
    });
  }

  for (let i = 0; i < releasedNotifications.length; i++) {
    const rn = releasedNotifications[i];
    await createNotificationInFirestore({
      id: `notif_${reviewerUid}_rel_${challengeId}_${Date.now()}_${i}`,
      userId: reviewerUid,
      title: rn.title,
      message: rn.message,
      type: 'POINTS_AWARDED',
      read: false,
      createdAt: new Date().toISOString(),
      linkTab: 'rank',
      actionLabel: 'Check Standings',
      metadata: { challengeId },
    });
  }

  if (updatedTargetSub?.userId) {
    await patchUserSubmissionInLocalCache(updatedTargetSub.userId, updatedTargetSub).catch(() => {});
  }
  fsValueCache.delete(`peerReviewQueue_${reviewerUid}`);
  fsValueCache.delete('leaderboard');
  await Promise.all([
    markCategoryStale('userSubmissions', { uid: updatedTargetSub?.userId }),
    markCategoryStale('peerQueueItems', { uid: reviewerUid }),
    markCategoryStale('rankings'),
    markCategoryStale('registeredUsers'),
  ]).catch(() => {});

  return {
    submission: updatedTargetSub,
    reviewerObligationCount: reviewerNewObligationCount,
    releasedCount,
    message: txIsPersonal
      ? `Personal activity peer review recorded (${decision === 'APPROVE' ? `approved +${personalDefaultPoints} pts` : 'not approved'}).`
      : releasedCount > 0
      ? `Review recorded! You reached 5 reviews and unlocked your held challenge points.`
      : reviewerNewObligationCount > 5
      ? `Extra peer review recorded (${reviewerNewObligationCount} completed in this challenge — earns badge & community credit!).`
      : `Peer review submitted (${reviewerNewObligationCount}/5 completed in this challenge).`,
  };
}

export async function editSubmissionInFirestore(
  submissionId: string,
  updates: {
    actionType?: ProofSubmission['actionType'];
    description: string;
    evidenceUrl?: string;
    proofImageUrl?: string;
    videoUrl?: string;
    mediaType?: 'image' | 'video';
    cloudinaryPublicId?: string;
  },
  ownerUser: User
): Promise<{ submission: ProofSubmission; reversedPoints: number; message: string }> {
  if (!db || !submissionId || !ownerUser?.id) {
    throw new Error('Authentication and submission ID are required.');
  }

  const nowIso = new Date().toISOString();
  const subRef = doc(db, 'submissions', submissionId);
  const ownerUid = auth?.currentUser?.uid || ownerUser.id;
  const userRef = doc(db, 'users', ownerUid);

  const txRes = await runTransaction(db, async (transaction) => {
    const [subSnap, userSnap] = await Promise.all([
      transaction.get(subRef),
      transaction.get(userRef),
    ]);
    if (!subSnap.exists()) throw new Error('Submission not found.');
    const currentSub = { id: subSnap.id, ...subSnap.data() } as ProofSubmission;

    const ownerIds = new Set([ownerUid, ownerUser.id, ownerUser.firebaseUid].filter(Boolean));
    if (!ownerIds.has(currentSub.userId)) {
      throw new Error('Forbidden. You can only edit your own submissions.');
    }

    const prevCredited = Number(
      currentSub.creditedPoints ??
        (currentSub.status === 'APPROVED' ? currentSub.pointsAwarded || 0 : 0)
    );
    const prevActions = Number(currentSub.actionCredited ?? (currentSub.status === 'APPROVED' ? 1 : 0));
    const prevBags = Number(currentSub.bagsCountCredited ?? (currentSub.status === 'APPROVED' ? currentSub.bagsAvoided || 0 : 0));
    const prevReusable = Number(
      currentSub.reusableUsesCredited ??
        (currentSub.status === 'APPROVED' && currentSub.actionType === 'USED_REUSABLE_BAG' ? 1 : 0)
    );
    const prevCo2Min = Number(currentSub.co2eMinCredited ?? (currentSub.status === 'APPROVED' ? currentSub.co2eGramsMin || 0 : 0));
    const prevCo2Max = Number(currentSub.co2eMaxCredited ?? (currentSub.status === 'APPROVED' ? currentSub.co2eGramsMax || 0 : 0));

    const editRecord = stripUndefinedFields({
      editedAt: nowIso,
      editorId: ownerUid,
      previousDescription: currentSub.description,
      previousActionType: currentSub.actionType,
      previousEvidenceUrl: currentSub.evidenceUrl,
      previousProofImageUrl: currentSub.proofImageUrl,
      previousVideoUrl: currentSub.videoUrl,
      previousMediaType: currentSub.mediaType,
      previousStatus: currentSub.status,
      previousPoints: prevCredited,
      resetReviewsCount: currentSub.peerReviewCompletedCount || 0,
      note: 'Edited by submitter; prior reviews and awarded points reset for re-verification.',
    });

    const isPersonal =
      currentSub.submissionCategory === 'PERSONAL' ||
      (!currentSub.challengeId && currentSub.submissionCategory !== 'CHALLENGE');
    const isPeer = isPersonal || currentSub.peerReviewEnabled === true;

    const nextMediaType = updates.mediaType || currentSub.mediaType || 'image';
    const nextEvidenceUrl = updates.evidenceUrl || currentSub.evidenceUrl;

    const nextSubPayload = stripUndefinedFields({
      actionType: updates.actionType || currentSub.actionType,
      description: updates.description.trim(),
      evidenceUrl: nextEvidenceUrl,
      mediaType: nextMediaType,
      proofImageUrl:
        nextMediaType === 'image' ? updates.proofImageUrl || nextEvidenceUrl : undefined,
      videoUrl: nextMediaType === 'video' ? updates.videoUrl || nextEvidenceUrl : undefined,
      cloudinaryPublicId: updates.cloudinaryPublicId ?? currentSub.cloudinaryPublicId,
      status: 'PENDING',
      reviewedBy: undefined,
      reviewerEmail: undefined,
      reviewedAt: undefined,
      reviewNote: undefined,
      peerReviewEnabled: isPeer,
      peerReviewStatus: isPeer ? 'PENDING_REVIEWS' : 'NOT_APPLICABLE',
      peerReviewVotes: [],
      peerReviewCompletedCount: 0,
      peerReviewApprovalCount: 0,
      peerReviewRejectionCount: 0,
      calculatedPeerPoints: 0,
      peerReviewFallbackApplied: false,
      pointsEntitlementStatus: 'NONE',
      creditedPoints: 0,
      currentPointsEntitlement: 0,
      pointsAwarded: 0,
      bagsAvoided: 0,
      co2eGramsMin: 0,
      co2eGramsMax: 0,
      actionCredited: 0,
      bagsCountCredited: 0,
      reusableUsesCredited: 0,
      co2eMinCredited: 0,
      co2eMaxCredited: 0,
      deductedPoints:
        prevCredited > 0
          ? Number(((currentSub.deductedPoints || 0) + prevCredited).toFixed(2))
          : currentSub.deductedPoints || 0,
      editedAt: nowIso,
      lastSubmittedAt: nowIso,
      editCount: (currentSub.editCount || 0) + 1,
      editHistory: [...(currentSub.editHistory || []), editRecord],
    });

    transaction.update(subRef, stripOversizedDataUrls(nextSubPayload));

    if (userSnap.exists() && (prevCredited > 0 || prevActions > 0)) {
      const u = userSnap.data() as User;
      const prevBal = Number(u.verifiedPoints) || 0;
      const nextBal = Math.max(0, Number((prevBal - prevCredited).toFixed(2)));
      transaction.update(userRef, {
        verifiedPoints: nextBal,
        verifiedActionsCount: Math.max(0, (Number(u.verifiedActionsCount) || 0) - prevActions),
        verifiedReusableBagUses: Math.max(0, (Number(u.verifiedReusableBagUses) || 0) - prevReusable),
        verifiedBagsAvoided: Math.max(0, (Number(u.verifiedBagsAvoided) || 0) - prevBags),
        verifiedCo2eAvoidedGramsMin: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMin) || 0) - prevCo2Min),
        verifiedCo2eAvoidedGramsMax: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMax) || 0) - prevCo2Max),
        lastEditedSubmissionId: submissionId,
      });
      if (prevCredited > 0) {
        const txId = `tx_edit_rev_${submissionId}_${Date.now()}`;
        transaction.set(
          doc(db, 'pointsLedger', txId),
          stripUndefinedFields({
            id: txId,
            userId: currentSub.userId,
            submissionId,
            ...(currentSub.challengeId ? { challengeId: currentSub.challengeId } : {}),
            type: 'REVERSAL',
            pointsDelta: Number((-prevCredited).toFixed(2)),
            balanceBefore: prevBal,
            balanceAfter: nextBal,
            reason: 'Submission edited by owner; prior points reversed pending re-verification.',
            actorId: ownerUid,
            actorEmail: ownerUser.email,
            createdAt: nowIso,
          } satisfies PointsTransaction)
        );
      }
    }

    return {
      submission: { ...currentSub, ...nextSubPayload } as ProofSubmission,
      reversedPoints: prevCredited,
    };
  });

  recordFirestoreReadOrigin('editSubmission_reads', 2, true);
  recordFirestoreWriteOrigin('editSubmissionTransaction', txRes.reversedPoints > 0 ? 3 : 1);

  if (txRes.submission) {
    await patchUserSubmissionInLocalCache(ownerUid, txRes.submission).catch(() => {});
  }
  fsValueCache.delete(`peerReviewQueue_${ownerUid}`);
  await Promise.all([
    markCategoryStale('peerQueueItems', { uid: ownerUid }),
    markCategoryStale('adminSubmissions'),
    markCategoryStale('rankings'),
  ]).catch(() => {});

  return {
    ...txRes,
    message:
      txRes.reversedPoints > 0
        ? `Submission updated and re-queued for verification (${txRes.reversedPoints} previous points reversed).`
        : 'Submission updated and re-queued for verification.',
  };
}

export async function fetchRegisteredUsersFromFirestore(
  throwOnError = false,
  bypassCache = false
): Promise<User[]> {
  if (!db) return [];
  if (auth && !auth.currentUser) {
    return [];
  }
  const normalizeUserRecord = (id: string, raw: Record<string, any>): User => {
    const normalizedCreated = toValidIsoTimestamp(raw?.createdAt) || toValidIsoTimestamp(raw?.termsAcceptedAt) || '';
    const normalizedUpdated = toValidIsoTimestamp(raw?.updatedAt);
    return {
      ...(raw as User),
      id,
      email: typeof raw?.email === 'string' ? raw.email : '',
      createdAt: normalizedCreated,
      ...(normalizedUpdated ? { updatedAt: normalizedUpdated } : {}),
    };
  };
  try {
    const outcome = await runIncrementalSync<User>({
      category: 'registeredUsers',
      force: bypassCache,
      reconcileIntervalMs: 6 * 60 * 60 * 1000,
      emptyIsValid: false,
      extractTimestamps: (u) => [u.updatedAt, u.createdAt],
      fetchFull: async () => {
        recordFirestoreRequest('registeredUsers');
        try {
          const docs = await fetchQueryDocsPaginated(collection(db!, 'users'), 300, 3000);
          recordFirestoreReadDocs(docs.length, 'registeredUsers');
          resetQuotaCircuit();
          return {
            items: docs.map((d) => normalizeUserRecord(d.id, d.data())),
          };
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
      fetchDelta: async (hw) => {
        recordFirestoreRequest('registeredUsers_delta');
        try {
          const snap = await getDocs(
            query(collection(db!, 'users'), where('updatedAt', '>', hw), limit(100))
          );
          recordFirestoreReadDocs(snap.size, 'registeredUsers_delta');
          resetQuotaCircuit();
          return {
            items: snap.docs.map((d) => normalizeUserRecord(d.id, d.data())),
          };
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
          }
          throw err;
        }
      },
    });
    return outcome.data;
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'fetchRegisteredUsersFromFirestore');
    }
    warnFirestore('fetchRegisteredUsers error', err);
    if (throwOnError) throw err;
    return [];
  }
}

export async function deleteChallengeFromFirestore(id: string): Promise<void> {
  if (!db || !id) return;
  try {
    await deleteDoc(doc(db, 'challenges', id));
    let deletedWrites = 1;
    const groupsSnap = await getDocs(
      query(collection(db, 'masterChallengeGroups'), where('challengeId', '==', id), limit(200))
    ).catch(() => null);
    if (groupsSnap) {
      recordFirestoreReadOrigin('deleteChallenge_groups', groupsSnap.size, true);
    }
    if (groupsSnap && !groupsSnap.empty) {
      await Promise.all(groupsSnap.docs.map((d) => deleteDoc(d.ref).catch(() => {})));
      deletedWrites += groupsSnap.docs.length;
    }
    recordFirestoreWriteOrigin('deleteChallenge', deletedWrites);
    await removeChallengeFromLocalCache(id).catch(() => {});
    void bumpCatalogVersionInFirestore({ challengesUpdatedAt: new Date().toISOString() });
  } catch (err) {
    console.warn('[Firestore] deleteChallenge error:', err);
  }
}

export async function deletePrizeFromFirestore(id: string): Promise<void> {
  if (!db || !id) return;
  try {
    await deleteDoc(doc(db, 'prizes', id));
    recordFirestoreWriteOrigin('deletePrize', 1);
    await removePrizeFromLocalCache(id).catch(() => {});
    void bumpCatalogVersionInFirestore({ prizesUpdatedAt: new Date().toISOString() });
  } catch (err) {
    console.warn('[Firestore] deletePrize error:', err);
  }
}

export async function fetchLeaderboardFromFirestore(
  throwOnError = false,
  bypassCache = false
): Promise<LeaderboardEntry[]> {
  if (!db || getCurrentFirestoreServiceStatus()?.isQuota) return [];
  try {
    if (bypassCache) {
      fsValueCache.delete('leaderboard');
    }
    return await cachedFirestoreRead('leaderboard', async () => {
      const users = await fetchRegisteredUsersFromFirestore(true, bypassCache);
      const entries = users
        .filter((u) => (u.verifiedPoints || 0) > 0 || (u.verifiedActionsCount || 0) > 0)
        .map((u) => {
          const safeName = !isGenericDisplayName(u.fullName, u.email)
            ? u.fullName
            : u.fullName || (u.email ? u.email.split('@')[0] : 'Member');
          return {
            userId: u.id,
            userName: safeName,
            position: 0,
            verifiedPoints: u.verifiedPoints || 0,
            verifiedActionsCount: u.verifiedActionsCount || 0,
            verifiedBagsAvoided: u.verifiedBagsAvoided || 0,
            profileImageUrl:
              u.profileImageUrl || u.avatarUrl || (u as any).photoURL,
            bio: u.bio,
            membershipCategory: u.membershipCategory,
          };
        });
      return sortAndRankGlobalLeaderboard(entries);
    });
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'fetchLeaderboardFromFirestore');
    }
    warnFirestore('fetchLeaderboard error', err);
    if (throwOnError) throw err;
    return [];
  }
}

// ----------------------------------------------------
// ADMIN USER MANAGEMENT & ROSTER
// ----------------------------------------------------

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
      isAnonymous: auth?.currentUser?.isAnonymous,
      tenantId: auth?.currentUser?.tenantId,
      providerInfo: auth?.currentUser?.providerData?.map((provider: any) => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function checkIfUserIsAdminInFirestore(
  userId?: string,
  email?: string,
  options?: { existingUserRole?: User['role']; bypassCache?: boolean }
): Promise<boolean> {
  if (!db) return false;
  const cleanEmail = email ? email.toLowerCase().trim() : '';
  if (!userId && !cleanEmail) return false;

  const existingRole = options?.existingUserRole;
  const bypassCache = Boolean(options?.bypassCache);
  const narrowUidOnly = existingRole === 'REGISTERED_USER' && !bypassCache && Boolean(userId);
  const cacheKey = `adminCheck_${userId || cleanEmail}_${narrowUidOnly ? 'uid' : 'full'}`;

  if (bypassCache) {
    invalidateFirestoreCache('adminCheck_');
  }

  try {
    return await cachedFirestoreRead(
      cacheKey,
      async () => {
        if (narrowUidOnly && userId) {
          const uidSnap = await getDoc(doc(db!, 'admins', userId)).catch(() => null);
          recordFirestoreReadDocs(1, 'checkIfUserIsAdmin');
          return Boolean(uidSnap?.exists() && uidSnap.data()?.status === 'ACTIVE');
        }
        const [uidSnap, emailSnap] = await Promise.all([
          userId ? getDoc(doc(db!, 'admins', userId)).catch(() => null) : Promise.resolve(null),
          cleanEmail ? getDoc(doc(db!, 'admins', cleanEmail)).catch(() => null) : Promise.resolve(null),
        ]);
        recordFirestoreReadDocs((userId ? 1 : 0) + (cleanEmail ? 1 : 0), 'checkIfUserIsAdmin');
        if (uidSnap?.exists() && uidSnap.data()?.status === 'ACTIVE') return true;
        if (emailSnap?.exists() && emailSnap.data()?.status === 'ACTIVE') return true;
        return false;
      },
      300_000
    );
  } catch (err) {
    warnFirestore('checkIfUserIsAdmin error', err);
    return false;
  }
}

export async function fetchAdminsFromFirestore(bypassCache = false): Promise<AdminUserRecord[]> {
  if (!db) return [];
  const cacheKey = 'adminsRoster';
  if (bypassCache) {
    fsValueCache.delete(cacheKey);
  }
  if (!isDeviceOnline() || isQuotaCircuitOpen()) {
    const stale = fsValueCache.get(cacheKey);
    if (stale && Array.isArray(stale.value)) return stale.value as AdminUserRecord[];
  }
  try {
    return await cachedFirestoreRead(
      cacheKey,
      async () => {
        const q = query(collection(db!, 'admins'), limit(100));
        const snap = await getDocs(q);
        let readDocs = snap.size;
        const rawAdmins = snap.docs.map((d) => ({ ...d.data() } as AdminUserRecord));

        // Also include any users marked as ADMIN or TOP_ADMIN in users collection
        try {
          const usersSnap = await getDocs(
            query(collection(db!, 'users'), where('role', 'in', ['ADMIN', 'TOP_ADMIN']), limit(50))
          );
          readDocs += usersSnap.size;
          for (const uDoc of usersSnap.docs) {
            const uData = uDoc.data();
            const em = (uData.email || '').toLowerCase().trim();
            if (em && !rawAdmins.some((a) => (a.email || '').toLowerCase().trim() === em)) {
              rawAdmins.push({
                adminId: 'adm_' + uDoc.id,
                userId: uDoc.id,
                email: em,
                name: uData.fullName || em.split('@')[0],
                role: uData.role as 'ADMIN' | 'TOP_ADMIN',
                status: (uData.accountStatus as 'ACTIVE' | 'INACTIVE') || 'ACTIVE',
                createdAt: toValidIsoTimestamp(uData.createdAt) || new Date().toISOString(),
                createdBy: 'SYSTEM',
                creatorEmail: 'SYSTEM',
              });
            }
          }
        } catch {}

        recordFirestoreReadDocs(readDocs, 'fetchAdmins');

        // Deduplicate by cleanEmail
        const seen = new Set<string>();
        const admins: AdminUserRecord[] = [];
        for (const a of rawAdmins) {
          const em = (a.email || '').toLowerCase().trim();
          if (em && !seen.has(em)) {
            seen.add(em);
            admins.push(a);
          }
        }
        return admins;
      },
      FS_SETTINGS_TTL_MS
    );
  } catch (err) {
    warnFirestore('fetchAdmins error', err);
    return [];
  }
}

export async function addAdminInFirestore(
  email: string,
  topAdmin: { id: string; email: string }
): Promise<{ success: boolean; message: string; admin?: AdminUserRecord }> {
  if (!db || !email) return { success: false, message: 'Invalid input' };
  const cleanEmail = email.trim().toLowerCase();

  try {
    // Check if trying to add Top Admin
    if (
      cleanEmail === 'enochalay8@gmail.com' ||
      cleanEmail === 'enochalayande8@gmail.com' ||
      cleanEmail === topAdmin.email?.toLowerCase().trim()
    ) {
      return { success: false, message: 'This user is already the Top Administrator.' };
    }

    // Find registered user in Firestore if they already registered
    let targetUserId = cleanEmail;
    let targetUserName = cleanEmail.split('@')[0];

    try {
      const usersSnap = await getDocs(
        query(collection(db, 'users'), where('email', '==', cleanEmail))
      );
      recordFirestoreReadOrigin('adminRosterMutation_read', usersSnap.size, true);

      if (!usersSnap.empty) {
        const uDoc = usersSnap.docs[0];
        targetUserId = uDoc.id;
        const uData = uDoc.data();
        targetUserName = uData.fullName || targetUserName;

        // Update user document role to ADMIN
        await updateDoc(uDoc.ref, { role: 'ADMIN' });
        recordFirestoreWriteOrigin('adminRosterMutation', 1);
      }
    } catch (uErr) {
      console.warn('[Firestore] Note checking users on admin appointment:', uErr);
    }

    const newAdminRecord: AdminUserRecord = {
      adminId: 'adm_' + targetUserId.replace(/[^a-zA-Z0-9_-]/g, '_'),
      userId: targetUserId,
      email: cleanEmail,
      name: targetUserName,
      role: 'ADMIN',
      status: 'ACTIVE',
      createdAt: new Date().toISOString(),
      createdBy: topAdmin.id,
      creatorEmail: topAdmin.email,
    };

    // Store by user ID and by sanitized email
    await setDoc(doc(db, 'admins', targetUserId), newAdminRecord);
    let adminDocWrites = 1;
    if (targetUserId !== cleanEmail) {
      await setDoc(doc(db, 'admins', cleanEmail), newAdminRecord);
      adminDocWrites += 1;
    }
    recordFirestoreWriteOrigin('adminRosterMutation', adminDocWrites);
    fsValueCache.delete('adminsRoster');
    invalidateFirestoreCache('adminCheck_');

    return {
      success: true,
      message: `Successfully appointed ${targetUserName} (${cleanEmail}) as Administrator.`,
      admin: newAdminRecord,
    };
  } catch (err: any) {
    console.error('[Firestore] addAdmin error:', err);
    throw new Error(err.message || 'Failed to appoint admin in Firestore.');
  }
}

export async function setAdminStatusInFirestore(
  adminRecord: AdminUserRecord | string,
  status: 'ACTIVE' | 'INACTIVE'
): Promise<{ success: boolean; message: string }> {
  if (!db || !adminRecord) return { success: false, message: 'Invalid identifier' };
  try {
    const keysToUpdate: string[] = [];
    let userIdToUpdate = '';
    let emailToUpdate = '';

    if (typeof adminRecord === 'string') {
      keysToUpdate.push(adminRecord);
      if (adminRecord.includes('@')) {
        emailToUpdate = adminRecord.toLowerCase().trim();
      } else {
        userIdToUpdate = adminRecord;
      }
    } else {
      if (adminRecord.userId) {
        keysToUpdate.push(adminRecord.userId);
        userIdToUpdate = adminRecord.userId;
      }
      if (adminRecord.email) {
        const cleanEm = adminRecord.email.toLowerCase().trim();
        keysToUpdate.push(cleanEm);
        emailToUpdate = cleanEm;
      }
      if (adminRecord.adminId) keysToUpdate.push(adminRecord.adminId);
    }

    let rosterReads = 0;
    let rosterWrites = 0;

    // 1. Update status on all admin record documents in 'admins' collection
    for (const k of keysToUpdate) {
      if (!k) continue;
      try {
        const aRef = doc(db, 'admins', k);
        const snap = await getDoc(aRef);
        rosterReads += 1;
        if (snap.exists()) {
          await updateDoc(aRef, {
            status,
            updatedAt: new Date().toISOString(),
          });
          rosterWrites += 1;
        }
      } catch (err) {
        console.warn(`[Firestore] Note updating admin key ${k}:`, err);
      }
    }

    // 2. Synchronize user document in 'users' collection so capabilities and dashboard reflect immediately
    const targetRole = status === 'ACTIVE' ? 'ADMIN' : 'REGISTERED_USER';
    const targetAdminStatus = status;

    // Update by userId if available
    if (userIdToUpdate && !userIdToUpdate.includes('@')) {
      try {
        const userRef = doc(db, 'users', userIdToUpdate);
        const userSnap = await getDoc(userRef);
        rosterReads += 1;
        if (userSnap.exists()) {
          const uData = userSnap.data();
          if (uData.role !== 'TOP_ADMIN') {
            await updateDoc(userRef, {
              role: targetRole,
              adminStatus: targetAdminStatus,
            });
            rosterWrites += 1;
          }
        }
      } catch (uErr) {
        console.warn('[Firestore] Note updating user doc by userId:', uErr);
      }
    }

    // Update by email query to catch all linked accounts
    if (emailToUpdate) {
      try {
        const usersSnap = await getDocs(
          query(collection(db, 'users'), where('email', '==', emailToUpdate))
        );
        rosterReads += usersSnap.size;
        for (const uDoc of usersSnap.docs) {
          if (uDoc.data().role !== 'TOP_ADMIN') {
            await updateDoc(uDoc.ref, {
              role: targetRole,
              adminStatus: targetAdminStatus,
            });
            rosterWrites += 1;
          }
        }
      } catch (emErr) {
        console.warn('[Firestore] Note updating user doc by email:', emErr);
      }
    }

    if (rosterReads > 0) recordFirestoreReadOrigin('adminRosterMutation_read', rosterReads, true);
    if (rosterWrites > 0) recordFirestoreWriteOrigin('adminRosterMutation', rosterWrites);

    fsValueCache.delete('adminsRoster');
    invalidateFirestoreCache('adminCheck_');
    return { success: true, message: `Admin status changed to ${status}.` };
  } catch (err: any) {
    console.error('[Firestore] setAdminStatus error:', err);
    throw new Error(err.message || 'Failed to update admin status in Firestore.');
  }
}

export async function removeAdminFromFirestore(
  adminRecord: AdminUserRecord | string
): Promise<{ success: boolean; message: string }> {
  if (!db || !adminRecord) return { success: false, message: 'Invalid identifier' };
  try {
    const keysToDelete: string[] = [];
    let userEmailToRevert = '';
    let userIdToRevert = '';

    if (typeof adminRecord === 'string') {
      keysToDelete.push(adminRecord);
      if (adminRecord.includes('@')) userEmailToRevert = adminRecord.toLowerCase().trim();
      else userIdToRevert = adminRecord;
    } else {
      if (adminRecord.userId) {
        keysToDelete.push(adminRecord.userId);
        userIdToRevert = adminRecord.userId;
      }
      if (adminRecord.email) {
        const em = adminRecord.email.toLowerCase().trim();
        keysToDelete.push(em);
        userEmailToRevert = em;
      }
      if (adminRecord.adminId) keysToDelete.push(adminRecord.adminId);
    }

    let removeWrites = 0;
    let removeReads = 0;

    for (const k of keysToDelete) {
      if (!k) continue;
      try {
        await deleteDoc(doc(db, 'admins', k));
        removeWrites += 1;
      } catch {}
    }

    // Also revert user role if user document exists
    try {
      if (userIdToRevert && !userIdToRevert.includes('@')) {
        const userRef = doc(db, 'users', userIdToRevert);
        const snap = await getDoc(userRef);
        removeReads += 1;
        if (snap.exists() && snap.data()?.role !== 'TOP_ADMIN') {
          await updateDoc(userRef, { role: 'REGISTERED_USER' });
          removeWrites += 1;
        }
      }
      if (userEmailToRevert) {
        const usersSnap = await getDocs(
          query(collection(db, 'users'), where('email', '==', userEmailToRevert))
        );
        removeReads += usersSnap.size;
        for (const uDoc of usersSnap.docs) {
          if (uDoc.data()?.role !== 'TOP_ADMIN') {
            await updateDoc(uDoc.ref, { role: 'REGISTERED_USER' });
            removeWrites += 1;
          }
        }
      }
    } catch {}
    if (removeReads > 0) recordFirestoreReadOrigin('adminRosterMutation_read', removeReads, true);
    if (removeWrites > 0) recordFirestoreWriteOrigin('adminRosterMutation', removeWrites);

    fsValueCache.delete('adminsRoster');
    invalidateFirestoreCache('adminCheck_');
    return { success: true, message: 'Admin privileges revoked.' };
  } catch (err: any) {
    console.error('[Firestore] removeAdmin error:', err);
    throw new Error(err.message || 'Failed to remove admin in Firestore.');
  }
}

const EMPTY_SYSTEM_STATS: SystemStats = {
  registeredUsersCount: 0,
  pendingSubmissionsCount: 0,
  approvedSubmissionsCount: 0,
  rejectedSubmissionsCount: 0,
  totalVerifiedActions: 0,
  totalVerifiedBagsAvoided: 0,
  totalCo2eAvoidedKgMin: 0,
  totalCo2eAvoidedKgMax: 0,
  activeChallengesCount: 0,
  activePrizesCount: 0,
};

/**
 * Authoritative System Stats calculator & UID-scoped cache for ADMIN / TOP_ADMIN roles.
 * Never overwrites valid cached stats with zeros when Firestore is unavailable or quota-limited.
 */
export async function fetchSystemStatsSnapshotFromFirestore(options?: {
  uid?: string;
  isAdminRole?: boolean;
  bypassCache?: boolean;
}): Promise<CachedSystemStatsSnapshot> {
  const actorUid = options?.uid || auth?.currentUser?.uid || '';
  const bypassCache = Boolean(options?.bypassCache);

  if (options?.isAdminRole === false) {
    throw new Error('System statistics are restricted to authorized administrators.');
  }
  if (!actorUid) {
    return {
      stats: EMPTY_SYSTEM_STATS,
      lastUpdatedAt: new Date(0).toISOString(),
      source: 'cache',
      availability: 'unavailable',
      errorReason: 'Authentication required',
    };
  }

  const cachedEntry = await getCachedCategory<CachedSystemStatsSnapshot>('systemStats', {
    uid: actorUid,
    allowExpired: true,
  }).catch(() => null);

  if (!db) {
    return (
      cachedEntry?.data && {
        ...cachedEntry.data,
        source: 'cache',
        availability: isDeviceOnline() ? 'unavailable' : 'offline',
      }
    ) || {
      stats: EMPTY_SYSTEM_STATS,
      lastUpdatedAt: new Date(0).toISOString(),
      source: 'cache',
      availability: 'unavailable',
    };
  }

  if (!isDeviceOnline()) {
    return cachedEntry?.data
      ? {
          ...cachedEntry.data,
          source: 'cache',
          availability: 'offline',
        }
      : {
          stats: EMPTY_SYSTEM_STATS,
          lastUpdatedAt: new Date(0).toISOString(),
          source: 'cache',
          availability: 'offline',
          errorReason: 'Offline without cached statistics',
        };
  }

  try {
    const res = await readOrFetchCategory<CachedSystemStatsSnapshot>({
      category: 'systemStats',
      uid: actorUid,
      force: bypassCache,
      isValidResult: (snap) => Boolean(snap && snap.stats && snap.source === 'live'),
      fetcher: async () => {
        if (isQuotaCircuitOpen()) {
          throw new Error('Firestore quota circuit open');
        }
        let firstErr: unknown = null;
        let coreSuccessCount = 0;
        const [users, submissions, challenges, prizes] = await Promise.all([
          fetchRegisteredUsersFromFirestore(false, bypassCache)
            .then((r) => {
              coreSuccessCount += 1;
              return r;
            })
            .catch((e) => {
              if (!firstErr) firstErr = e;
              return null as User[] | null;
            }),
          fetchAdminSubmissionsFromFirestore('ALL', false, bypassCache)
            .then((r) => {
              coreSuccessCount += 1;
              return r;
            })
            .catch((e) => {
              if (!firstErr) firstErr = e;
              return null as ProofSubmission[] | null;
            }),
          fetchChallengesFromFirestore(false, bypassCache).catch(() => [] as Challenge[]),
          fetchPrizesFromFirestore(false, bypassCache).catch(() => [] as Prize[]),
        ]);

        if (coreSuccessCount === 0 || (users === null && submissions === null)) {
          throw firstErr || new Error('Failed to load authoritative stats collections.');
        }

        const impact = await fetchImpactSettingsFromFirestore(bypassCache).catch(() =>
          normalizeImpactSettings()
        );
        const resolvedUsers = users || [];
        const resolvedSubs = submissions || [];
        const stats = computeAuthoritativeSystemStats({
          users: resolvedUsers,
          submissions: resolvedSubs,
          challenges,
          prizes,
          impactSettings: impact,
        });

        const snapshot: CachedSystemStatsSnapshot = {
          stats,
          lastUpdatedAt: new Date().toISOString(),
          source: 'live',
          availability: 'fresh',
        };
        return snapshot;
      },
    });

    if (res.freshness === 'stale' && res.data) {
      return {
        ...res.data,
        source: 'cache',
        availability: isDeviceOnline() ? 'stale' : 'offline',
      };
    }
    return res.data;
  } catch (err: any) {
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'fetchSystemStatsFromFirestore');
    }
    console.warn('[Firestore] fetchSystemStats error:', err);
    if (cachedEntry?.data?.stats) {
      return {
        ...cachedEntry.data,
        source: 'cache',
        availability: isDeviceOnline() ? 'stale' : 'offline',
        errorReason: err?.message || 'Firestore stats query unavailable',
      };
    }
    return {
      stats: EMPTY_SYSTEM_STATS,
      lastUpdatedAt: new Date(0).toISOString(),
      source: 'cache',
      availability: 'unavailable',
      errorReason: err?.message || 'Firestore stats unavailable',
    };
  }
}

export async function fetchSystemStatsFromFirestore(
  bypassCache = false,
  uid?: string,
  isAdminRole = true
): Promise<SystemStats> {
  const snap = await fetchSystemStatsSnapshotFromFirestore({
    uid,
    isAdminRole,
    bypassCache,
  });
  return snap.stats;
}

// ----------------------------------------------------
// NOTIFICATIONS IN FIRESTORE
// ----------------------------------------------------

function normalizeNotificationReadState(
  notif: AppNotification,
  userIds: string[]
): AppNotification {
  if (notif.userId === 'ALL') {
    const readByList = Array.isArray(notif.readBy) ? notif.readBy : [];
    const isReadForUser = userIds.some((uid) => readByList.includes(uid));
    return {
      ...notif,
      read: isReadForUser,
    };
  }
  return notif;
}

function emitNotificationsChangedEvent(kind: 'created' | 'read' = 'created'): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('areuse:notifications-changed', { detail: { kind } }));
  }
}

export async function createNotificationInFirestore(notification: AppNotification): Promise<void> {
  if (!db || !notification?.id) return;
  if (
    notification.actorUid &&
    notification.userId !== 'ALL' &&
    notification.actorUid === notification.userId &&
    !notification.metadata?.allowSelf
  ) {
    return;
  }
  try {
    const rawDocId = notification.eventKey
      ? `notif_${notification.userId}_${notification.eventKey}`
      : notification.id;
    const docId = rawDocId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const notifRef = doc(db, 'notifications', docId);
    if (notification.eventKey) {
      let existing;
      try {
        existing = await getDoc(notifRef);
        recordFirestoreReadOrigin('createNotification_dedup', existing.exists() ? 1 : 0, true);
      } catch {
        recordFirestoreReadOrigin('createNotification_dedup', 0, true);
        return; // Avoid duplicate writes/push dispatch when existence check fails transiently
      }
      if (existing.exists()) {
        return; // Deduplicate identical eventKey notifications
      }
    }
    const cleanPayload: Record<string, any> = stripUndefinedFields({
      ...notification,
      id: docId,
      ...(notification.userId === 'ALL' && !notification.readBy ? { readBy: [] } : {}),
    });
    await setDoc(notifRef, cleanPayload, { merge: true });
    recordFirestoreWriteOrigin('createNotification', 1);
    emitNotificationsChangedEvent('created');

    // Best-effort server FCM dispatch for phone/background tray delivery
    import('../api')
      .then(({ api }) =>
        api.dispatchPushNotification({
          id: docId,
          userId: notification.userId,
          title: notification.title,
          message: notification.message,
          type: notification.type,
          linkTab: notification.linkTab,
          eventKey: notification.eventKey,
          ...(notification.metadata ? { metadata: notification.metadata } : {}),
        })
      )
      .catch(() => {});
  } catch (err) {
    console.warn('[Firestore] createNotification error:', err);
  }
}

export async function fetchUserNotificationsFromFirestore(
  userId?: string,
  firebaseUid?: string,
  bypassCache = false
): Promise<AppNotification[]> {
  if (!db) return [];
  const candidateIds = Array.from(
    new Set([userId, firebaseUid, auth?.currentUser?.uid].filter((v): v is string => Boolean(v && v.trim())))
  );
  if (candidateIds.length === 0) return [];
  const primaryUid = candidateIds[0];

  const sortNotifs = (a: AppNotification, b: AppNotification) =>
    new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();

  const fetchAllNotifs = async () => {
    recordFirestoreRequest(`notifications_${primaryUid}`);
    try {
      const notifCol = collection(db!, 'notifications');
      let firstErr: unknown = null;
      let anyOk = false;
      const queries = [
        getDocs(query(notifCol, where('userId', '==', 'ALL'), limit(25)))
          .then((s) => {
            anyOk = true;
            return s;
          })
          .catch((e) => {
            if (!firstErr) firstErr = e;
            return { docs: [] };
          }),
        ...candidateIds.map((uid) =>
          getDocs(query(notifCol, where('userId', '==', uid), limit(25)))
            .then((s) => {
              anyOk = true;
              return s;
            })
            .catch((e) => {
              if (!firstErr) firstErr = e;
              return { docs: [] };
            })
        ),
      ];

      const snaps = await Promise.all(queries);
      if (!anyOk && firstErr) {
        throw firstErr;
      }
      let readCount = 0;
      const map = new Map<string, AppNotification>();
      for (const snap of snaps) {
        readCount += snap.docs?.length || 0;
        for (const d of snap.docs || []) {
          const raw = { id: d.id, ...d.data() } as AppNotification;
          map.set(d.id, normalizeNotificationReadState(raw, candidateIds));
        }
      }
      recordFirestoreReadDocs(readCount, 'notifications');
      resetQuotaCircuit();

      return Array.from(map.values()).sort(sortNotifs);
    } catch (err) {
      if (isTransientOrQuotaFirestoreError(err)) {
        tripQuotaCircuit();
      }
      throw err;
    }
  };

  try {
    const outcome = await runIncrementalSync<AppNotification>({
      category: 'notifications',
      uid: primaryUid,
      force: bypassCache,
      reconcileIntervalMs: 2 * 60 * 60 * 1000,
      maxItems: 80,
      sortBy: sortNotifs,
      extractTimestamps: (n) => [n.createdAt],
      fetchFull: async () => ({ items: await fetchAllNotifs() }),
      fetchDelta: async (hw, _existingItems, checkpoint) => {
        recordFirestoreRequest(`notifications_delta_${primaryUid}`);
        const notifCol = collection(db!, 'notifications');
        if (!checkpoint.compositeIndexUnsupported) {
          try {
            const deltaSnaps = await Promise.all([
              getDocs(query(notifCol, where('userId', '==', 'ALL'), where('createdAt', '>', hw), limit(15))),
              ...candidateIds.map((uid) =>
                getDocs(query(notifCol, where('userId', '==', uid), where('createdAt', '>', hw), limit(15)))
              ),
            ]);
            let readCount = 0;
            const deltaMap = new Map<string, AppNotification>();
            for (const snap of deltaSnaps) {
              readCount += snap.docs?.length || 0;
              for (const d of snap.docs || []) {
                const raw = { id: d.id, ...d.data() } as AppNotification;
                deltaMap.set(d.id, normalizeNotificationReadState(raw, candidateIds));
              }
            }
            recordFirestoreReadDocs(readCount, 'notifications_delta');
            resetQuotaCircuit();
            return { items: Array.from(deltaMap.values()) };
          } catch (deltaErr) {
            if (!isMissingIndexError(deltaErr)) {
              if (isTransientOrQuotaFirestoreError(deltaErr)) {
                tripQuotaCircuit();
              }
              throw deltaErr;
            }
          }
        }
        const fullItems = await fetchAllNotifs();
        return {
          items: fullItems,
          compositeIndexUnsupported: true,
        };
      },
    });
    return outcome.data;
  } catch (err) {
    warnFirestore('fetchUserNotifications error', err);
    return [];
  }
}

export function subscribeToUserNotificationsInFirestore(
  userIds: string[],
  onUpdate: (notifications: AppNotification[]) => void
): () => void {
  if (!db) return () => {};
  const authUid = auth?.currentUser?.uid?.trim() || '';
  const requestedIds = Array.from(
    new Set([...userIds, authUid].filter((v): v is string => Boolean(v && v.trim())))
  );
  if (requestedIds.length === 0) return () => {};

  const primaryOwnerUid = authUid || requestedIds[0];
  let isListenerActive = true;

  // Guard: If Firebase Auth is not active, offline, or quota circuit is open, hydrate from cached notifications without attaching live listeners
  if (!authUid || !isDeviceOnline() || isQuotaCircuitOpen()) {
    void getCachedCategory<AppNotification[]>('notifications', {
      uid: primaryOwnerUid,
      allowExpired: true,
    })
      .then((cached) => {
        if (isListenerActive && cached?.data) {
          onUpdate(cached.data);
        }
      })
      .catch(() => {});
    return () => {
      isListenerActive = false;
    };
  }

  // Only subscribe via Firestore Watch for 'ALL' and the authenticated user's own UID so non-admin
  // security rules never reject legacy/canonical ID queries on the Watch stream.
  const cleanIds = [authUid];
  const notifCol = collection(db, 'notifications');
  const sourceMaps = new Map<string, Map<string, AppNotification>>();

  const emitMerged = () => {
    if (!isListenerActive) return;
    const activeUid = getActiveSessionUid();
    if (activeUid && !requestedIds.includes(activeUid) && activeUid !== authUid) return;
    const combined = new Map<string, AppNotification>();
    sourceMaps.forEach((m) => {
      m.forEach((val, key) => combined.set(key, normalizeNotificationReadState(val, requestedIds)));
    });
    const sorted = Array.from(combined.values()).sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );
    void setCachedCategory('notifications', sorted.slice(0, 80), { uid: primaryOwnerUid }).catch(
      () => {}
    );
    onUpdate(sorted);
  };

  const unsubs: Array<() => void> = [];
  const targets = ['ALL', ...cleanIds];

  targets.forEach((targetId) => {
    const bucket = new Map<string, AppNotification>();
    sourceMaps.set(targetId, bucket);
    try {
      const q = query(notifCol, where('userId', '==', targetId), limit(25));
      const rawUnsub = onSnapshot(
        q,
        (snap) => {
          if (!isListenerActive) return;
          const activeUid = getActiveSessionUid();
          if (activeUid && activeUid !== primaryOwnerUid && !cleanIds.includes(activeUid)) return;
          if (!snap.metadata?.fromCache) {
            recordFirestoreRequest('notifications_listener');
            recordFirestoreReadDocs(snap.size, 'notifications_listener');
          }
          bucket.clear();
          snap.docs.forEach((d) => {
            bucket.set(d.id, { id: d.id, ...d.data() } as AppNotification);
          });
          emitMerged();
        },
        (err) => {
          if (!isListenerActive) return;
          if (isTransientOrQuotaFirestoreError(err)) {
            tripQuotaCircuit();
            reportFirestoreError(err, 'subscribeToUserNotifications');
          }
          warnFirestore(`Notification listener (${targetId})`, err);
        }
      );
      unsubs.push(registerActiveFirestoreListener(rawUnsub));
    } catch {
      // ignore setup failure
    }
  });

  return () => {
    isListenerActive = false;
    unsubs.forEach((fn) => fn());
  };
}

export async function markNotificationReadInFirestore(
  notificationId: string,
  userId?: string,
  isBroadcast?: boolean,
  throwOnError = false
): Promise<void> {
  if (!db || !notificationId) return;
  try {
    const notifRef = doc(db, 'notifications', notificationId);
    const readerId = userId || auth?.currentUser?.uid;
    if (isBroadcast && readerId) {
      await updateDoc(notifRef, { readBy: arrayUnion(readerId) });
    } else {
      await updateDoc(notifRef, {
        read: true,
        ...(readerId ? { readBy: arrayUnion(readerId) } : {}),
      });
    }
    recordFirestoreWriteOrigin('markNotificationRead', 1);
    if (readerId) {
      await patchNotificationReadInLocalCache(readerId, notificationId).catch(() => {});
    }
    emitNotificationsChangedEvent('read');
  } catch (err) {
    console.warn('[Firestore] markNotificationRead error:', err);
    if (throwOnError) throw err;
  }
}

export async function markAllNotificationsReadInFirestore(
  userId: string,
  firebaseUid?: string,
  throwOnError = false
): Promise<void> {
  if (!db || !userId) return;
  const candidateIds = Array.from(
    new Set([userId, firebaseUid, auth?.currentUser?.uid].filter((v): v is string => Boolean(v && v.trim())))
  );
  try {
    const list = await fetchUserNotificationsFromFirestore(userId, firebaseUid);
    const unread = list.filter((n) => !n.read);
    await Promise.all(
      unread.map(async (n) => {
        const ref = doc(db, 'notifications', n.id);
        if (n.userId === 'ALL') {
          return updateDoc(ref, { readBy: arrayUnion(...candidateIds) });
        }
        return updateDoc(ref, { read: true, readBy: arrayUnion(...candidateIds) });
      })
    );
    if (unread.length > 0) {
      recordFirestoreWriteOrigin('markAllNotificationsRead', unread.length);
    }
    await patchNotificationReadInLocalCache(candidateIds[0] || userId).catch(() => {});
    emitNotificationsChangedEvent('read');
  } catch (err) {
    console.warn('[Firestore] markAllNotificationsRead error:', err);
    if (throwOnError) throw err;
  }
}

export async function fetchRankingsSnapshotFromFirestore(
  throwOnError = false
): Promise<RankingsResponse | null> {
  if (!db || getCurrentFirestoreServiceStatus()?.isQuota) return null;
  try {
    const snap = await getDoc(doc(db, 'settings', 'rankingsSnapshot'));
    recordFirestoreReadOrigin('rankingsSnapshotDoc', snap.exists() ? 1 : 0, true);
    if (!snap.exists()) return null;
    const data = snap.data() as Record<string, any> | undefined;
    if (!data || !Array.isArray(data.globalLeaderboard)) return null;

    const normalized = normalizeRankingsBoardsPayload({
      globalLeaderboard: data.globalLeaderboard,
      challengeLeaderboards: data.challengeLeaderboards || {},
      masterChallengeLeaderboards: data.masterChallengeLeaderboards || {},
      masterGroupScoreboards: data.masterGroupScoreboards || {},
      participantCounts: data.participantCounts || {},
      generatedAt:
        typeof data.generatedAt === 'string' && data.generatedAt
          ? data.generatedAt
          : typeof data.updatedAt === 'string' && data.updatedAt
          ? data.updatedAt
          : undefined,
      source: 'SNAPSHOT_DOC',
    });

    const hasAnyEntries =
      normalized.globalLeaderboard.length > 0 ||
      Object.values(normalized.challengeLeaderboards || {}).some((l) => Array.isArray(l) && l.length > 0) ||
      Object.values(normalized.masterChallengeLeaderboards || {}).some((l) => Array.isArray(l) && l.length > 0) ||
      Object.values(normalized.masterGroupScoreboards || {}).some((l) => Array.isArray(l) && l.length > 0);
    return hasAnyEntries ? normalized : null;
  } catch (err) {
    if (isTransientOrQuotaFirestoreError(err)) {
      reportFirestoreError(err, 'fetchRankingsSnapshotFromFirestore');
    }
    if (throwOnError) throw err;
    return null;
  }
}

let lastAdminRankingsFallbackAt = 0;

export async function computeRankingsFromFirestoreFallback(
  challengesList?: Challenge[],
  isAdminCaller = false,
  options?: { skipSnapshotDoc?: boolean; isTopAdmin?: boolean; force?: boolean }
): Promise<RankingsResponse> {
  if (getCurrentFirestoreServiceStatus()?.isQuota) {
    return {
      globalLeaderboard: [],
      challengeLeaderboards: {},
      masterChallengeLeaderboards: {},
      masterGroupScoreboards: {},
      participantCounts: {},
    };
  }

  // Prefer the single materialized settings/rankingsSnapshot doc when available (1 read, works for all users)
  if (!options?.skipSnapshotDoc) {
    const snapshotDoc = await fetchRankingsSnapshotFromFirestore().catch(() => null);
    if (snapshotDoc) {
      return snapshotDoc;
    }
  }

  const cachedFallback = !options?.force ? fsValueCache.get('rankingsFallbackResult') : null;
  if (cachedFallback && cachedFallback.expiresAt > Date.now()) {
    return cachedFallback.value as RankingsResponse;
  }

  const [globalLeaderboard, challenges] = await Promise.all([
    fetchLeaderboardFromFirestore().catch(() => [] as LeaderboardEntry[]),
    challengesList ? Promise.resolve(challengesList) : fetchChallengesFromFirestore().catch(() => [] as Challenge[]),
  ]);

  const challengeLeaderboards: Record<string, ChallengeLeaderboardEntry[]> = {};
  const masterChallengeLeaderboards: Record<string, ChallengeLeaderboardEntry[]> = {};
  const masterGroupScoreboards: Record<string, MasterGroupScoreboardEntry[]> = {};
  const participantCounts: Record<string, number> = {};
  const childToContainerId = new Map<string, string>();
  const masterContainerIds = new Set<string>();
  const challengePointsById = new Map<string, number>();

  challenges.forEach((c) => {
    participantCounts[c.id] = 0;
    challengePointsById.set(c.id, Number(c.pointsReward) || 15);
    if (isMasterChallenge(c)) {
      masterContainerIds.add(c.id);
      masterChallengeLeaderboards[c.id] = [];
      masterGroupScoreboards[c.id] = [];
    } else {
      challengeLeaderboards[c.id] = [];
      const parentId = getMasterContainerId(c);
      if (parentId) {
        childToContainerId.set(c.id, parentId);
      }
    }
  });

  // Security rules restrict listing all APPROVED challenge submissions to admins only;
  // skip the guaranteed permission-denied scan for non-admins.
  if (!db || (auth && !auth.currentUser) || !isAdminCaller) {
    return {
      globalLeaderboard,
      challengeLeaderboards,
      masterChallengeLeaderboards,
      masterGroupScoreboards,
      participantCounts,
    };
  }

  const nowMs = Date.now();
  if (!options?.force && lastAdminRankingsFallbackAt > 0 && nowMs - lastAdminRankingsFallbackAt < 5 * 60 * 1000) {
    const emptyShell: RankingsResponse = {
      globalLeaderboard,
      challengeLeaderboards,
      masterChallengeLeaderboards,
      masterGroupScoreboards,
      participantCounts,
    };
    return (fsValueCache.get('rankingsFallbackResult')?.value as RankingsResponse) || emptyShell;
  }
  lastAdminRankingsFallbackAt = nowMs;

  // Admin fallback aggregates submissions & registrations cleanly without silent 350-doc truncation
  try {
    const [subDocs, usersList, regDocs, groupDocs, impactSettings] = await Promise.all([
      fetchQueryDocsPaginated(
        query(collection(db, 'submissions'), where('status', '==', 'APPROVED')),
        400,
        6000
      ).catch(() => []),
      fetchRegisteredUsersFromFirestore().catch(() => [] as User[]),
      fetchQueryDocsPaginated(collection(db, 'masterChallengeRegistrations'), 400, 3000).catch(
        () => []
      ),
      options?.isTopAdmin
        ? fetchQueryDocsPaginated(collection(db, 'masterChallengeGroups'), 300, 1000).catch(() => [])
        : Promise.resolve([]),
      fetchImpactSettingsFromFirestore().catch(() => normalizeImpactSettings()),
    ]);
    recordFirestoreRequest('computeRankingsFallback');
    recordFirestoreReadDocs(
      subDocs.length + regDocs.length + groupDocs.length,
      'computeRankingsFallback'
    );

    const userByAnyId = new Map<string, User>();
    usersList.forEach((u) => {
      userByAnyId.set(u.id, u);
      if (u.firebaseUid) userByAnyId.set(String(u.firebaseUid), u);
    });

    const participantSets = new Map<string, Set<string>>();
    const groupedByChallenge = new Map<string, Map<string, ChallengeLeaderboardEntry>>();
    const masterRollupByContainer = new Map<string, Map<string, ChallengeLeaderboardEntry>>();
    const groupStatsByContainer = new Map<
      string,
      Map<
        string,
        {
          groupRecordId: string;
          groupName: string;
          status?: 'ACTIVE' | 'INACTIVE';
          totalPoints: number;
          approvedSubmissionsCount: number;
          bagsAvoided: number;
          memberIds: Set<string>;
        }
      >
    >();

    const ensureGroupAgg = (
      containerId: string,
      groupRecordId: string,
      groupName: string,
      status: 'ACTIVE' | 'INACTIVE' = 'ACTIVE'
    ) => {
      if (!groupStatsByContainer.has(containerId)) {
        groupStatsByContainer.set(containerId, new Map());
      }
      const gMap = groupStatsByContainer.get(containerId)!;
      let gEntry = gMap.get(groupRecordId);
      if (!gEntry) {
        gEntry = {
          groupRecordId,
          groupName: groupName || 'Registered Group',
          status,
          totalPoints: 0,
          approvedSubmissionsCount: 0,
          bagsAvoided: 0,
          memberIds: new Set<string>(),
        };
        gMap.set(groupRecordId, gEntry);
      }
      return gEntry;
    };

    groupDocs.forEach((d) => {
      const g = d.data() as MasterChallengeGroup;
      const containerId = String(g.challengeId || '').trim();
      if (!containerId) return;
      masterContainerIds.add(containerId);
      if (!masterChallengeLeaderboards[containerId]) masterChallengeLeaderboards[containerId] = [];
      ensureGroupAgg(
        containerId,
        d.id,
        String(g.groupName || 'Registered Group'),
        g.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE'
      );
    });

    const masterRegLookup = new Map<string, { groupRecordId?: string; groupName?: string }>();
    regDocs.forEach((d) => {
      const reg = d.data() as MasterChallengeRegistration;
      const cid = String(reg.challengeId || '').trim();
      const rawUid = String(reg.userId || '').trim();
      if (!cid || !rawUid) return;
      const canonicalUid = userByAnyId.get(rawUid)?.id || rawUid;
      if (!participantSets.has(cid)) participantSets.set(cid, new Set());
      participantSets.get(cid)!.add(canonicalUid);
      masterRegLookup.set(`${cid}::${canonicalUid}`, {
        groupRecordId: reg.groupRecordId || undefined,
        groupName: reg.groupName || undefined,
      });
      if (reg.groupRecordId) {
        ensureGroupAgg(cid, reg.groupRecordId, reg.groupName || 'Registered Group').memberIds.add(
          canonicalUid
        );
      }
    });

    const upsertScore = (
      targetMap: Map<string, ChallengeLeaderboardEntry>,
      targetChallengeId: string,
      canonicalUid: string,
      sub: ProofSubmission,
      pts: number,
      bags: number,
      groupId?: string,
      groupName?: string
    ) => {
      const existing = targetMap.get(canonicalUid);
      const profileMeta = userByAnyId.get(canonicalUid);
      if (existing) {
        existing.challengePoints = Number((existing.challengePoints + pts).toFixed(2));
        existing.approvedActionsCount += 1;
        existing.bagsAvoided += bags;
        if (!existing.masterGroupName && groupName) {
          existing.masterGroupName = groupName;
          existing.masterGroupId = groupId;
        }
      } else {
        targetMap.set(canonicalUid, {
          userId: canonicalUid,
          userName: profileMeta?.fullName || sub.userName || 'Movement Member',
          position: 0,
          challengeId: targetChallengeId,
          challengePoints: Number(pts.toFixed(2)),
          approvedActionsCount: 1,
          bagsAvoided: bags,
          profileImageUrl: sanitizePublicRankingAvatar(
            profileMeta?.profileImageUrl || profileMeta?.avatarUrl || sub.userProfileImageUrl
          ),
          bio: profileMeta?.bio,
          membershipCategory:
            profileMeta?.membershipCategory || (sub as any).userMembershipCategory,
          ...(groupId ? { masterGroupId: groupId } : {}),
          ...(groupName ? { masterGroupName: groupName } : {}),
        });
      }
    };

    const approvedGlobalTotalsByUid = new Map<
      string,
      {
        points: number;
        actionsCount: number;
        bagsAvoided: number;
        userName?: string;
        profileImageUrl?: string;
        membershipCategory?: User['membershipCategory'];
      }
    >();

    subDocs.forEach((d) => {
      const sub = d.data() as ProofSubmission;
      if (sub.status !== 'APPROVED' || !sub.userId) return;
      const canonicalUser = userByAnyId.get(sub.userId);
      const canonicalUid = canonicalUser?.id || sub.userId;
      const cid = String(sub.challengeId || '').trim();
      const isChallengeSub = sub.submissionCategory === 'CHALLENGE' || Boolean(cid);
      const pts = Number(
        sub.creditedPoints ??
          sub.pointsAwarded ??
          sub.calculatedPeerPoints ??
          (isChallengeSub
            ? sub.originalChallengePoints ?? challengePointsById.get(cid) ?? 15
            : impactSettings.pointsPerApprovedAction)
      );
      const bags = Number(sub.bagsCountCredited ?? sub.bagsAvoided ?? BAGS_AVOIDED_PER_TRIP);
      if (pts <= 0 && (sub.actionCredited ?? 1) <= 0) return;

      const globalAgg = approvedGlobalTotalsByUid.get(canonicalUid) || {
        points: 0,
        actionsCount: 0,
        bagsAvoided: 0,
        userName: sub.userName,
        profileImageUrl: sanitizePublicRankingAvatar(sub.userProfileImageUrl),
        membershipCategory: (sub as any).userMembershipCategory,
      };
      globalAgg.points = Number((globalAgg.points + pts).toFixed(2));
      globalAgg.actionsCount += 1;
      globalAgg.bagsAvoided += bags;
      approvedGlobalTotalsByUid.set(canonicalUid, globalAgg);

      if (!cid) return;
      const containerId =
        sub.masterContainerId ||
        sub.parentMasterChallengeId ||
        childToContainerId.get(cid) ||
        (masterContainerIds.has(cid) ? cid : '');

      if (!participantSets.has(cid)) participantSets.set(cid, new Set());
      participantSets.get(cid)!.add(canonicalUid);
      if (containerId) {
        if (!participantSets.has(containerId)) participantSets.set(containerId, new Set());
        participantSets.get(containerId)!.add(canonicalUid);
      }

      const regMeta = masterRegLookup.get(`${containerId || cid}::${canonicalUid}`);
      const groupName = sub.masterGroupName || regMeta?.groupName;
      const groupId = sub.masterGroupId || regMeta?.groupRecordId;

      if (!groupedByChallenge.has(cid)) groupedByChallenge.set(cid, new Map());
      upsertScore(groupedByChallenge.get(cid)!, cid, canonicalUid, sub, pts, bags, groupId, groupName);

      if (containerId) {
        if (!masterRollupByContainer.has(containerId)) {
          masterRollupByContainer.set(containerId, new Map());
        }
        upsertScore(
          masterRollupByContainer.get(containerId)!,
          containerId,
          canonicalUid,
          sub,
          pts,
          bags,
          groupId,
          groupName
        );

        const gKey =
          groupId || (groupName ? `name:${groupName.toLowerCase()}` : 'unassigned');
        const gEntry = ensureGroupAgg(containerId, gKey, groupName || 'Unassigned Group');
        gEntry.totalPoints = Number((gEntry.totalPoints + pts).toFixed(2));
        gEntry.approvedSubmissionsCount += 1;
        gEntry.bagsAvoided += bags;
        gEntry.memberIds.add(canonicalUid);
      }
    });

    // Reconcile global leaderboard entries using both user docs and approved submission sums
    const mergedGlobalMap = new Map<string, LeaderboardEntry>();
    globalLeaderboard.forEach((entry) => {
      if (entry?.userId) mergedGlobalMap.set(entry.userId, { ...entry });
    });
    approvedGlobalTotalsByUid.forEach((agg, uid) => {
      const existing = mergedGlobalMap.get(uid);
      const canonicalUser = userByAnyId.get(uid);
      const effectivePts = normalizeComparableScore(
        Math.max(existing?.verifiedPoints || 0, canonicalUser?.verifiedPoints || 0, agg.points)
      );
      const effectiveActions = Math.max(
        existing?.verifiedActionsCount || 0,
        canonicalUser?.verifiedActionsCount || 0,
        agg.actionsCount
      );
      const effectiveBags = Math.max(
        existing?.verifiedBagsAvoided || 0,
        canonicalUser?.verifiedBagsAvoided || 0,
        agg.bagsAvoided
      );
      if (effectivePts <= 0 && effectiveActions <= 0) return;
      mergedGlobalMap.set(uid, {
        userId: uid,
        userName: existing?.userName || canonicalUser?.fullName || agg.userName || 'Movement Member',
        position: 0,
        verifiedPoints: effectivePts,
        verifiedActionsCount: effectiveActions,
        verifiedBagsAvoided: effectiveBags,
        profileImageUrl: sanitizePublicRankingAvatar(
          existing?.profileImageUrl ||
            canonicalUser?.profileImageUrl ||
            canonicalUser?.avatarUrl ||
            agg.profileImageUrl
        ),
        bio: existing?.bio || canonicalUser?.bio || '',
        membershipCategory:
          existing?.membershipCategory ||
          canonicalUser?.membershipCategory ||
          agg.membershipCategory,
      });
    });
    const reconciledGlobal = sortAndRankGlobalLeaderboard(Array.from(mergedGlobalMap.values()));

    challenges.forEach((c) => {
      participantCounts[c.id] = participantSets.get(c.id)?.size || 0;
      const mapForChallenge = groupedByChallenge.get(c.id);
      const sorted = sortAndRankChallengeLeaderboard(
        mapForChallenge
          ? Array.from(mapForChallenge.values()).filter(
              (e) => normalizeComparableScore(e.challengePoints) > 0 || e.approvedActionsCount > 0
            )
          : []
      );
      if (isMasterChallenge(c)) {
        const rollupMap = masterRollupByContainer.get(c.id);
        masterChallengeLeaderboards[c.id] = rollupMap
          ? sortAndRankChallengeLeaderboard(
              Array.from(rollupMap.values()).filter(
                (e) => normalizeComparableScore(e.challengePoints) > 0 || e.approvedActionsCount > 0
              )
            )
          : sorted;
      } else {
        challengeLeaderboards[c.id] = sorted;
      }
    });

    groupStatsByContainer.forEach((gMap, containerId) => {
      const entries = Array.from(gMap.values()).map((g) => ({
        groupRecordId: g.groupRecordId,
        groupName: g.groupName,
        totalPoints: normalizeComparableScore(g.totalPoints),
        approvedSubmissionsCount: g.approvedSubmissionsCount,
        participatingMembersCount: g.memberIds.size,
        bagsAvoided: g.bagsAvoided,
        rank: 0,
        ...(g.status ? { status: g.status } : {}),
      }));
      masterGroupScoreboards[containerId] = sortAndRankMasterGroupScoreboard(entries);
    });

    const resultPayload: RankingsResponse = {
      globalLeaderboard: reconciledGlobal,
      challengeLeaderboards,
      masterChallengeLeaderboards,
      masterGroupScoreboards,
      participantCounts,
      generatedAt: new Date().toISOString(),
    };
    fsValueCache.set('rankingsFallbackResult', {
      value: resultPayload,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });
    return resultPayload;
  } catch (err) {
    warnFirestore('computeRankingsFromFirestoreFallback note', err);
  }

  return {
    globalLeaderboard,
    challengeLeaderboards,
    masterChallengeLeaderboards,
    masterGroupScoreboards,
    participantCounts,
  };
}

export function computeAuthoritativeSystemStats(params: {
  users: User[];
  submissions: ProofSubmission[];
  challenges: Challenge[];
  prizes: Prize[];
  impactSettings?: ImpactSettings | null;
  baseStats?: Partial<SystemStats> | null;
}): SystemStats {
  const effectiveImpact = normalizeImpactSettings(params.impactSettings || undefined);
  const resolvedUsers = params.users || [];
  const resolvedSubs = params.submissions || [];

  const pendingCount = resolvedSubs.filter((s) => s.status === 'PENDING').length;
  const approvedSubs = resolvedSubs.filter((s) => s.status === 'APPROVED');
  const approvedCount = approvedSubs.length;
  const rejectedCount = resolvedSubs.filter((s) => s.status === 'REJECTED').length;

  const bagsFromSubmissions = approvedSubs.reduce(
    (sum, s) => sum + Number(s.bagsAvoided ?? s.bagsCountCredited ?? BAGS_AVOIDED_PER_TRIP),
    0
  );
  const bagsFromUsers = resolvedUsers.reduce(
    (sum, u) => sum + (Number(u.verifiedBagsAvoided) || 0),
    0
  );
  const totalVerifiedBagsAvoided = Math.max(
    bagsFromSubmissions,
    bagsFromUsers,
    params.baseStats?.totalVerifiedBagsAvoided || 0
  );

  const co2MinSubs = approvedSubs.reduce((sum, s) => {
    const bags = Number(s.bagsAvoided ?? s.bagsCountCredited ?? BAGS_AVOIDED_PER_TRIP);
    const fallbackCo2Min = Number(s.co2eGramsMin ?? s.co2eMinCredited ?? bags * effectiveImpact.co2eMinGramsPerBag);
    const expectedCo2 = bags * effectiveImpact.co2eMinGramsPerBag;
    return sum + (expectedCo2 > 0 ? expectedCo2 : fallbackCo2Min);
  }, 0);
  const co2MinUsers = resolvedUsers.reduce(
    (sum, u) => sum + resolveUserCo2eGramsRange(u, effectiveImpact).co2eMinGrams,
    0
  );
  const authoritativeTotalCo2 = calculateCo2eAvoidedRange(
    totalVerifiedBagsAvoided,
    effectiveImpact.co2eMinGramsPerBag,
    effectiveImpact.co2eMaxGramsPerBag
  );
  const hasLiveRosterOrSubs = approvedSubs.length > 0 || resolvedUsers.length > 0;
  const totalCo2MinGrams = hasLiveRosterOrSubs
    ? Math.max(co2MinSubs, co2MinUsers, authoritativeTotalCo2.co2eMin)
    : Math.round((params.baseStats?.totalCo2eAvoidedKgMin || 0) * 1000);

  const co2MaxSubs = approvedSubs.reduce((sum, s) => {
    const bags = Number(s.bagsAvoided ?? s.bagsCountCredited ?? BAGS_AVOIDED_PER_TRIP);
    const fallbackCo2Max = Number(s.co2eGramsMax ?? s.co2eMaxCredited ?? bags * effectiveImpact.co2eMaxGramsPerBag);
    const expectedCo2 = bags * effectiveImpact.co2eMaxGramsPerBag;
    return sum + (expectedCo2 > 0 ? expectedCo2 : fallbackCo2Max);
  }, 0);
  const co2MaxUsers = resolvedUsers.reduce(
    (sum, u) => sum + resolveUserCo2eGramsRange(u, effectiveImpact).co2eMaxGrams,
    0
  );
  const totalCo2MaxGrams = hasLiveRosterOrSubs
    ? Math.max(co2MaxSubs, co2MaxUsers, authoritativeTotalCo2.co2eMax, totalCo2MinGrams)
    : Math.round((params.baseStats?.totalCo2eAvoidedKgMax || 0) * 1000);

  const totalVerifiedActions = Math.max(
    approvedCount,
    resolvedUsers.reduce((sum, u) => sum + (Number(u.verifiedActionsCount) || 0), 0),
    params.baseStats?.totalVerifiedActions || 0
  );

  const activeChallengesCount =
    (params.challenges || []).filter((c) => c.status === 'ACTIVE').length ||
    params.baseStats?.activeChallengesCount ||
    0;
  const activePrizesCount =
    (params.prizes || []).filter((p) => p.status === 'ACTIVE').length ||
    params.baseStats?.activePrizesCount ||
    0;

  return {
    registeredUsersCount: Math.max(
      resolvedUsers.length,
      params.baseStats?.registeredUsersCount || 0
    ),
    pendingSubmissionsCount:
      resolvedSubs.length > 0 ? pendingCount : params.baseStats?.pendingSubmissionsCount || 0,
    approvedSubmissionsCount:
      resolvedSubs.length > 0 ? approvedCount : params.baseStats?.approvedSubmissionsCount || 0,
    rejectedSubmissionsCount:
      resolvedSubs.length > 0 ? rejectedCount : params.baseStats?.rejectedSubmissionsCount || 0,
    totalVerifiedActions,
    totalVerifiedBagsAvoided,
    totalCo2eAvoidedKgMin: Number((totalCo2MinGrams / 1000).toFixed(3)),
    totalCo2eAvoidedKgMax: Number((totalCo2MaxGrams / 1000).toFixed(3)),
    activeChallengesCount,
    activePrizesCount,
  };
}

/**
 * Top-Admin-authorized full recovery: repairs any lost verified stats, missing emails,
 * earliest creation dates, roles, and wiped profile fields on user accounts from
 * authoritative approved submissions + pointsLedger + communityPosts + registrations,
 * rebuilds complete tie-ranked boards + settings/rankingsSnapshot, and recomputes SystemStats.
 */
export async function restoreSystemAndRosterInFirestore(options?: {
  isTopAdmin?: boolean;
  challenges?: Challenge[];
  prizes?: Prize[];
}): Promise<{
  users: User[];
  submissions: ProofSubmission[];
  stats: SystemStats;
  rankings: RankingsResponse;
  repairedUsersCount: number;
  emailsRecoveredCount: number;
  datesRecoveredCount: number;
  createdUsersCount: number;
  totalUsersRanked: number;
  savedToFirestore: boolean;
}> {
  if (!db || !auth?.currentUser) {
    throw new Error('Authentication and database connection are required to restore system data.');
  }

  const rosterOutcome = await reconcileAndRecoverUsersInFirestore({
    isTopAdmin: Boolean(options?.isTopAdmin),
  });
  fsValueCache.delete('leaderboard');

  const [challenges, prizes, impactSettings] = await Promise.all([
    options?.challenges && options.challenges.length > 0
      ? Promise.resolve(options.challenges)
      : fetchChallengesFromFirestore(true, true).catch(() => [] as Challenge[]),
    options?.prizes && options.prizes.length > 0
      ? Promise.resolve(options.prizes)
      : fetchPrizesFromFirestore(false, true).catch(() => [] as Prize[]),
    fetchImpactSettingsFromFirestore(true).catch(() => normalizeImpactSettings()),
  ]);

  const computed = await computeRankingsFromFirestoreFallback(challenges, true, {
    skipSnapshotDoc: true,
    isTopAdmin: Boolean(options?.isTopAdmin),
  });

  const normalized = normalizeRankingsBoardsPayload({
    ...computed,
    generatedAt: computed.generatedAt || new Date().toISOString(),
    source: 'RESTORED',
  });

  let savedToFirestore = false;
  if (options?.isTopAdmin) {
    try {
      const nowMs = Date.now();
      const sanitizeList = <T extends Record<string, any>>(list: T[]): T[] =>
        (list || []).map((item) =>
          JSON.parse(
            JSON.stringify({
              ...item,
              profileImageUrl: sanitizePublicRankingAvatar(item.profileImageUrl) || null,
            })
          )
        );
      const sanitizeBoards = (boards: Record<string, any[]>) =>
        Object.fromEntries(
          Object.entries(boards || {}).map(([cid, list]) => [cid, sanitizeList(list || [])])
        );

      let snapshotPayload: Record<string, any> = JSON.parse(
        JSON.stringify({
          globalLeaderboard: sanitizeList(normalized.globalLeaderboard),
          challengeLeaderboards: sanitizeBoards(normalized.challengeLeaderboards || {}),
          masterChallengeLeaderboards: sanitizeBoards(normalized.masterChallengeLeaderboards || {}),
          masterGroupScoreboards: normalized.masterGroupScoreboards || {},
          participantCounts: normalized.participantCounts || {},
          generatedAt: normalized.generatedAt,
          computedAtMs: nowMs,
          updatedAt: new Date(nowMs).toISOString(),
        })
      );

      if (JSON.stringify(snapshotPayload).length > 700_000) {
        const trimBoards = (boards: Record<string, any[]>, limitCount: number) =>
          Object.fromEntries(
            Object.entries(boards || {}).map(([cid, list]) => [
              cid,
              Array.isArray(list) ? list.slice(0, limitCount) : [],
            ])
          );
        snapshotPayload = {
          ...snapshotPayload,
          globalLeaderboard: Array.isArray(snapshotPayload.globalLeaderboard)
            ? snapshotPayload.globalLeaderboard.slice(0, 200)
            : [],
          challengeLeaderboards: trimBoards(snapshotPayload.challengeLeaderboards, 50),
          masterChallengeLeaderboards: trimBoards(snapshotPayload.masterChallengeLeaderboards, 50),
          masterGroupScoreboards: trimBoards(snapshotPayload.masterGroupScoreboards, 100),
        };
      }

      await setDoc(doc(db, 'settings', 'rankingsSnapshot'), snapshotPayload);
      recordFirestoreWriteOrigin('restoreRankingsSnapshot', 1);
      savedToFirestore = true;
    } catch (err) {
      warnFirestore('restoreSystemAndRosterInFirestore snapshot write note', err);
    }
  }

  const stats = computeAuthoritativeSystemStats({
    users: rosterOutcome.users,
    submissions: rosterOutcome.submissions,
    challenges,
    prizes,
    impactSettings,
  });

  await Promise.all([
    setCachedCategory('rankings', normalized).catch(() => {}),
    rosterOutcome.users.length > 0
      ? setCachedCategory('registeredUsers', rosterOutcome.users).catch(() => {})
      : Promise.resolve(),
    setCachedCategory(
      'systemStats',
      {
        stats,
        lastUpdatedAt: new Date().toISOString(),
        source: 'live',
        availability: 'fresh',
      } satisfies CachedSystemStatsSnapshot,
      { uid: auth.currentUser.uid }
    ).catch(() => {}),
  ]);

  return {
    users: rosterOutcome.users,
    submissions: rosterOutcome.submissions,
    stats,
    rankings: normalized,
    repairedUsersCount: rosterOutcome.repairedCount,
    emailsRecoveredCount: rosterOutcome.emailsRecoveredCount,
    datesRecoveredCount: rosterOutcome.datesRecoveredCount,
    createdUsersCount: rosterOutcome.createdUsersCount,
    totalUsersRanked: normalized.globalLeaderboard.length,
    savedToFirestore,
  };
}

export async function restoreRankingsDataInFirestore(options?: {
  isTopAdmin?: boolean;
}): Promise<{
  rankings: RankingsResponse;
  users: User[];
  stats: SystemStats;
  repairedUsersCount: number;
  emailsRecoveredCount: number;
  datesRecoveredCount: number;
  totalUsersRanked: number;
  savedToFirestore: boolean;
}> {
  const res = await restoreSystemAndRosterInFirestore(options);
  return {
    rankings: res.rankings,
    users: res.users,
    stats: res.stats,
    repairedUsersCount: res.repairedUsersCount,
    emailsRecoveredCount: res.emailsRecoveredCount,
    datesRecoveredCount: res.datesRecoveredCount,
    totalUsersRanked: res.totalUsersRanked,
    savedToFirestore: res.savedToFirestore,
  };
}





