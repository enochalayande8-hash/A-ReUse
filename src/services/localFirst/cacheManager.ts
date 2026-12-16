import {
  AppearanceConfig,
  AppNotification,
  Challenge,
  CommunityPost,
  ImpactSettings,
  MasterChallengeRegistration,
  OrganizationProfile,
  PeerReviewQueueItem,
  Prize,
  ProofSubmission,
  RankingsResponse,
  User,
} from '../../types';
import { normalizeAppearanceConfig } from '../../utils/appearancePresets';
import { readSafeJson, removeSafeKey, writeSafeJson } from '../firebase/safeStorage';
import {
  clearAllUserSnapshots,
  readPublicSnapshot,
  readUserSnapshot,
  removeUserSnapshot,
  writePublicSnapshot,
  writeUserSnapshot,
} from '../../utils/offlineSnapshotCache';
import {
  CachePriority,
  CacheStoreName,
  clearAllUserCacheStore,
  clearUserCacheByUid,
  deleteMetaRecord,
  deleteStoreRecord,
  estimateBytes,
  getMetaRecord,
  getStoreRecord,
  listMetaRecords,
  listStoreRecords,
  putMetaRecord,
  putStoreRecord,
  StoredCacheRecord,
} from './indexedDbStore';
import {
  DataFreshness,
  recordCacheExpiration,
  recordCacheHit,
  recordCacheMiss,
  recordDeduplicatedRequest,
  setCategoryFreshness,
} from './observability';

export type PublicCacheCategory =
  | 'challenges'
  | 'prizes'
  | 'orgProfile'
  | 'appearance'
  | 'impactSettings'
  | 'educationCatalog'
  | 'rankings'
  | 'connectPostsPage1'
  | 'postComments'
  | 'publicUserProfiles'
  | 'registeredUsers';

export type UserCacheCategory =
  | 'profileDisplay'
  | 'userProfile'
  | 'adminCheck'
  | 'userSubmissions'
  | 'masterRegistrations'
  | 'peerQueueItems'
  | 'peerObligations'
  | 'notifications'
  | 'badgeStats'
  | 'adminSubmissions'
  | 'systemStats';

export type CacheCategory = PublicCacheCategory | UserCacheCategory;

export interface CategoryPolicy {
  store: CacheStoreName;
  softTtlMs: number;
  maxRetentionMs: number;
  priority: CachePriority;
  version: number;
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const CACHE_POLICIES: Record<CacheCategory, CategoryPolicy> = {
  challenges: { store: 'publicCache', softTtlMs: 30 * MINUTE, maxRetentionMs: 14 * DAY, priority: 'critical', version: 1 },
  prizes: { store: 'publicCache', softTtlMs: 60 * MINUTE, maxRetentionMs: 14 * DAY, priority: 'normal', version: 1 },
  orgProfile: { store: 'publicCache', softTtlMs: 12 * HOUR, maxRetentionMs: 30 * DAY, priority: 'critical', version: 1 },
  appearance: { store: 'publicCache', softTtlMs: 12 * HOUR, maxRetentionMs: 30 * DAY, priority: 'critical', version: 1 },
  impactSettings: { store: 'publicCache', softTtlMs: 12 * HOUR, maxRetentionMs: 30 * DAY, priority: 'normal', version: 1 },
  educationCatalog: { store: 'publicCache', softTtlMs: 30 * DAY, maxRetentionMs: 90 * DAY, priority: 'normal', version: 1 },
  rankings: { store: 'publicCache', softTtlMs: 30 * MINUTE, maxRetentionMs: 24 * HOUR, priority: 'normal', version: 1 },
  connectPostsPage1: { store: 'publicCache', softTtlMs: 10 * MINUTE, maxRetentionMs: 7 * DAY, priority: 'normal', version: 1 },
  postComments: { store: 'publicCache', softTtlMs: 10 * MINUTE, maxRetentionMs: 7 * DAY, priority: 'low', version: 1 },
  publicUserProfiles: { store: 'publicCache', softTtlMs: 30 * MINUTE, maxRetentionMs: 7 * DAY, priority: 'low', version: 1 },
  registeredUsers: { store: 'publicCache', softTtlMs: 30 * MINUTE, maxRetentionMs: 7 * DAY, priority: 'low', version: 2 },

  profileDisplay: { store: 'userCache', softTtlMs: 10 * MINUTE, maxRetentionMs: 14 * DAY, priority: 'critical', version: 1 },
  userProfile: { store: 'userCache', softTtlMs: 15 * MINUTE, maxRetentionMs: 7 * DAY, priority: 'critical', version: 1 },
  adminCheck: { store: 'userCache', softTtlMs: 30 * MINUTE, maxRetentionMs: 24 * HOUR, priority: 'normal', version: 1 },
  userSubmissions: { store: 'userCache', softTtlMs: 15 * MINUTE, maxRetentionMs: 14 * DAY, priority: 'critical', version: 1 },
  masterRegistrations: { store: 'userCache', softTtlMs: 15 * MINUTE, maxRetentionMs: 14 * DAY, priority: 'critical', version: 1 },
  peerQueueItems: { store: 'userCache', softTtlMs: 10 * MINUTE, maxRetentionMs: 12 * HOUR, priority: 'normal', version: 1 },
  peerObligations: { store: 'userCache', softTtlMs: 10 * MINUTE, maxRetentionMs: 12 * HOUR, priority: 'normal', version: 1 },
  notifications: { store: 'userCache', softTtlMs: 15 * MINUTE, maxRetentionMs: 14 * DAY, priority: 'normal', version: 1 },
  badgeStats: { store: 'userCache', softTtlMs: 30 * MINUTE, maxRetentionMs: 7 * DAY, priority: 'normal', version: 1 },
  adminSubmissions: { store: 'userCache', softTtlMs: 10 * MINUTE, maxRetentionMs: 12 * HOUR, priority: 'normal', version: 1 },
  systemStats: { store: 'userCache', softTtlMs: 15 * MINUTE, maxRetentionMs: 7 * DAY, priority: 'normal', version: 1 },
};

export interface CachedReadResult<T> {
  data: T;
  freshness: 'fresh' | 'stale';
  savedAt: number;
  updatedAtIso: string;
  source: 'memory' | 'indexeddb';
}

export interface PersistedDisplayProfileHint {
  uid: string;
  firstName: string;
  fullName: string;
  profileImageUrl?: string;
  avatarUrl?: string;
  bio?: string;
  membershipCategory?: User['membershipCategory'];
  verifiedActionsCount: number;
  verifiedPoints: number;
  verifiedReusableBagUses: number;
  verifiedBagsAvoided: number;
  verifiedCo2eAvoidedGramsMin: number;
  verifiedCo2eAvoidedGramsMax: number;
  streakCount?: number;
  termsAccepted?: boolean;
  termsVersion?: string;
  termsAcceptedAt?: string;
  savedAt: string;
}

export interface LocalBioSyncState {
  key: string;
  store: 'meta';
  uid: string;
  bio: string;
  bioUpdatedAt: number;
  cleared: boolean;
  pendingSync: boolean;
}

export interface CachedBadgeStatsPayload {
  signature: string;
  peerReviewCount?: number;
  communityPostsCount?: number;
  streakCount?: number;
  updatedAt: string;
}

const DISPLAY_SESSION_HINT_KEY = 'areuse_active_display_session_v1';
const DISPLAY_HINT_MAX_AGE_MS = 7 * DAY;
const MAX_PUBLIC_PROFILE_CACHE_ENTRIES = 60;

const l1MemoryStore = new Map<string, StoredCacheRecord<any>>();
const inFlightRequests = new Map<string, Promise<any>>();

function buildKey(store: CacheStoreName, category: string, uid?: string, subKey?: string): string {
  if (store === 'userCache') {
    const cleanUid = (uid || '').trim();
    return subKey ? `${cleanUid}:${category}:${subKey}` : `${cleanUid}:${category}`;
  }
  return subKey ? `${category}:${subKey}` : category;
}

function sanitizeMediaUrl(url?: string): string | undefined {
  if (typeof url !== 'string') return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('blob:') || trimmed.startsWith('data:video/')) {
    return undefined;
  }
  if (trimmed.startsWith('data:image/') && trimmed.length > 32 * 1024) {
    return undefined;
  }
  return trimmed;
}

function sanitizeUserForPublicProfileCache(user: Partial<User>): Partial<User> {
  return {
    id: user.id,
    fullName: user.fullName,
    role: user.role,
    membershipCategory: user.membershipCategory,
    profileImageUrl: sanitizeMediaUrl(user.profileImageUrl),
    avatarUrl: sanitizeMediaUrl(user.avatarUrl),
    bio: user.bio,
    nationality: user.nationality,
    countryOfResidence: user.countryOfResidence,
    stateRegion: user.stateRegion,
    cityTown: user.cityTown,
    gender: user.gender,
    ageRange: user.ageRange,
    institutionName: user.institutionName,
    institutionCountry: user.institutionCountry,
    environmentalInterests: user.environmentalInterests,
    preferredLanguage: user.preferredLanguage,
    socialLinks: user.socialLinks,
    profilePrivacy: user.profilePrivacy,
    verifiedActionsCount: user.verifiedActionsCount,
    verifiedPoints: user.verifiedPoints,
    verifiedReusableBagUses: user.verifiedReusableBagUses,
    verifiedBagsAvoided: user.verifiedBagsAvoided,
    verifiedCo2eAvoidedGramsMin: user.verifiedCo2eAvoidedGramsMin,
    verifiedCo2eAvoidedGramsMax: user.verifiedCo2eAvoidedGramsMax,
    streakCount: user.streakCount,
  };
}

function sanitizeRegisteredUserForCache(user: User): User {
  return {
    ...user,
    profileImageUrl: sanitizeMediaUrl(user.profileImageUrl),
    avatarUrl: sanitizeMediaUrl(user.avatarUrl),
  };
}

export function sanitizeUsersForPublicDirectory(users: User[]): User[] {
  return (users || []).map((u) => ({
    ...(sanitizeUserForPublicProfileCache(u) as User),
    email: '',
    accountStatus: u.accountStatus || 'ACTIVE',
    createdAt: u.createdAt || '',
    verifiedActionsCount: Number(u.verifiedActionsCount) || 0,
    verifiedPoints: Number(u.verifiedPoints) || 0,
    verifiedReusableBagUses: Number(u.verifiedReusableBagUses) || 0,
    verifiedBagsAvoided: Number(u.verifiedBagsAvoided) || 0,
    verifiedCo2eAvoidedGramsMin: Number(u.verifiedCo2eAvoidedGramsMin) || 0,
    verifiedCo2eAvoidedGramsMax: Number(u.verifiedCo2eAvoidedGramsMax) || 0,
  }));
}

function sanitizeCategoryData<T>(category: CacheCategory, data: T): T {
  if (data === null || data === undefined) return data;
  if (category === 'publicUserProfiles' && typeof data === 'object') {
    return sanitizeUserForPublicProfileCache(data as Partial<User>) as T;
  }
  if (category === 'registeredUsers' && Array.isArray(data)) {
    return (data as User[]).slice(0, 2000).map((u) => sanitizeRegisteredUserForCache(u)) as T;
  }
  if (category === 'userProfile' && typeof data === 'object') {
    const u = data as Partial<User>;
    return {
      ...u,
      profileImageUrl: sanitizeMediaUrl(u.profileImageUrl),
      avatarUrl: sanitizeMediaUrl(u.avatarUrl),
    } as T;
  }
  if (category === 'notifications' && Array.isArray(data)) {
    return (data as AppNotification[]).slice(0, 200).map((n) => ({
      ...n,
      actorPhotoUrl: sanitizeMediaUrl(n.actorPhotoUrl),
    })) as T;
  }
  if (category === 'connectPostsPage1' && typeof data === 'object') {
    const page = data as { posts?: CommunityPost[]; hasMore?: boolean };
    const safePosts = Array.isArray(page.posts)
      ? page.posts.slice(0, 100).map((p) => ({
          ...p,
          imageUrl: sanitizeMediaUrl(p.imageUrl),
          videoUrl: sanitizeMediaUrl(p.videoUrl),
          userProfileImageUrl: sanitizeMediaUrl(p.userProfileImageUrl),
          userAvatarUrl: sanitizeMediaUrl(p.userAvatarUrl),
        }))
      : [];
    return { ...page, posts: safePosts } as T;
  }
  if (category === 'postComments' && Array.isArray(data)) {
    return (data as Array<Record<string, any>>).slice(0, 300).map((c) => ({
      ...c,
      ...(c.authorPhotoUrl ? { authorPhotoUrl: sanitizeMediaUrl(c.authorPhotoUrl) } : {}),
    })) as T;
  }
  if (category === 'userSubmissions' && Array.isArray(data)) {
    return (data as ProofSubmission[]).slice(0, 1000).map((s) => ({
      ...s,
      userEmail: '',
      userProfileImageUrl: sanitizeMediaUrl(s.userProfileImageUrl),
      evidenceUrl: sanitizeMediaUrl(s.evidenceUrl) || '',
      proofImageUrl: sanitizeMediaUrl(s.proofImageUrl),
      videoUrl: sanitizeMediaUrl(s.videoUrl),
    })) as T;
  }
  if (category === 'adminSubmissions' && Array.isArray(data)) {
    return (data as ProofSubmission[]).slice(0, 1500).map((s) => ({
      ...s,
      userProfileImageUrl: sanitizeMediaUrl(s.userProfileImageUrl),
      evidenceUrl: sanitizeMediaUrl(s.evidenceUrl) || '',
      proofImageUrl: sanitizeMediaUrl(s.proofImageUrl),
      videoUrl: sanitizeMediaUrl(s.videoUrl),
    })) as T;
  }
  if (category === 'appearance' && typeof data === 'object') {
    return normalizeAppearanceConfig(data as Partial<AppearanceConfig>) as T;
  }
  return data;
}

function mirrorToSyncSnapshot(category: CacheCategory, data: any, uid?: string): void {
  try {
    const existingPub = readPublicSnapshot();
    if (category === 'challenges' && Array.isArray(data)) {
      if (data.length > 0 || !existingPub?.challenges?.length) {
        writePublicSnapshot({ challenges: data as Challenge[] });
      }
    } else if (category === 'prizes' && Array.isArray(data)) {
      if (data.length > 0 || !existingPub?.prizes?.length) {
        writePublicSnapshot({ prizes: data as Prize[] });
      }
    } else if (category === 'orgProfile' && data && typeof data === 'object') {
      writePublicSnapshot({ orgProfile: data as OrganizationProfile });
    } else if (category === 'appearance' && data && typeof data === 'object') {
      writePublicSnapshot({ appearance: normalizeAppearanceConfig(data as Partial<AppearanceConfig>) });
    } else if (category === 'rankings' && data && typeof data === 'object') {
      const r = data as RankingsResponse;
      if ((r.globalLeaderboard && r.globalLeaderboard.length > 0) || !existingPub?.leaderboard?.length) {
        writePublicSnapshot({
          leaderboard: r.globalLeaderboard,
          challengeLeaderboards: r.challengeLeaderboards,
          masterChallengeLeaderboards: r.masterChallengeLeaderboards,
          masterGroupScoreboards: r.masterGroupScoreboards,
          participantCounts: r.participantCounts,
        });
      }
    } else if (category === 'connectPostsPage1' && data && typeof data === 'object') {
      const page = data as { posts?: CommunityPost[] };
      if (Array.isArray(page.posts) && (page.posts.length > 0 || !existingPub?.communityPosts?.length)) {
        writePublicSnapshot({ communityPosts: page.posts });
      }
    } else if (uid && category === 'userSubmissions' && Array.isArray(data)) {
      writeUserSnapshot(uid, { userSubmissions: data as ProofSubmission[] });
    } else if (uid && category === 'masterRegistrations' && Array.isArray(data)) {
      writeUserSnapshot(uid, { masterRegistrations: data as MasterChallengeRegistration[] });
    } else if (uid && category === 'peerQueueItems' && Array.isArray(data)) {
      writeUserSnapshot(uid, { peerQueueItems: data as PeerReviewQueueItem[] });
    }
  } catch {
    // non-fatal sync snapshot mirror
  }
}

function hydrateFromLegacySnapshot<T>(category: CacheCategory, uid?: string): T | null {
  try {
    if (CACHE_POLICIES[category].store === 'publicCache') {
      const pub = readPublicSnapshot();
      if (!pub) return null;
      if (category === 'challenges' && Array.isArray(pub.challenges)) return pub.challenges as T;
      if (category === 'prizes' && Array.isArray(pub.prizes)) return pub.prizes as T;
      if (category === 'orgProfile' && pub.orgProfile) return pub.orgProfile as T;
      if (category === 'appearance' && pub.appearance) {
        return normalizeAppearanceConfig(pub.appearance) as T;
      }
      if (category === 'connectPostsPage1' && Array.isArray(pub.communityPosts)) {
        return { posts: pub.communityPosts, hasMore: false } as T;
      }
      if (category === 'rankings' && Array.isArray(pub.leaderboard)) {
        return {
          globalLeaderboard: pub.leaderboard,
          challengeLeaderboards: pub.challengeLeaderboards || {},
          masterChallengeLeaderboards: pub.masterChallengeLeaderboards || {},
          masterGroupScoreboards: pub.masterGroupScoreboards || {},
          participantCounts: pub.participantCounts || {},
          generatedAt: pub.savedAt || new Date().toISOString(),
          stale: true,
        } as T;
      }
    } else if (uid) {
      const usr = readUserSnapshot(uid);
      if (!usr) return null;
      if (category === 'userSubmissions' && Array.isArray(usr.userSubmissions)) {
        return usr.userSubmissions as T;
      }
      if (category === 'masterRegistrations' && Array.isArray(usr.masterRegistrations)) {
        return usr.masterRegistrations as T;
      }
      if (category === 'peerQueueItems' && Array.isArray(usr.peerQueueItems)) {
        return usr.peerQueueItems as T;
      }
    }
  } catch {
    // ignore snapshot read errors
  }
  return null;
}

export async function getCachedCategory<T>(
  category: CacheCategory,
  options?: { uid?: string; subKey?: string; allowExpired?: boolean }
): Promise<CachedReadResult<T> | null> {
  const policy = CACHE_POLICIES[category];
  if (policy.store === 'userCache' && !options?.uid) {
    return null;
  }

  const key = buildKey(policy.store, category, options?.uid, options?.subKey);
  const now = Date.now();

  const memRec = l1MemoryStore.get(key) as StoredCacheRecord<T> | undefined;
  if (memRec && memRec.version === policy.version) {
    if (memRec.expiresAt > now || options?.allowExpired) {
      memRec.lastAccessedAt = now;
      const isFresh = memRec.softRefreshAt > now;
      recordCacheHit(category);
      setCategoryFreshness(category, {
        freshness: isFresh ? 'fresh' : 'stale',
        updatedAt: new Date(memRec.savedAt).toISOString(),
        source: 'memory',
      });
      return {
        data: memRec.data,
        freshness: isFresh ? 'fresh' : 'stale',
        savedAt: memRec.savedAt,
        updatedAtIso: new Date(memRec.savedAt).toISOString(),
        source: 'memory',
      };
    }
    l1MemoryStore.delete(key);
    recordCacheExpiration(category);
  }

  const idbRec = await getStoreRecord<T>(policy.store, key);
  if (idbRec && idbRec.version === policy.version) {
    if (idbRec.expiresAt > now || options?.allowExpired) {
      idbRec.lastAccessedAt = now;
      l1MemoryStore.set(key, idbRec);
      const isFresh = idbRec.softRefreshAt > now;
      recordCacheHit(category);
      setCategoryFreshness(category, {
        freshness: isFresh ? 'fresh' : 'stale',
        updatedAt: new Date(idbRec.savedAt).toISOString(),
        source: 'indexeddb',
      });
      return {
        data: idbRec.data,
        freshness: isFresh ? 'fresh' : 'stale',
        savedAt: idbRec.savedAt,
        updatedAtIso: new Date(idbRec.savedAt).toISOString(),
        source: 'indexeddb',
      };
    }
    await deleteStoreRecord(policy.store, key);
    recordCacheExpiration(category);
  }

  // Transparent migration from existing V2.1 snapshot storage if L2 is cold
  const legacyData = hydrateFromLegacySnapshot<T>(category, options?.uid);
  if (legacyData !== null) {
    const savedAt = now - Math.min(policy.softTtlMs + 1000, policy.maxRetentionMs / 2);
    const seeded: StoredCacheRecord<T> = {
      key,
      store: policy.store,
      ...(policy.store === 'userCache' && options?.uid ? { uid: options.uid } : {}),
      category,
      data: legacyData,
      savedAt,
      lastAccessedAt: now,
      softRefreshAt: savedAt + policy.softTtlMs,
      expiresAt: savedAt + policy.maxRetentionMs,
      version: policy.version,
      bytesEstimate: estimateBytes(legacyData),
      priority: policy.priority,
    };
    l1MemoryStore.set(key, seeded);
    await putStoreRecord(seeded);
    recordCacheHit(category);
    setCategoryFreshness(category, {
      freshness: 'stale',
      updatedAt: new Date(savedAt).toISOString(),
      source: 'indexeddb',
    });
    return {
      data: legacyData,
      freshness: 'stale',
      savedAt,
      updatedAtIso: new Date(savedAt).toISOString(),
      source: 'indexeddb',
    };
  }

  recordCacheMiss(category);
  return null;
}

async function prunePublicProfilesLimit(): Promise<void> {
  try {
    const records = await listStoreRecords('publicCache');
    const profileRecs = records
      .filter((r) => r.category === 'publicUserProfiles')
      .sort((a, b) => (a.lastAccessedAt || a.savedAt) - (b.lastAccessedAt || b.savedAt));
    if (profileRecs.length <= MAX_PUBLIC_PROFILE_CACHE_ENTRIES) return;
    const toRemove = profileRecs.slice(0, profileRecs.length - MAX_PUBLIC_PROFILE_CACHE_ENTRIES);
    for (const rec of toRemove) {
      l1MemoryStore.delete(rec.key);
      await deleteStoreRecord('publicCache', rec.key);
    }
  } catch {
    // ignore pruning error
  }
}

export async function setCachedCategory<T>(
  category: CacheCategory,
  data: T,
  options?: { uid?: string; subKey?: string; customSoftTtlMs?: number }
): Promise<void> {
  const policy = CACHE_POLICIES[category];
  if (policy.store === 'userCache' && !options?.uid) {
    return;
  }

  const cleanData = sanitizeCategoryData(category, data);
  const now = Date.now();
  const softTtl = options?.customSoftTtlMs ?? policy.softTtlMs;
  const key = buildKey(policy.store, category, options?.uid, options?.subKey);

  const record: StoredCacheRecord<T> = {
    key,
    store: policy.store,
    ...(policy.store === 'userCache' && options?.uid ? { uid: options.uid } : {}),
    category,
    data: cleanData,
    savedAt: now,
    lastAccessedAt: now,
    softRefreshAt: now + softTtl,
    expiresAt: now + policy.maxRetentionMs,
    version: policy.version,
    bytesEstimate: estimateBytes(cleanData),
    priority: policy.priority,
  };

  l1MemoryStore.set(key, record);
  await putStoreRecord(record);
  if (!options?.subKey) {
    mirrorToSyncSnapshot(category, cleanData, options?.uid);
  }
  if (category === 'publicUserProfiles') {
    await prunePublicProfilesLimit();
  }
  setCategoryFreshness(category, {
    freshness: 'fresh',
    updatedAt: new Date(now).toISOString(),
    source: 'network',
  });
}

export async function patchCachedCategory<T>(
  category: CacheCategory,
  updater: (current: T | null) => T | null,
  options?: { uid?: string; subKey?: string; preserveFreshness?: boolean }
): Promise<T | null> {
  const existing = await getCachedCategory<T>(category, {
    uid: options?.uid,
    subKey: options?.subKey,
    allowExpired: true,
  });
  const next = updater(existing ? existing.data : null);
  if (next === null || next === undefined) return null;
  await setCachedCategory(category, next, {
    uid: options?.uid,
    subKey: options?.subKey,
  });
  return next;
}

export async function markCategoryStale(
  category: CacheCategory,
  options?: { uid?: string; subKey?: string }
): Promise<void> {
  const policy = CACHE_POLICIES[category];
  if (policy.store === 'userCache' && !options?.uid) {
    // Mark matching category entries in userCache stale without deleting data
    for (const [key, rec] of Array.from(l1MemoryStore.entries())) {
      if (rec.category === category) {
        const updated = { ...rec, softRefreshAt: 0 };
        l1MemoryStore.set(key, updated);
        await putStoreRecord(updated).catch(() => {});
      }
    }
    const idbRecords = await listStoreRecords(policy.store).catch(() => []);
    for (const rec of idbRecords) {
      if (rec.category === category && rec.softRefreshAt > 0) {
        const updated = { ...rec, softRefreshAt: 0 };
        l1MemoryStore.set(rec.key, updated);
        await putStoreRecord(updated).catch(() => {});
      }
    }
    setCategoryFreshness(category, { freshness: 'stale', source: 'indexeddb' });
    return;
  }

  const key = buildKey(policy.store, category, options?.uid, options?.subKey);
  const existingMem = l1MemoryStore.get(key);
  if (existingMem) {
    const updated = { ...existingMem, softRefreshAt: 0 };
    l1MemoryStore.set(key, updated);
    await putStoreRecord(updated).catch(() => {});
    setCategoryFreshness(category, {
      freshness: 'stale',
      updatedAt: new Date(updated.savedAt).toISOString(),
      source: 'memory',
    });
    return;
  }

  const existingIdb = await getStoreRecord(policy.store, key).catch(() => null);
  if (existingIdb) {
    const updated = { ...existingIdb, softRefreshAt: 0 };
    l1MemoryStore.set(key, updated);
    await putStoreRecord(updated).catch(() => {});
    setCategoryFreshness(category, {
      freshness: 'stale',
      updatedAt: new Date(updated.savedAt).toISOString(),
      source: 'indexeddb',
    });
  }
}

export async function touchCachedCategoryFreshness(
  category: CacheCategory,
  options?: { uid?: string; subKey?: string; customSoftTtlMs?: number }
): Promise<void> {
  const policy = CACHE_POLICIES[category];
  if (policy.store === 'userCache' && !options?.uid) return;
  const key = buildKey(policy.store, category, options?.uid, options?.subKey);
  const existing =
    l1MemoryStore.get(key) || (await getStoreRecord(policy.store, key).catch(() => null));
  if (!existing) return;
  const now = Date.now();
  const softTtl = options?.customSoftTtlMs ?? policy.softTtlMs;
  const updated: StoredCacheRecord<any> = {
    ...existing,
    lastAccessedAt: now,
    softRefreshAt: now + softTtl,
    expiresAt: now + policy.maxRetentionMs,
  };
  l1MemoryStore.set(key, updated);
  await putStoreRecord(updated).catch(() => {});
  setCategoryFreshness(category, {
    freshness: 'fresh',
    updatedAt: new Date(updated.savedAt).toISOString(),
    source: 'indexeddb',
  });
}

export function computeStaticVersionTag(payload: unknown): string {
  try {
    const raw = JSON.stringify(payload ?? null) || 'null';
    let hash = 2166136261;
    for (let i = 0; i < raw.length; i++) {
      hash ^= raw.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `fnv1a_${(hash >>> 0).toString(16)}`;
  } catch {
    return `ts_${Date.now()}`;
  }
}

export async function invalidateCachedCategory(
  category?: CacheCategory,
  options?: { uid?: string; subKey?: string }
): Promise<void> {
  if (!category) {
    l1MemoryStore.clear();
    return;
  }
  const policy = CACHE_POLICIES[category];
  if (options?.uid || options?.subKey || policy.store === 'publicCache') {
    const prefix = buildKey(policy.store, category, options?.uid, options?.subKey);
    for (const key of Array.from(l1MemoryStore.keys())) {
      if (key === prefix || key.startsWith(`${prefix}:`)) {
        l1MemoryStore.delete(key);
        await deleteStoreRecord(policy.store, key);
      }
    }
    // Also remove from IndexedDB even if not currently loaded in L1 memory
    if (!options?.subKey && policy.store === 'publicCache') {
      const idbRecords = await listStoreRecords(policy.store).catch(() => []);
      for (const rec of idbRecords) {
        if (rec.category === category && (rec.key === prefix || rec.key.startsWith(`${prefix}:`))) {
          await deleteStoreRecord(policy.store, rec.key);
        }
      }
    } else {
      await deleteStoreRecord(policy.store, prefix);
    }

    const metaKeyPrefix =
      policy.store === 'userCache'
        ? options?.subKey
          ? `sync_meta:${(options?.uid || '').trim()}:${category}:${options.subKey}`
          : `sync_meta:${(options?.uid || '').trim()}:${category}`
        : options?.subKey
        ? `sync_meta:${category}:${options.subKey}`
        : `sync_meta:${category}`;
    const metaRecs = await listMetaRecords().catch(() => []);
    for (const mRec of metaRecs) {
      if (
        mRec.category === category &&
        (mRec.key === metaKeyPrefix || mRec.key.startsWith(`${metaKeyPrefix}:`))
      ) {
        await deleteMetaRecord(mRec.key).catch(() => {});
      }
    }
    return;
  }
  for (const [key, rec] of Array.from(l1MemoryStore.entries())) {
    if (rec.category === category) {
      l1MemoryStore.delete(key);
      await deleteStoreRecord(policy.store, key);
    }
  }
  const idbRecords = await listStoreRecords(policy.store).catch(() => []);
  for (const rec of idbRecords) {
    if (rec.category === category) {
      await deleteStoreRecord(policy.store, rec.key);
    }
  }
  const metaRecs = await listMetaRecords().catch(() => []);
  for (const mRec of metaRecs) {
    if (mRec.category === category) {
      await deleteMetaRecord(mRec.key).catch(() => {});
    }
  }
}

export interface ReadOrFetchOptions<T> {
  category: CacheCategory;
  uid?: string;
  subKey?: string;
  force?: boolean;
  emptyIsValid?: boolean;
  isValidResult?: (value: T) => boolean;
  fetcher: () => Promise<T>;
}

function defaultIsValidResult<T>(value: T, emptyIsValid: boolean): boolean {
  if (value === null || value === undefined) return false;
  if (!emptyIsValid && Array.isArray(value) && value.length === 0) return false;
  return true;
}

export async function readOrFetchCategory<T>(
  options: ReadOrFetchOptions<T>
): Promise<{
  data: T;
  fromCache: boolean;
  freshness: DataFreshness;
  updatedAt?: string;
}> {
  const { category, uid, subKey, force = false, emptyIsValid = true, isValidResult, fetcher } = options;
  const policy = CACHE_POLICIES[category];
  const key = buildKey(policy.store, category, uid, subKey);

  const cached = await getCachedCategory<T>(category, { uid, subKey });
  const isCachedValid = cached
    ? isValidResult
      ? isValidResult(cached.data)
      : defaultIsValidResult(cached.data, emptyIsValid)
    : false;
  if (cached && cached.freshness === 'fresh' && isCachedValid && !force) {
    return {
      data: cached.data,
      fromCache: true,
      freshness: 'fresh',
      updatedAt: cached.updatedAtIso,
    };
  }

  const existingFlight = inFlightRequests.get(key);
  if (existingFlight) {
    recordDeduplicatedRequest();
    const resData = (await existingFlight) as T;
    return {
      data: resData,
      fromCache: false,
      freshness: 'fresh',
      updatedAt: new Date().toISOString(),
    };
  }

  const flight = (async () => {
    try {
      const fresh = await fetcher();
      const valid = isValidResult
        ? isValidResult(fresh)
        : defaultIsValidResult(fresh, emptyIsValid);

      if (valid) {
        await setCachedCategory(category, fresh, { uid, subKey });
        return fresh;
      }

      // Guard against clobbering good existing cache with empty/partial failed response
      if (cached) {
        setCategoryFreshness(category, {
          freshness: 'stale',
          updatedAt: cached.updatedAtIso,
          source: cached.source,
        });
        return cached.data;
      }

      return fresh;
    } catch (err) {
      if (cached) {
        setCategoryFreshness(category, {
          freshness: 'stale',
          updatedAt: cached.updatedAtIso,
          source: cached.source,
        });
        return cached.data;
      }
      throw err;
    } finally {
      inFlightRequests.delete(key);
    }
  })();

  inFlightRequests.set(key, flight);
  const data = await flight;
  return {
    data,
    fromCache: false,
    freshness: cached && data === cached.data ? 'stale' : 'fresh',
    updatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Instant Personalized Display Hint (Sanitized, Zero Tokens, Zero Admin Escalation)
// ---------------------------------------------------------------------------

export function persistActiveDisplayProfileHint(user: Partial<User> | null | undefined): void {
  const uid = user?.id || user?.firebaseUid;
  if (!uid) return;
  const fullName = (user.fullName || '').trim();
  const firstName = fullName.split(/\s+/)[0] || '';
  if (!fullName || !firstName) return;

  const hint: PersistedDisplayProfileHint = {
    uid,
    firstName,
    fullName,
    ...(sanitizeMediaUrl(user.profileImageUrl)
      ? { profileImageUrl: sanitizeMediaUrl(user.profileImageUrl) }
      : {}),
    ...(sanitizeMediaUrl(user.avatarUrl) ? { avatarUrl: sanitizeMediaUrl(user.avatarUrl) } : {}),
    ...(typeof user.bio === 'string' ? { bio: user.bio.trim().slice(0, 500) } : {}),
    ...(user.membershipCategory ? { membershipCategory: user.membershipCategory } : {}),
    verifiedActionsCount: Number(user.verifiedActionsCount) || 0,
    verifiedPoints: Number(user.verifiedPoints) || 0,
    verifiedReusableBagUses: Number(user.verifiedReusableBagUses) || 0,
    verifiedBagsAvoided: Number(user.verifiedBagsAvoided) || 0,
    verifiedCo2eAvoidedGramsMin: Number(user.verifiedCo2eAvoidedGramsMin) || 0,
    verifiedCo2eAvoidedGramsMax: Number(user.verifiedCo2eAvoidedGramsMax) || 0,
    ...(typeof user.streakCount === 'number' ? { streakCount: user.streakCount } : {}),
    ...(user.termsAccepted === true ? { termsAccepted: true } : {}),
    ...(user.termsVersion ? { termsVersion: user.termsVersion } : {}),
    ...(user.termsAcceptedAt ? { termsAcceptedAt: user.termsAcceptedAt } : {}),
    savedAt: new Date().toISOString(),
  };

  writeSafeJson(DISPLAY_SESSION_HINT_KEY, hint);
}

export function readActiveDisplayProfileHint(): PersistedDisplayProfileHint | null {
  const hint = readSafeJson<PersistedDisplayProfileHint>(DISPLAY_SESSION_HINT_KEY);
  if (!hint || !hint.uid || !hint.fullName) return null;
  const savedMs = Date.parse(hint.savedAt || '');
  if (!Number.isFinite(savedMs) || Date.now() - savedMs > DISPLAY_HINT_MAX_AGE_MS) {
    removeSafeKey(DISPLAY_SESSION_HINT_KEY);
    return null;
  }
  return hint;
}

export function buildOptimisticDisplayUser(hint: PersistedDisplayProfileHint): User {
  const bioState = readLocalBioStateSync(hint.uid);
  const resolvedBio = bioState
    ? bioState.bio
    : typeof hint.bio === 'string'
    ? hint.bio
    : undefined;
  return {
    id: hint.uid,
    firebaseUid: hint.uid,
    email: '',
    fullName: hint.fullName,
    // Always start display-only hydration as standard member; Firebase Auth verification grants elevated roles
    role: 'REGISTERED_USER',
    accountStatus: 'ACTIVE',
    profileImageUrl: hint.profileImageUrl,
    avatarUrl: hint.avatarUrl,
    ...(resolvedBio !== undefined ? { bio: resolvedBio } : {}),
    membershipCategory: hint.membershipCategory,
    termsAccepted: hint.termsAccepted,
    termsVersion: hint.termsVersion,
    termsAcceptedAt: hint.termsAcceptedAt,
    verifiedActionsCount: hint.verifiedActionsCount,
    verifiedPoints: hint.verifiedPoints,
    verifiedReusableBagUses: hint.verifiedReusableBagUses,
    verifiedBagsAvoided: hint.verifiedBagsAvoided,
    verifiedCo2eAvoidedGramsMin: hint.verifiedCo2eAvoidedGramsMin,
    verifiedCo2eAvoidedGramsMax: hint.verifiedCo2eAvoidedGramsMax,
    ...(typeof hint.streakCount === 'number' ? { streakCount: hint.streakCount } : {}),
    createdAt: hint.savedAt,
  };
}

export function clearActiveDisplayProfileHint(): void {
  removeSafeKey(DISPLAY_SESSION_HINT_KEY);
}

// ---------------------------------------------------------------------------
// Field-Aware Personal Bio Persistence & Conflict Resolution
// ---------------------------------------------------------------------------

const BIO_STATE_STORAGE_PREFIX = 'areuse_bio_state_v1_';

function getBioMetaKey(uid: string): string {
  return `bio_sync_state:${uid}`;
}

export function readLocalBioStateSync(uid?: string | null): LocalBioSyncState | null {
  if (!uid) return null;
  const rec = readSafeJson<LocalBioSyncState>(`${BIO_STATE_STORAGE_PREFIX}${uid}`);
  if (!rec || rec.uid !== uid) return null;
  return rec;
}

export async function readLocalBioState(uid?: string | null): Promise<LocalBioSyncState | null> {
  if (!uid) return null;
  const fromMeta = await getMetaRecord<LocalBioSyncState>(getBioMetaKey(uid)).catch(() => null);
  const fromDisk = readLocalBioStateSync(uid);
  if (fromMeta && fromDisk) {
    return (fromMeta.bioUpdatedAt || 0) >= (fromDisk.bioUpdatedAt || 0) ? fromMeta : fromDisk;
  }
  return fromMeta || fromDisk || null;
}

export async function recordLocalBioChange(
  uid: string,
  bio: string,
  options?: { pendingSync?: boolean; updatedAtMs?: number }
): Promise<LocalBioSyncState> {
  const cleanBio = typeof bio === 'string' ? bio.trim().slice(0, 500) : '';
  const now = options?.updatedAtMs ?? Date.now();
  const state: LocalBioSyncState = {
    key: getBioMetaKey(uid),
    store: 'meta',
    uid,
    bio: cleanBio,
    bioUpdatedAt: now,
    cleared: cleanBio.length === 0,
    pendingSync: Boolean(options?.pendingSync),
  };
  writeSafeJson(`${BIO_STATE_STORAGE_PREFIX}${uid}`, state);
  await putMetaRecord(state).catch(() => {});
  return state;
}

export async function markLocalBioSynced(uid: string, syncedBio?: string): Promise<void> {
  if (!uid) return;
  const existing = await readLocalBioState(uid);
  const finalBio =
    syncedBio !== undefined ? syncedBio.trim().slice(0, 500) : existing?.bio ?? '';
  const next: LocalBioSyncState = {
    key: getBioMetaKey(uid),
    store: 'meta',
    uid,
    bio: finalBio,
    bioUpdatedAt: existing?.bioUpdatedAt || Date.now(),
    cleared: finalBio.length === 0,
    pendingSync: false,
  };
  writeSafeJson(`${BIO_STATE_STORAGE_PREFIX}${uid}`, next);
  await putMetaRecord(next).catch(() => {});
}

export function resolveAuthoritativeBio(params: {
  remoteUser?: Partial<User> | null;
  cachedUser?: Partial<User> | null;
  fallbackUser?: Partial<User> | null;
  localBioState?: LocalBioSyncState | null;
  queuedBio?: string | undefined;
}): string | undefined {
  const { remoteUser, cachedUser, fallbackUser, localBioState, queuedBio } = params;

  // 1. Un-synced offline/quota bio update in actionQueue always takes highest precedence
  if (queuedBio !== undefined) {
    return queuedBio;
  }

  // 2. Local bio pending cloud retry takes precedence over remote
  if (localBioState?.pendingSync) {
    return localBioState.bio;
  }

  const remoteUpdatedMs =
    typeof remoteUser?.updatedAt === 'string' && remoteUser.updatedAt.trim()
      ? Date.parse(remoteUser.updatedAt) || 0
      : 0;
  const hasRemoteBioProp = remoteUser !== null && remoteUser !== undefined && remoteUser.bio !== undefined;
  const remoteBio = typeof remoteUser?.bio === 'string' ? remoteUser.bio : undefined;

  // 3. Respect recent intentional local deletion over stale remote snapshots
  if (
    localBioState?.cleared === true &&
    localBioState.bioUpdatedAt > 0 &&
    (!remoteUpdatedMs || localBioState.bioUpdatedAt >= remoteUpdatedMs)
  ) {
    return '';
  }

  // 4. Non-empty remote bio wins when remote is newer or no local non-empty override applies
  if (typeof remoteBio === 'string' && remoteBio.trim().length > 0) {
    if (
      localBioState &&
      !localBioState.cleared &&
      localBioState.bio.trim().length > 0 &&
      remoteUpdatedMs > 0 &&
      localBioState.bioUpdatedAt > remoteUpdatedMs
    ) {
      return localBioState.bio;
    }
    return remoteBio;
  }

  // 5. Handle remote bio === '' vs partial/missing remote field
  if (hasRemoteBioProp && remoteBio === '') {
    // Only allow empty remote bio to wipe a non-empty local/cached bio if remote has a newer explicit updatedAt
    const localNonEmpty =
      (!localBioState?.cleared && localBioState?.bio?.trim()) ||
      cachedUser?.bio?.trim() ||
      fallbackUser?.bio?.trim() ||
      '';
    if (!localNonEmpty) {
      return '';
    }
    if (remoteUpdatedMs > (localBioState?.bioUpdatedAt || 0) && (!localBioState || remoteUpdatedMs > localBioState.bioUpdatedAt)) {
      return '';
    }
    return localBioState && !localBioState.cleared && localBioState.bio.trim()
      ? localBioState.bio
      : cachedUser?.bio ?? fallbackUser?.bio ?? '';
  }

  // 6. Remote omitted bio (partial/skeleton record): preserve local state -> cached -> fallback
  if (localBioState && !localBioState.cleared && localBioState.bio.trim().length > 0) {
    return localBioState.bio;
  }
  if (cachedUser?.bio !== undefined) {
    return cachedUser.bio;
  }
  if (fallbackUser?.bio !== undefined) {
    return fallbackUser.bio;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Strict Session / Account Isolation Cleanup
// ---------------------------------------------------------------------------

function removeUserDraftKeys(uid?: string | null): void {
  const prefixes = [
    'areuse_draft_proof_v1_',
    'areuse_draft_connect_v1_',
    'areuse_draft_profile_v1_',
    BIO_STATE_STORAGE_PREFIX,
  ];
  if (uid) {
    prefixes.forEach((prefix) => removeSafeKey(`${prefix}${uid}`));
    return;
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      for (let i = window.localStorage.length - 1; i >= 0; i--) {
        const key = window.localStorage.key(i);
        if (key && prefixes.some((prefix) => key.startsWith(prefix))) {
          removeSafeKey(key);
        }
      }
    }
  } catch {
    // ignore storage errors
  }
}

export async function clearUserLocalData(uid?: string | null): Promise<void> {
  clearActiveDisplayProfileHint();
  removeUserDraftKeys(uid);

  for (const [key, rec] of Array.from(l1MemoryStore.entries())) {
    if (rec.store === 'userCache' && (!uid || rec.uid === uid || key.startsWith(`${uid}:`))) {
      l1MemoryStore.delete(key);
    }
  }

  if (uid) {
    removeUserSnapshot(uid);
    await clearUserCacheByUid(uid);
  } else {
    clearAllUserSnapshots();
    await clearAllUserCacheStore();
  }
}

export async function clearAllUserLocalData(): Promise<void> {
  clearActiveDisplayProfileHint();
  removeUserDraftKeys();
  for (const [key, rec] of Array.from(l1MemoryStore.entries())) {
    if (rec.store === 'userCache') {
      l1MemoryStore.delete(key);
    }
  }
  clearAllUserSnapshots();
  await clearAllUserCacheStore();
}
