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
  runTransaction,
  arrayUnion,
} from 'firebase/firestore';
import { db, auth } from './firebaseConfig';
import {
  User,
  ProofSubmission,
  Challenge,
  Prize,
  CommunityPost,
  ImpactSettings,
  OrganizationProfile,
  DEFAULT_ORGANIZATION_PROFILE,
  PaymentSettings,
  LeaderboardEntry,
  AdminUserRecord,
  SystemStats,
  AppNotification,
  PeerReviewDecision,
  PeerReviewVote,
  PeerReviewQueueItem,
  PointsTransaction,
} from '../../types';
import {
  computeSevenDayEndDate,
  isChallengeExpired,
  isChallengeExpiringSoon,
  getChallengeRemainingLabel,
} from '../../utils/challengeUtils';

function warnFirestore(context: string, error: unknown) {
  console.warn(`[Firestore] ${context}:`, error);
}

function stripOversizedDataUrls<T extends Record<string, any>>(payload: T): T {
  const result: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (
      typeof v === 'string' &&
      (v.startsWith('data:image/') || v.startsWith('data:video/')) &&
      v.length > 1024
    ) {
      continue;
    }
    result[k] = v;
  }
  return result as T;
}

// Short-lived in-memory cache + in-flight deduplication to avoid duplicate collection reads
const FS_CACHE_TTL_MS = 20_000;
const fsValueCache = new Map<string, { value: any; expiresAt: number }>();
const fsInFlightCache = new Map<string, Promise<any>>();

async function cachedFirestoreRead<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const cached = fsValueCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.value as T;
  }
  const existingFlight = fsInFlightCache.get(key);
  if (existingFlight) {
    return existingFlight as Promise<T>;
  }
  const promise = fetcher()
    .then((res) => {
      fsValueCache.set(key, { value: res, expiresAt: Date.now() + FS_CACHE_TTL_MS });
      fsInFlightCache.delete(key);
      return res;
    })
    .catch((err) => {
      fsInFlightCache.delete(key);
      throw err;
    });
  fsInFlightCache.set(key, promise);
  return promise;
}

export function invalidateFirestoreCache(keyPrefix?: string): void {
  if (!keyPrefix) {
    fsValueCache.clear();
    return;
  }
  for (const key of Array.from(fsValueCache.keys())) {
    if (key.startsWith(keyPrefix)) {
      fsValueCache.delete(key);
    }
  }
}

/**
 * Validates connection to Firestore server on application load safely
 */
export async function testFirestoreConnection(): Promise<boolean> {
  if (!db) {
    return false;
  }
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error: any) {
    if (
      error?.code === 'unavailable' ||
      (error instanceof Error &&
        (error.message.includes('the client is offline') ||
          error.message.includes('unavailable') ||
          error.message.includes('Could not reach Cloud Firestore')))
    ) {
      console.warn('[Firestore] Backend connection initializing or offline mode active.');
      return false;
    }
    return true;
  }
}

// ----------------------------------------------------
// USERS COLLECTION
// ----------------------------------------------------

const OWNER_PROFILE_UPDATE_KEYS = [
  'fullName',
  'profileImageUrl',
  'avatarUrl',
  'bio',
  'membershipCategory',
  'termsAccepted',
  'termsVersion',
  'termsAcceptedAt',
  'pushNotificationsEnabled',
  'firebaseUid',
] as const;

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

export async function fetchImpactSettingsFromFirestore(): Promise<ImpactSettings> {
  const defaults: ImpactSettings = {
    bagsInOneReusable: 10,
    co2eMinGramsPerBag: 15,
    co2eMaxGramsPerBag: 33,
    pointsPerApprovedAction: 10,
    updatedAt: '',
    updatedBy: 'SYSTEM',
  };
  if (!db) return defaults;
  try {
    return await cachedFirestoreRead('impactSettings', async () => {
      const [primarySnap, legacySnap] = await Promise.all([
        getDoc(doc(db!, 'settings', 'impactSettings')),
        getDoc(doc(db!, 'settings', 'impact')).catch(() => null),
      ]);
      const primaryData = primarySnap?.exists() ? (primarySnap.data() as Partial<ImpactSettings>) : {};
      const legacyData = legacySnap?.exists() ? (legacySnap.data() as Partial<ImpactSettings>) : {};
      const merged = { ...legacyData, ...primaryData };
      return {
        bagsInOneReusable: Number(merged.bagsInOneReusable) || defaults.bagsInOneReusable,
        co2eMinGramsPerBag: Number(merged.co2eMinGramsPerBag) || defaults.co2eMinGramsPerBag,
        co2eMaxGramsPerBag: Number(merged.co2eMaxGramsPerBag) || defaults.co2eMaxGramsPerBag,
        pointsPerApprovedAction: Number(merged.pointsPerApprovedAction) || defaults.pointsPerApprovedAction,
        updatedAt: merged.updatedAt || defaults.updatedAt,
        updatedBy: merged.updatedBy || defaults.updatedBy,
      };
    });
  } catch (err) {
    warnFirestore('fetchImpactSettings error', err);
    return defaults;
  }
}

export async function saveUserToFirestore(user: User): Promise<void> {
  if (!db || !user?.id) return;
  try {
    const userRef = doc(db, 'users', user.id);
    const existingSnap = await getDoc(userRef).catch(() => null);

    if (!existingSnap || !existingSnap.exists()) {
      const cleanEmail = (user.email || '').toLowerCase().trim();
      const safeFullName =
        user.fullName && user.fullName.trim()
          ? user.fullName.trim().slice(0, 100)
          : cleanEmail.split('@')[0] || 'Movement Member';

      await setDoc(
        userRef,
        stripOversizedDataUrls({
          fullName: safeFullName,
          email: cleanEmail,
          role: user.role || 'REGISTERED_USER',
          accountStatus: user.accountStatus || 'ACTIVE',
          createdAt: user.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          verifiedActionsCount: user.verifiedActionsCount || 0,
          verifiedPoints: user.verifiedPoints || 0,
          verifiedReusableBagUses: user.verifiedReusableBagUses || 0,
          verifiedBagsAvoided: user.verifiedBagsAvoided || 0,
          verifiedCo2eAvoidedGramsMin: user.verifiedCo2eAvoidedGramsMin || 0,
          verifiedCo2eAvoidedGramsMax: user.verifiedCo2eAvoidedGramsMax || 0,
          ...(user.profileImageUrl ? { profileImageUrl: user.profileImageUrl } : {}),
          ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
          ...(user.bio !== undefined ? { bio: user.bio } : {}),
          ...(user.firebaseUid ? { firebaseUid: user.firebaseUid } : {}),
          ...(user.adminStatus ? { adminStatus: user.adminStatus } : {}),
          ...(user.membershipCategory ? { membershipCategory: user.membershipCategory } : {}),
          ...(user.termsAccepted !== undefined ? { termsAccepted: user.termsAccepted } : {}),
          ...(user.termsVersion ? { termsVersion: user.termsVersion } : {}),
          ...(user.termsAcceptedAt ? { termsAcceptedAt: user.termsAcceptedAt } : {}),
          ...(user.pushNotificationsEnabled !== undefined
            ? { pushNotificationsEnabled: user.pushNotificationsEnabled }
            : {}),
        }),
        { merge: true }
      );
      return;
    }

    // Existing Firestore user document: NEVER overwrite verified stats with 0 or downgrade real profile fields!
    const existingData = existingSnap.data() as Partial<User>;
    const safeUpdate: Record<string, any> = {};

    if (
      user.fullName &&
      !isGenericDisplayName(user.fullName, user.email) &&
      (isGenericDisplayName(existingData.fullName, existingData.email || user.email) ||
        user.fullName !== existingData.fullName)
    ) {
      safeUpdate.fullName = user.fullName.trim().slice(0, 100);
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
    if (user.membershipCategory && !existingData.membershipCategory) {
      safeUpdate.membershipCategory = user.membershipCategory;
    }
    if (user.termsAccepted && !existingData.termsAccepted) {
      safeUpdate.termsAccepted = true;
    }
    if (user.termsVersion && user.termsVersion !== existingData.termsVersion && user.termsAccepted) {
      safeUpdate.termsVersion = user.termsVersion;
    }
    if (user.termsAcceptedAt && !existingData.termsAcceptedAt) {
      safeUpdate.termsAcceptedAt = user.termsAcceptedAt;
    }
    if (
      user.pushNotificationsEnabled !== undefined &&
      existingData.pushNotificationsEnabled === undefined
    ) {
      safeUpdate.pushNotificationsEnabled = user.pushNotificationsEnabled;
    }

    if (Object.keys(safeUpdate).length > 0) {
      safeUpdate.updatedAt = new Date().toISOString();
      await updateDoc(userRef, stripOversizedDataUrls(safeUpdate));
    }
  } catch (err) {
    warnFirestore('Note on saving user doc to Firestore', err);
  }
}

/**
 * Strictly updates allowlisted owner-writable profile / onboarding fields in Firestore.
 * Re-throws real errors so onboarding / profile forms never fail silently.
 */
export async function updateUserProfileFieldsInFirestore(
  userId: string,
  updates: Partial<User>,
  fallbackUser?: Partial<User>
): Promise<void> {
  if (!db || !userId) throw new Error('Database or user identifier unavailable.');

  const userRef = doc(db, 'users', userId);
  const existingSnap = await getDoc(userRef);

  if (!existingSnap.exists()) {
    const cleanEmail = (fallbackUser?.email || auth?.currentUser?.email || '').toLowerCase().trim();
    const initName =
      (updates.fullName || fallbackUser?.fullName || auth?.currentUser?.displayName || '').trim() ||
      cleanEmail.split('@')[0] ||
      'Movement Member';

    await setDoc(
      userRef,
      stripOversizedDataUrls({
        fullName: initName.slice(0, 100),
        email: cleanEmail,
        role: fallbackUser?.role || 'REGISTERED_USER',
        accountStatus: fallbackUser?.accountStatus || 'ACTIVE',
        createdAt: fallbackUser?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        firebaseUid: fallbackUser?.firebaseUid || userId,
        verifiedActionsCount: 0,
        verifiedPoints: 0,
        verifiedReusableBagUses: 0,
        verifiedBagsAvoided: 0,
        verifiedCo2eAvoidedGramsMin: 0,
        verifiedCo2eAvoidedGramsMax: 0,
        ...(updates.membershipCategory ? { membershipCategory: updates.membershipCategory } : {}),
        ...(updates.termsAccepted !== undefined ? { termsAccepted: updates.termsAccepted } : {}),
        ...(updates.termsVersion ? { termsVersion: updates.termsVersion } : {}),
        ...(updates.termsAcceptedAt ? { termsAcceptedAt: updates.termsAcceptedAt } : {}),
        ...(updates.profileImageUrl !== undefined ? { profileImageUrl: updates.profileImageUrl } : {}),
        ...(updates.avatarUrl !== undefined ? { avatarUrl: updates.avatarUrl } : {}),
        ...(updates.bio !== undefined ? { bio: String(updates.bio).slice(0, 1000) } : {}),
      })
    );
    return;
  }

  const safePayload: Record<string, any> = {};
  const updatesRecord = updates as Record<string, any>;
  for (const key of OWNER_PROFILE_UPDATE_KEYS) {
    if (updatesRecord[key] !== undefined) {
      if (key === 'fullName') {
        const cleanName = String(updatesRecord.fullName || '').trim().slice(0, 100);
        if (cleanName) safePayload.fullName = cleanName;
      } else if (key === 'bio') {
        safePayload.bio = String(updatesRecord.bio || '').slice(0, 1000);
      } else {
        safePayload[key] = updatesRecord[key];
      }
    }
  }
  safePayload.updatedAt = new Date().toISOString();

  await updateDoc(userRef, stripOversizedDataUrls(safePayload));
}

export async function getUserByEmailFromFirestore(email: string): Promise<User | null> {
  if (!db || !email) return null;
  const cleanEmail = email.toLowerCase().trim();
  try {
    const snap = await getDocs(query(collection(db, 'users'), where('email', '==', cleanEmail), limit(1)));
    if (!snap.empty) {
      const d = snap.docs[0];
      return { id: d.id, ...d.data() } as User;
    }
    return null;
  } catch (err) {
    warnFirestore('getUserByEmail error', err);
    return null;
  }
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

    const [settings, challengesList, postsSnap, ledgerSnaps, subSnaps, adminSnap] = await Promise.all([
      fetchImpactSettingsFromFirestore(),
      fetchChallengesFromFirestore().catch(() => [] as Challenge[]),
      getDocs(
        query(collection(db, 'communityPosts'), where('userId', 'in', candidateIds.slice(0, 10)), limit(25))
      ).catch(() => ({
        docs: [],
      })),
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
      getDoc(doc(db, 'admins', user.id)).catch(() => null),
    ]);

    const challengePointsMap = new Map<string, number>();
    challengesList.forEach((ch) => {
      challengePointsMap.set(ch.id, Number(ch.pointsReward) || 15);
    });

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
          (s.actionType === 'USED_REUSABLE_BAG' ? settings.bagsInOneReusable : 1)
      );
      const reusable = Number(
        s.reusableUsesCredited ?? (s.actionType === 'USED_REUSABLE_BAG' ? 1 : 0)
      );
      const co2Min = Number(s.co2eGramsMin ?? s.co2eMinCredited ?? bags * settings.co2eMinGramsPerBag);
      const co2Max = Number(s.co2eGramsMax ?? s.co2eMaxCredited ?? bags * settings.co2eMaxGramsPerBag);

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
    const nextCo2Min = Math.max(Number(user.verifiedCo2eAvoidedGramsMin) || 0, calcCo2Min);
    const nextCo2Max = Math.max(Number(user.verifiedCo2eAvoidedGramsMax) || 0, calcCo2Max);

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

    // Persist restored fields back to Firestore cleanly when appropriate
    const statsNeedRestore =
      nextPoints > (Number(user.verifiedPoints) || 0) ||
      nextActions > (Number(user.verifiedActionsCount) || 0) ||
      nextReusable > (Number(user.verifiedReusableBagUses) || 0) ||
      nextBags > (Number(user.verifiedBagsAvoided) || 0) ||
      nextCo2Min > (Number(user.verifiedCo2eAvoidedGramsMin) || 0);

    const profileNeedsRestore =
      recoveredName !== user.fullName ||
      Boolean(recoveredPhoto && !user.profileImageUrl) ||
      Boolean(recoveredCategory && !user.membershipCategory);

    if (isAdminUser && (statsNeedRestore || profileNeedsRestore)) {
      const restorePayload: Record<string, any> = {
        fullName: recoveredName,
        verifiedPoints: nextPoints,
        verifiedActionsCount: nextActions,
        verifiedReusableBagUses: nextReusable,
        verifiedBagsAvoided: nextBags,
        verifiedCo2eAvoidedGramsMin: nextCo2Min,
        verifiedCo2eAvoidedGramsMax: nextCo2Max,
        updatedAt: new Date().toISOString(),
        ...(recoveredPhoto ? { profileImageUrl: recoveredPhoto } : {}),
        ...(recoveredCategory ? { membershipCategory: recoveredCategory } : {}),
      };
      updateDoc(doc(db, 'users', user.id), restorePayload).catch(() => {});
    } else if (profileNeedsRestore) {
      updateUserProfileFieldsInFirestore(
        user.id,
        {
          fullName: recoveredName,
          ...(recoveredPhoto ? { profileImageUrl: recoveredPhoto } : {}),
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

/**
 * Admin-authorized batch repair: restores cleared verified stats & wiped profile fields
 * across all user documents in Firestore from authoritative approved submissions & posts.
 */
export async function reconcileAllUsersFromSubmissionsInFirestore(): Promise<number> {
  if (!db || !auth?.currentUser) return 0;
  try {
    const [settings, usersSnap, subsSnap, postsSnap, challengesList, adminsSnap] = await Promise.all([
      fetchImpactSettingsFromFirestore(),
      getDocs(query(collection(db, 'users'), limit(200))).catch(() => ({ docs: [] })),
      getDocs(query(collection(db, 'submissions'), limit(300))).catch(() => ({ docs: [] })),
      getDocs(query(collection(db, 'communityPosts'), limit(150))).catch(() => ({ docs: [] })),
      fetchChallengesFromFirestore().catch(() => [] as Challenge[]),
      getDocs(query(collection(db, 'admins'), limit(100))).catch(() => ({ docs: [] })),
    ]);

    const challengePointsMap = new Map<string, number>();
    challengesList.forEach((ch) => {
      challengePointsMap.set(ch.id, Number(ch.pointsReward) || 15);
    });

    const subs = (subsSnap.docs || []).map((d) => ({ id: d.id, ...d.data() } as ProofSubmission));
    const posts = (postsSnap.docs || []).map((d) => d.data() as CommunityPost);
    const adminMap = new Map<string, string>();
    (adminsSnap.docs || []).forEach((d) => {
      const a = d.data() as AdminUserRecord;
      if (a.name && a.userId) adminMap.set(a.userId, a.name);
      if (a.name && a.email) adminMap.set(a.email.toLowerCase().trim(), a.name);
    });

    let repairedCount = 0;

    for (const uDoc of usersSnap.docs || []) {
      const u = { id: uDoc.id, ...uDoc.data() } as User;
      const cleanEmail = (u.email || '').toLowerCase().trim();
      const ids = new Set([u.id, u.firebaseUid].filter(Boolean));

      const userSubs = subs.filter(
        (s) => ids.has(s.userId) || (cleanEmail && (s.userEmail || '').toLowerCase().trim() === cleanEmail)
      );
      const approved = userSubs.filter((s) => s.status === 'APPROVED');
      const userPosts = posts.filter((p) => ids.has(p.userId));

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
            (s.actionType === 'USED_REUSABLE_BAG' ? settings.bagsInOneReusable : 1)
        );
        const reusable = Number(
          s.reusableUsesCredited ?? (s.actionType === 'USED_REUSABLE_BAG' ? 1 : 0)
        );
        const co2Min = Number(s.co2eGramsMin ?? s.co2eMinCredited ?? bags * settings.co2eMinGramsPerBag);
        const co2Max = Number(s.co2eGramsMax ?? s.co2eMaxCredited ?? bags * settings.co2eMaxGramsPerBag);

        calcPoints += pts;
        calcActions += 1;
        calcReusable += reusable;
        calcBags += bags;
        calcCo2Min += co2Min;
        calcCo2Max += co2Max;
      }
      calcPoints = Number(calcPoints.toFixed(2));

      const updates: Record<string, any> = {};

      if (calcPoints > (Number(u.verifiedPoints) || 0)) updates.verifiedPoints = calcPoints;
      if (calcActions > (Number(u.verifiedActionsCount) || 0)) updates.verifiedActionsCount = calcActions;
      if (calcReusable > (Number(u.verifiedReusableBagUses) || 0)) updates.verifiedReusableBagUses = calcReusable;
      if (calcBags > (Number(u.verifiedBagsAvoided) || 0)) updates.verifiedBagsAvoided = calcBags;
      if (calcCo2Min > (Number(u.verifiedCo2eAvoidedGramsMin) || 0)) updates.verifiedCo2eAvoidedGramsMin = calcCo2Min;
      if (calcCo2Max > (Number(u.verifiedCo2eAvoidedGramsMax) || 0)) updates.verifiedCo2eAvoidedGramsMax = calcCo2Max;

      if (isGenericDisplayName(u.fullName, cleanEmail)) {
        const bestName = [
          userSubs.find((s) => !isGenericDisplayName(s.userName, cleanEmail))?.userName,
          userPosts.find((p) => !isGenericDisplayName(p.userName, cleanEmail))?.userName,
          adminMap.get(u.id),
          cleanEmail ? adminMap.get(cleanEmail) : undefined,
        ].find((n) => n && !isGenericDisplayName(n, cleanEmail));
        if (bestName) updates.fullName = bestName.trim().slice(0, 100);
      }

      if (!u.profileImageUrl && !u.avatarUrl) {
        const postImg = userPosts.find((p) => p.userProfileImageUrl || p.userAvatarUrl);
        if (postImg?.userProfileImageUrl || postImg?.userAvatarUrl) {
          updates.profileImageUrl = postImg.userProfileImageUrl || postImg.userAvatarUrl;
        }
      }

      if (!u.membershipCategory) {
        const postCat = userPosts.find((p) => p.userMembershipCategory)?.userMembershipCategory;
        if (postCat) updates.membershipCategory = postCat;
      }

      if (Object.keys(updates).length > 0) {
        updates.updatedAt = new Date().toISOString();
        await updateDoc(uDoc.ref, updates).catch(() => {});
        repairedCount += 1;
      }
    }

    return repairedCount;
  } catch (err) {
    console.warn('[Firestore] reconcileAllUsers note:', err);
    return 0;
  }
}

export async function getUserFromFirestore(userId: string): Promise<User | null> {
  if (!db || !userId) return null;
  try {
    const userRef = doc(db, 'users', userId);
    const snap = await getDoc(userRef);
    if (snap.exists()) {
      return { id: snap.id, ...snap.data() } as User;
    }
    return null;
  } catch (err) {
    warnFirestore('getUser error', err);
    return null;
  }
}

export function subscribeToUserDoc(userId: string, callback: (user: Partial<User> | null) => void) {
  if (!db || !userId) return () => {};
  try {
    const userRef = doc(db, 'users', userId);
    return onSnapshot(
      userRef,
      (snap) => {
        if (snap.exists()) {
          callback({ id: snap.id, ...snap.data() } as User);
        } else {
          callback(null);
        }
      },
      (err) => {
        warnFirestore('User doc listener error', err);
      }
    );
  } catch {
    return () => {};
  }
}

// ----------------------------------------------------
// SUBMISSIONS COLLECTION
// ----------------------------------------------------

export async function createSubmissionInFirestore(submission: ProofSubmission): Promise<void> {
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
      status: submission.status,
      submissionCategory: submission.submissionCategory || (submission.challengeId ? 'CHALLENGE' : 'PERSONAL'),
      creditedPoints: submission.creditedPoints ?? 0,
      deductedPoints: submission.deductedPoints ?? 0,
      currentPointsEntitlement: submission.currentPointsEntitlement ?? 0,
      pointsEntitlementStatus: submission.pointsEntitlementStatus || 'NONE',
    };

    const optionalFields: Array<keyof ProofSubmission> = [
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
    ];
    for (const key of optionalFields) {
      if (submission[key] !== undefined) {
        cleanPayload[key] = submission[key];
      }
    }

    await setDoc(subRef, stripOversizedDataUrls(cleanPayload));
  } catch (err) {
    warnFirestore('createSubmission error', err);
  }
}

export async function fetchUserSubmissionsFromFirestore(
  userId: string,
  throwOnError = false
): Promise<ProofSubmission[]> {
  if (!db || !userId) return [];
  try {
    const snap = await getDocs(query(collection(db, 'submissions'), where('userId', '==', userId), limit(100)));
    const results = snap.docs
      .map((d) => ({ id: d.id, ...d.data() } as ProofSubmission))
      .filter((s) => s.userId === userId);
    return results.sort((a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime());
  } catch (err) {
    warnFirestore('fetchUserSubmissions error', err);
    if (throwOnError) throw err;
    return [];
  }
}

// ----------------------------------------------------
// CHALLENGES COLLECTION
// ----------------------------------------------------

const sweptChallengeCycleKeys = new Set<string>();

export async function fetchChallengesFromFirestore(throwOnError = false): Promise<Challenge[]> {
  if (!db) return [];
  try {
    return await cachedFirestoreRead('challenges', async () => {
      const snap = await getDocs(query(collection(db!, 'challenges'), limit(200)));
      const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() } as Challenge));
      const swept = await sweepChallengeExpirationsInFirestore(docs);
      return swept.sort(
        (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
      );
    });
  } catch (err) {
    warnFirestore('fetchChallenges error', err);
    if (throwOnError) throw err;
    return [];
  }
}

export async function sweepChallengeExpirationsInFirestore(challengesList?: Challenge[]): Promise<Challenge[]> {
  const list = challengesList || [];
  if (!db || list.length === 0) return list;

  const now = Date.now();
  const canPersistSweeps = Boolean(auth?.currentUser);
  const updatedList: Challenge[] = [];

  for (const ch of list) {
    const startMs = new Date(ch.startDate).getTime();
    const sevenDayEnd = ch.startDate ? computeSevenDayEndDate(ch.startDate) : ch.endDate;
    let nextStatus = ch.status;
    const cycleKey = `${ch.id}_${ch.renewalCount || 0}`;

    if (ch.status !== 'INACTIVE') {
      if (isChallengeExpired(ch, now)) {
        nextStatus = 'COMPLETED';
        if (ch.status !== 'COMPLETED' && canPersistSweeps && !sweptChallengeCycleKeys.has(`exp_${cycleKey}`)) {
          sweptChallengeCycleKeys.add(`exp_${cycleKey}`);
          await setDoc(
            doc(db, 'challenges', ch.id),
            {
              status: 'COMPLETED',
              endDate: sevenDayEnd,
              expiredAt: new Date(now).toISOString(),
            },
            { merge: true }
          ).catch(() => {});

          await createNotificationInFirestore({
            id: `notif_ALL_chal_expired_${ch.id}_${ch.renewalCount || 0}`,
            userId: 'ALL',
            title: `Challenge Ended: ${ch.title}`,
            message: `The 7-day challenge "${ch.title}" has ended and moved to challenge history.`,
            type: 'CHALLENGE_EXPIRED',
            read: false,
            createdAt: new Date(now).toISOString(),
            linkTab: 'challenges',
            actionLabel: 'View Challenges',
            eventKey: `chal_expired_${ch.id}_${ch.renewalCount || 0}`,
            metadata: { challengeId: ch.id },
          });
        }
      } else if (!Number.isNaN(startMs) && startMs <= now && ch.status === 'UPCOMING') {
        nextStatus = 'ACTIVE';
        if (canPersistSweeps && !sweptChallengeCycleKeys.has(`act_${cycleKey}`)) {
          sweptChallengeCycleKeys.add(`act_${cycleKey}`);
          await setDoc(
            doc(db, 'challenges', ch.id),
            { status: 'ACTIVE', endDate: sevenDayEnd },
            { merge: true }
          ).catch(() => {});
        }
      }

      if (
        nextStatus === 'ACTIVE' &&
        isChallengeExpiringSoon(ch, now) &&
        canPersistSweeps &&
        !sweptChallengeCycleKeys.has(`soon_${cycleKey}`)
      ) {
        sweptChallengeCycleKeys.add(`soon_${cycleKey}`);
        const remaining = getChallengeRemainingLabel(ch, now);
        await createNotificationInFirestore({
          id: `notif_ALL_chal_expiring_${ch.id}_${ch.renewalCount || 0}`,
          userId: 'ALL',
          title: `Challenge Ending Soon: ${ch.title} ⏳`,
          message: `"${ch.title}" expires in ${remaining}. Submit your verified proof before the 7-day window closes!`,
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
      endDate: sevenDayEnd,
      status: nextStatus,
    });
  }

  return updatedList;
}

export async function saveChallengeToFirestore(challenge: Challenge): Promise<void> {
  if (!db || !challenge?.id) return;
  try {
    const startIso = challenge.startDate || new Date().toISOString();
    const sevenDayEnd = computeSevenDayEndDate(startIso);
    const cRef = doc(db, 'challenges', challenge.id);
    await setDoc(
      cRef,
      {
        ...challenge,
        startDate: startIso,
        endDate: sevenDayEnd,
      },
      { merge: true }
    );
    invalidateFirestoreCache('challenges');
  } catch (err) {
    console.warn('[Firestore] saveChallenge error:', err);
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
    if (!snap.exists()) return null;

    const current = { id: snap.id, ...snap.data() } as Challenge;
    const nowIso = new Date().toISOString();
    const nextEnd = computeSevenDayEndDate(nowIso);
    const nextRenewalCount = (current.renewalCount || 0) + 1;

    const updated: Challenge = {
      ...current,
      startDate: nowIso,
      endDate: nextEnd,
      status: 'ACTIVE',
      renewedAt: nowIso,
      renewedBy: adminUser?.email || adminUser?.id || 'admin',
      renewalCount: nextRenewalCount,
    };

    await setDoc(cRef, updated, { merge: true });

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

    invalidateFirestoreCache('challenges');
    return updated;
  } catch (err) {
    console.warn('[Firestore] renewChallenge error:', err);
    return null;
  }
}

// ----------------------------------------------------
// PRIZES COLLECTION
// ----------------------------------------------------

export async function fetchPrizesFromFirestore(throwOnError = false): Promise<Prize[]> {
  if (!db) return [];
  try {
    return await cachedFirestoreRead('prizes', async () => {
      const snap = await getDocs(query(collection(db!, 'prizes'), limit(200)));
      return snap.docs
        .map((d) => ({ id: d.id, ...d.data() } as Prize))
        .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    });
  } catch (err) {
    warnFirestore('fetchPrizes error', err);
    if (throwOnError) throw err;
    return [];
  }
}

export async function savePrizeToFirestore(prize: Prize): Promise<void> {
  if (!db || !prize?.id) return;
  try {
    const pRef = doc(db, 'prizes', prize.id);
    await setDoc(pRef, prize, { merge: true });
    invalidateFirestoreCache('prizes');
  } catch (err) {
    console.warn('[Firestore] savePrize error:', err);
  }
}

// ----------------------------------------------------
// COMMUNITY POSTS COLLECTION
// ----------------------------------------------------

export async function fetchCommunityPostsFromFirestore(throwOnError = false): Promise<CommunityPost[]> {
  if (!db) return [];
  try {
    return await cachedFirestoreRead('communityPosts', async () => {
      const snap = await getDocs(query(collection(db!, 'communityPosts'), limit(200)));
      const docsData = snap.docs.map((d) => ({ id: d.id, ...d.data() } as CommunityPost));

      // Always sort pinned posts to the top, then date descending
      return docsData.sort((a, b) => {
        if (a.isPinned && !b.isPinned) return -1;
        if (!a.isPinned && b.isPinned) return 1;
        return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
      });
    });
  } catch (err) {
    warnFirestore('fetchCommunityPosts error', err);
    if (throwOnError) throw err;
    return [];
  }
}

export async function addCommunityPostToFirestore(post: CommunityPost): Promise<void> {
  if (!db || !post?.id) return;
  try {
    const postRef = doc(db, 'communityPosts', post.id);
    const cleaned = stripOversizedDataUrls(stripUndefinedFields(post as Record<string, any>));
    await setDoc(postRef, cleaned);
    invalidateFirestoreCache('communityPosts');
  } catch (err) {
    warnFirestore('addCommunityPost error', err);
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
    return true;
  } catch (err) {
    console.warn('[Firestore] deleteCommunityPostFromFirestore error:', err);
    return false;
  }
}

// ----------------------------------------------------
// SETTINGS COLLECTION
// ----------------------------------------------------

export async function saveSettingToFirestore(key: string, data: any): Promise<void> {
  if (!db || !key) return;
  try {
    const sRef = doc(db, 'settings', key);
    await setDoc(sRef, stripOversizedDataUrls(data || {}), { merge: true });
    invalidateFirestoreCache(key);
  } catch (err) {
    warnFirestore('saveSetting error', err);
  }
}

export async function fetchSettingFromFirestore<T>(key: string): Promise<T | null> {
  if (!db || !key) return null;
  try {
    const sRef = doc(db, 'settings', key);
    const snap = await getDoc(sRef);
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
  return saveSettingToFirestore('orgProfile', profile);
}

export async function fetchOrgProfileFromFirestore(throwOnError = false): Promise<OrganizationProfile> {
  if (!db) return DEFAULT_ORGANIZATION_PROFILE;
  try {
    return await cachedFirestoreRead('orgProfile', async () => {
      const snap = await getDoc(doc(db!, 'settings', 'orgProfile'));
      const profile = snap.exists() ? (snap.data() as OrganizationProfile) : null;
      if (profile && profile.orgName) {
        return profile;
      }
      return DEFAULT_ORGANIZATION_PROFILE;
    });
  } catch (err) {
    warnFirestore('fetchOrgProfile error', err);
    if (throwOnError) throw err;
    return DEFAULT_ORGANIZATION_PROFILE;
  }
}

// ----------------------------------------------------
// ADMIN SUBMISSIONS MANAGEMENT
// ----------------------------------------------------

export async function fetchAdminSubmissionsFromFirestore(
  statusFilter?: string,
  throwOnError = false
): Promise<ProofSubmission[]> {
  if (!db) return [];
  try {
    let snap;
    if (statusFilter && statusFilter !== 'ALL') {
      try {
        snap = await getDocs(
          query(collection(db, 'submissions'), where('status', '==', statusFilter), limit(200))
        );
      } catch (errFilter) {
        console.warn('[Firestore] Status query failed, falling back to bounded collection read:', errFilter);
        snap = await getDocs(query(collection(db, 'submissions'), limit(200)));
      }
    } else {
      snap = await getDocs(query(collection(db, 'submissions'), limit(200)));
    }

    let results = snap.docs.map((d) => ({ id: d.id, ...d.data() } as ProofSubmission));

    if (statusFilter && statusFilter !== 'ALL') {
      results = results.filter((s) => s.status === statusFilter);
    }

    return results.sort((a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime());
  } catch (err) {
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
    const existingSnap = await getDoc(adminDocRef);
    let resolvedStatus: 'ACTIVE' | 'INACTIVE' = 'ACTIVE';

    if (existingSnap.exists()) {
      const existing = existingSnap.data() as AdminUserRecord;
      // Never re-activate an administrator that was deactivated by the Top Admin
      if (role !== 'TOP_ADMIN' && existing.status === 'INACTIVE') {
        resolvedStatus = 'INACTIVE';
      }
    }

    const adminData: Partial<AdminUserRecord> = {
      adminId: 'adm_' + userId,
      userId,
      email: cleanEmail,
      name: name || cleanEmail.split('@')[0],
      role,
      status: resolvedStatus,
      createdAt: existingSnap.exists() ? (existingSnap.data().createdAt || new Date().toISOString()) : new Date().toISOString(),
      createdBy: existingSnap.exists() ? (existingSnap.data().createdBy || 'SYSTEM_BOOTSTRAP') : 'SYSTEM_BOOTSTRAP',
      creatorEmail: existingSnap.exists() ? (existingSnap.data().creatorEmail || cleanEmail) : cleanEmail,
    };

    await setDoc(adminDocRef, adminData, { merge: true });
    if (cleanEmail && cleanEmail !== userId) {
      await setDoc(doc(db, 'admins', cleanEmail), adminData, { merge: true });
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
    const bagsPerReusable = settings.bagsInOneReusable;
    const co2eMinPerBag = settings.co2eMinGramsPerBag;
    const co2eMaxPerBag = settings.co2eMaxGramsPerBag;
    const personalDefaultPoints = settings.pointsPerApprovedAction;

    let subRef = doc(db, 'submissions', submissionId);
    let preSubSnap = await getDoc(subRef);

    // Ensure target user doc exists / can be located before transaction
    const existingData = preSubSnap.exists()
      ? ({ id: preSubSnap.id, ...preSubSnap.data() } as ProofSubmission)
      : fallbackSubmission || null;

    let resolvedUserId = existingData?.userId || '';
    if (resolvedUserId) {
      const checkUserSnap = await getDoc(doc(db, 'users', resolvedUserId)).catch(() => null);
      if (!checkUserSnap?.exists() && existingData?.userEmail) {
        const userQ = query(
          collection(db, 'users'),
          where('email', '==', existingData.userEmail.toLowerCase().trim()),
          limit(1)
        );
        const uSnap = await getDocs(userQ);
        if (!uSnap.empty) {
          resolvedUserId = uSnap.docs[0].id;
        }
      }
    }

    let challengePointsFallback = existingData?.originalChallengePoints;
    if (existingData?.challengeId && !challengePointsFallback) {
      const chSnap = await getDoc(doc(db, 'challenges', existingData.challengeId)).catch(() => null);
      if (chSnap?.exists()) {
        challengePointsFallback = Number(chSnap.data()?.pointsReward) || 15;
      }
    }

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
      const actorId = reviewerUser?.id || 'admin';
      const actorEmail = reviewerUser?.email || 'admin@movement.org';
      const cleanNote = (reviewData.reviewNote || '').trim();
      const wasPreviouslyRejected = currentSub.status === 'REJECTED' || (currentSub.deductedPoints || 0) > 0;

      const isApproving = reviewData.status === 'APPROVED';
      const targetBags = isApproving
        ? currentSub.actionType === 'USED_REUSABLE_BAG'
          ? bagsPerReusable
          : 1
        : 0;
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

      const overrideRecord =
        reviewData.isOverride || currentSub.peerReviewEnabled
          ? [
              ...(currentSub.overrideHistory || []),
              {
                adminId: actorId,
                adminEmail: actorEmail,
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
        ...(currentSub.peerReviewEnabled || reviewData.isOverride
          ? {
              peerReviewStatus: 'OVERRIDDEN',
              overriddenBy: actorEmail,
              overriddenAt: nowIso,
              overrideNote: cleanNote,
              overrideHistory: overrideRecord,
            }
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
              ? `Submission rejected after prior approval${cleanNote ? `: ${cleanNote}` : ''}`
              : actionTypePerformed === 'RESTORE'
              ? `Submission re-approved after prior rejection${cleanNote ? `: ${cleanNote}` : ''}`
              : `Submission approved by admin${cleanNote ? `: ${cleanNote}` : ''}`,
          actorId,
          actorEmail,
          createdAt: nowIso,
        };
        transaction.set(doc(db, 'pointsLedger', txId), ledgerEntry);
      }

      // Prepare user notification copy
      if (isApproving) {
        if (reviewData.isOverride) {
          notificationType = 'ADMIN_OVERRIDE';
          notificationTitle = 'Submission Approved by Admin Override';
          notificationBody = `An administrator overrode the review outcome and approved your submission (+${targetPoints} pts).`;
        } else if (actionTypePerformed === 'RESTORE') {
          notificationType = 'POINTS_RESTORED';
          notificationTitle = 'Submission Re-Approved & Points Restored';
          notificationBody = `Your submission was re-approved and +${pointsDelta} points were restored to your balance.`;
        } else {
          notificationType = 'ACTION_APPROVED';
          notificationTitle = 'Action Proof Approved! 🎉';
          notificationBody = `Your verified action was approved! +${targetPoints} points awarded and ${targetBags} single-use bags avoided.`;
        }
      } else {
        if (actionTypePerformed === 'REVERSAL') {
          notificationType = 'POINTS_DEDUCTED';
          notificationTitle = 'Submission Rejected & Points Reversed';
          notificationBody = `A previously approved submission was rejected, deducting ${Math.abs(pointsDelta)} points.${cleanNote ? ` Note: ${cleanNote}` : ''}`;
        } else {
          notificationType = 'ACTION_REJECTED';
          notificationTitle = 'Submission Review Notice ⚠️';
          notificationBody = `Your proof submission was not approved.${cleanNote ? ` Note: ${cleanNote}` : ''}`;
        }
      }
      return {
        finalSubmission,
        pointsDelta,
        actionTypePerformed,
        notificationTitle,
        notificationBody,
        notificationType,
      };
    });

    const {
      finalSubmission,
      pointsDelta,
      actionTypePerformed,
      notificationTitle,
      notificationBody,
      notificationType,
    } = txResult;

    if (finalSubmission?.userId && notificationTitle) {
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
        metadata: { submissionId, pointsDelta },
      });
    }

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

export async function fetchPeerReviewQueueFromFirestore(
  userId: string,
  challengeId?: string
): Promise<{
  assignments: PeerReviewQueueItem[];
  obligations: Record<string, { completed: number; required: number; challengeTitle: string }>;
}> {
  if (!db || !userId) return { assignments: [], obligations: {} };
  const activeUid = auth?.currentUser?.uid || userId;
  const selfIds = new Set([userId, activeUid].filter(Boolean));
  try {
    const peerEnabledQuery = query(
      collection(db, 'submissions'),
      where('peerReviewEnabled', '==', true),
      limit(100)
    );
    const ownSubsQuery = query(
      collection(db, 'submissions'),
      where('userId', '==', activeUid),
      limit(50)
    );

    const [peerSnap, ownSnap, reviewsSnap, challengesList] = await Promise.all([
      getDocs(peerEnabledQuery).catch(() => ({ docs: [] })),
      getDocs(ownSubsQuery).catch(() => ({ docs: [] })),
      getDocs(query(collection(db, 'peerReviews'), limit(150))).catch(() => ({ docs: [] })),
      fetchChallengesFromFirestore().catch(() => [] as Challenge[]),
    ]);

    const subMap = new Map<string, ProofSubmission>();
    [...(peerSnap.docs || []), ...(ownSnap.docs || [])].forEach((d) => {
      subMap.set(d.id, { id: d.id, ...d.data() } as ProofSubmission);
    });
    const allSubs = Array.from(subMap.values());
    const allVotes = (reviewsSnap.docs || []).map((d) => d.data() as PeerReviewVote & { submissionId: string; challengeId: string });
    const challengeMap = new Map<string, Challenge>();
    challengesList.forEach((c) => challengeMap.set(c.id, c));

    // Calculate reviewer obligation progress per challenge
    const obligations: Record<string, { completed: number; required: number; challengeTitle: string }> = {};
    const myParticipatedChallengeIds = new Set<string>();
    allSubs.forEach((s) => {
      if (selfIds.has(s.userId) && s.challengeId && s.peerReviewEnabled) {
        myParticipatedChallengeIds.add(s.challengeId);
      }
    });

    for (const cId of myParticipatedChallengeIds) {
      const ch = challengeMap.get(cId);
      const completed = allVotes.filter((v) => selfIds.has(v.reviewerId) && v.challengeId === cId).length;
      obligations[cId] = {
        completed,
        required: 5,
        challengeTitle: ch?.title || 'Challenge',
      };
    }

    // Fair distribution queue: other users' peer-review-enabled submissions needing votes (<5)
    const eligibleToReview = allSubs
      .filter((s) => {
        if (!s.peerReviewEnabled || !s.challengeId) return false;
        if (challengeId && s.challengeId !== challengeId) return false;
        if (selfIds.has(s.userId)) return false; // cannot review own
        if (s.peerReviewStatus === 'OVERRIDDEN') return false;
        const completed = s.peerReviewCompletedCount ?? (s.peerReviewVotes?.length || 0);
        if (completed >= 5) return false;
        const alreadyVoted =
          (s.peerReviewVotes || []).some((v) => selfIds.has(v.reviewerId)) ||
          allVotes.some((v) => v.submissionId === s.id && selfIds.has(v.reviewerId));
        return !alreadyVoted;
      })
      .sort((a, b) => {
        const countA = a.peerReviewCompletedCount ?? (a.peerReviewVotes?.length || 0);
        const countB = b.peerReviewCompletedCount ?? (b.peerReviewVotes?.length || 0);
        if (countA !== countB) return countA - countB;
        return new Date(a.submittedAt || 0).getTime() - new Date(b.submittedAt || 0).getTime();
      });

    const assignments: PeerReviewQueueItem[] = eligibleToReview.map((s) => ({
      submission: s,
      challengeTitle: s.challengeTitle || challengeMap.get(s.challengeId || '')?.title || 'Challenge',
      completedReviews: s.peerReviewCompletedCount ?? (s.peerReviewVotes?.length || 0),
      maxReviews: 5,
    }));

    return { assignments, obligations };
  } catch (err) {
    console.warn('[Firestore] fetchPeerReviewQueue error:', err);
    return { assignments: [], obligations: {} };
  }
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

  const reviewerUid = auth?.currentUser?.uid || reviewerUser.id;
  const reviewerIds = new Set([reviewerUid, reviewerUser.id].filter(Boolean));

  // Pre-query before transaction: reviewer's existing votes in this challenge + reviewer's held own submissions
  const targetPreSnap = await getDoc(doc(db, 'submissions', submissionId));
  if (!targetPreSnap.exists()) {
    throw new Error('Submission not found.');
  }
  const targetPreData = { id: targetPreSnap.id, ...targetPreSnap.data() } as ProofSubmission;
  const challengeId = targetPreData.challengeId || '';

  const [submitterVotesSnap, reviewerVotesSnap, reviewerOwnSubsSnap, settings] = await Promise.all([
    challengeId
      ? getDocs(
          query(
            collection(db, 'peerReviews'),
            where('challengeId', '==', challengeId),
            where('reviewerId', '==', targetPreData.userId)
          )
        ).catch(() => ({ docs: [] }))
      : Promise.resolve({ docs: [] }),
    challengeId
      ? getDocs(
          query(
            collection(db, 'peerReviews'),
            where('challengeId', '==', challengeId),
            where('reviewerId', '==', reviewerUid)
          )
        ).catch(() => ({ docs: [] }))
      : Promise.resolve({ docs: [] }),
    challengeId
      ? getDocs(
          query(
            collection(db, 'submissions'),
            where('challengeId', '==', challengeId),
            where('userId', '==', reviewerUid)
          )
        ).catch(() => ({ docs: [] }))
      : Promise.resolve({ docs: [] }),
    fetchImpactSettingsFromFirestore(),
  ]);

  const bagsPerReusable = settings.bagsInOneReusable;
  const co2eMinPerBag = settings.co2eMinGramsPerBag;
  const co2eMaxPerBag = settings.co2eMaxGramsPerBag;

  const voteDocId = `${submissionId}_${reviewerUid}`;
  const reviewerPriorVoteCount = reviewerVotesSnap.docs.filter((d) => d.id !== voteDocId).length;
  const reviewerNewObligationCount = reviewerPriorVoteCount + 1;
  const submitterObligationCount = submitterVotesSnap.docs.length;
  const reviewerOwnHeldSubIds = reviewerOwnSubsSnap.docs
    .map((d) => ({ id: d.id, ...d.data() } as ProofSubmission))
    .filter((s) => s.pointsEntitlementStatus === 'PENDING_OBLIGATION' && (s.peerReviewCompletedCount || 0) >= 4)
    .map((s) => s.id);

  const peerTxResult = await runTransaction(db, async (transaction) => {
    let updatedTargetSub!: ProofSubmission;
    let releasedCount = 0;
    const releasedNotifications: Array<{ title: string; message: string; points: number }> = [];
    let submitterNotif: { title: string; message: string; type: AppNotification['type'] } | null = null;
    const subRef = doc(db, 'submissions', submissionId);
    const voteRef = doc(db, 'peerReviews', voteDocId);
    const submitterUserRef = doc(db, 'users', targetPreData.userId);
    const reviewerUserRef = doc(db, 'users', reviewerUid);

    // 1. Perform ALL reads first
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

    if (!currentSub.peerReviewEnabled) {
      throw new Error('Peer review is not enabled for this challenge.');
    }
    if (reviewerIds.has(currentSub.userId)) {
      throw new Error('You cannot review your own submission.');
    }
    if (voteSnap.exists() || (currentSub.peerReviewVotes || []).some((v) => reviewerIds.has(v.reviewerId))) {
      throw new Error('You have already reviewed this submission.');
    }
    const currentVotes = [...(currentSub.peerReviewVotes || [])];
    if (currentVotes.length >= 5) {
      throw new Error('This submission has already reached the maximum of 5 peer reviews.');
    }
    if (currentSub.peerReviewStatus === 'OVERRIDDEN') {
      throw new Error('This submission was already finalized by an administrator override.');
    }

    const nowIso = new Date().toISOString();
    const trimmedComment = comment ? comment.trim() : '';
    const newVote: PeerReviewVote = stripUndefinedFields({
      id: voteDocId,
      submissionId,
      challengeId,
      reviewerId: reviewerUid,
      reviewerName: reviewerUser.fullName || reviewerUser.email?.split('@')[0] || 'Member',
      decision,
      ...(trimmedComment ? { comment: trimmedComment } : {}),
      createdAt: nowIso,
    }) as PeerReviewVote;

    const nextVotes = [...currentVotes, newVote];
    const completedCount = nextVotes.length;
    const approvalCount = nextVotes.filter((v) => v.decision === 'APPROVE').length;
    const rejectionCount = nextVotes.filter((v) => v.decision === 'REJECT').length;
    const originalPoints = Number(currentSub.originalChallengePoints || 15);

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

    // Feature 8: Only calculate after >= 4 completed reviews; denominator = actual completedCount (4 or 5)
    if (completedCount >= 4) {
      calculatedPeerPoints = Number(((approvalCount / completedCount) * originalPoints).toFixed(2));

      if (submitterObligationCount >= 5) {
        const targetBags =
          calculatedPeerPoints > 0
            ? currentSub.actionType === 'USED_REUSABLE_BAG'
              ? bagsPerReusable
              : 1
            : 0;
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

        if (submitterUserSnap.exists() && (pointsDelta !== 0 || actionDelta !== 0)) {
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
          });

          if (pointsDelta !== 0) {
            const txId = `tx_peer_${submissionId}_${completedCount}_${Date.now()}`;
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
            title: completedCount === 5 ? 'Peer Review Score Updated' : 'Challenge Points Awarded! 🎉',
            message:
              completedCount === 5 && prevCreditedPoints > 0
                ? `A 5th peer review finalized your score at ${calculatedPeerPoints} points (${approvalCount}/5 approvals). Your balance was adjusted by ${pointsDelta >= 0 ? '+' : ''}${pointsDelta} pts.`
                : `Your challenge submission received ${approvalCount}/${completedCount} peer approvals and earned ${calculatedPeerPoints} points!`,
            type: 'POINTS_AWARDED',
          };
        }
      } else {
        // Feature 9: Hold entitlement until submitter finishes 5 peer reviews
        nextPeerStatus = 'AWAITING_OBLIGATION';
        nextEntitlementStatus = 'PENDING_OBLIGATION';
        submitterNotif = {
          title: 'Peer Reviews Complete — Action Needed',
          message: `Your submission calculated ${calculatedPeerPoints} pts (${approvalCount}/${completedCount} approvals). Complete ${5 - submitterObligationCount} more peer review(s) to unlock your points!`,
          type: 'PEER_REVIEW_OBLIGATION',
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

    // 2. Write vote & submission update
    transaction.set(voteRef, newVote);
    transaction.update(subRef, subUpdatePayload as Record<string, any>);

    // 3. Feature 9: If this reviewer just hit >= 5 completed reviews in challengeId, release their own held submissions!
    if (reviewerNewObligationCount >= 5 && heldSnaps.length > 0 && reviewerUserSnap.exists()) {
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
        const tBags = earned > 0 ? (heldSub.actionType === 'USED_REUSABLE_BAG' ? bagsPerReusable : 1) : 0;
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
          const txId = `tx_release_${heldSub.id}_${Date.now()}`;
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
    };
  });

  const {
    updatedTargetSub,
    releasedCount,
    releasedNotifications,
    submitterNotif,
  } = peerTxResult;

  if (submitterNotif) {
    await createNotificationInFirestore({
      id: `notif_${targetPreData.userId}_pr_${submissionId}_${updatedTargetSub.peerReviewCompletedCount}`,
      userId: targetPreData.userId,
      title: submitterNotif.title,
      message: submitterNotif.message,
      type: submitterNotif.type,
      read: false,
      createdAt: new Date().toISOString(),
      linkTab: 'challenges',
      actionLabel: 'View Peer Reviews',
      metadata: { submissionId },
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

  return {
    submission: updatedTargetSub,
    reviewerObligationCount: reviewerNewObligationCount,
    releasedCount,
    message:
      releasedCount > 0
        ? `Review recorded! You reached 5 reviews and unlocked your held challenge points.`
        : `Peer review submitted (${reviewerNewObligationCount}/5 completed in this challenge).`,
  };
}

export async function fetchRegisteredUsersFromFirestore(throwOnError = false): Promise<User[]> {
  if (!db) return [];
  try {
    return await cachedFirestoreRead('registeredUsers', async () => {
      const q = query(collection(db!, 'users'), limit(300));
      const snap = await getDocs(q);
      return snap.docs.map((d) => ({ id: d.id, ...d.data() } as User));
    });
  } catch (err) {
    warnFirestore('fetchRegisteredUsers error', err);
    if (throwOnError) throw err;
    return [];
  }
}

export async function deleteChallengeFromFirestore(id: string): Promise<void> {
  if (!db || !id) return;
  try {
    await deleteDoc(doc(db, 'challenges', id));
    invalidateFirestoreCache('challenges');
  } catch (err) {
    console.warn('[Firestore] deleteChallenge error:', err);
  }
}

export async function deletePrizeFromFirestore(id: string): Promise<void> {
  if (!db || !id) return;
  try {
    await deleteDoc(doc(db, 'prizes', id));
    invalidateFirestoreCache('prizes');
  } catch (err) {
    console.warn('[Firestore] deletePrize error:', err);
  }
}

export async function fetchLeaderboardFromFirestore(throwOnError = false): Promise<LeaderboardEntry[]> {
  if (!db) return [];
  try {
    return await cachedFirestoreRead('leaderboard', async () => {
      const users = await fetchRegisteredUsersFromFirestore(true);
      const posts = await fetchCommunityPostsFromFirestore().catch(() => []);
      const postByUser = new Map<string, CommunityPost>();
      posts.forEach((p) => {
        if (p.userId && !postByUser.has(p.userId)) postByUser.set(p.userId, p);
      });

      return users
        .filter((u) => (u.verifiedPoints || 0) > 0 || (u.verifiedActionsCount || 0) > 0)
        .sort((a, b) => (b.verifiedPoints || 0) - (a.verifiedPoints || 0))
        .map((u, index) => {
          const postFallback = postByUser.get(u.id);
          const safeName = !isGenericDisplayName(u.fullName, u.email)
            ? u.fullName
            : postFallback?.userName || u.fullName || (u.email ? u.email.split('@')[0] : 'Member');
          return {
            userId: u.id,
            userName: safeName,
            position: index + 1,
            verifiedPoints: u.verifiedPoints || 0,
            verifiedActionsCount: u.verifiedActionsCount || 0,
            verifiedBagsAvoided: u.verifiedBagsAvoided || 0,
            profileImageUrl:
              u.profileImageUrl || u.avatarUrl || postFallback?.userProfileImageUrl || postFallback?.userAvatarUrl,
            bio: u.bio,
            membershipCategory: u.membershipCategory || postFallback?.userMembershipCategory,
          };
        });
    });
  } catch (err) {
    warnFirestore('fetchLeaderboard error', err);
    if (throwOnError) throw err;
    return [];
  }
}

// ----------------------------------------------------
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

export async function checkIfUserIsAdminInFirestore(userId?: string, email?: string): Promise<boolean> {
  if (!db) return false;
  try {
    if (userId) {
      const snap = await getDoc(doc(db, 'admins', userId));
      if (snap.exists() && snap.data()?.status === 'ACTIVE') return true;
    }
    if (email) {
      const cleanEmail = email.toLowerCase().trim();
      const snapEmail = await getDoc(doc(db, 'admins', cleanEmail));
      if (snapEmail.exists() && snapEmail.data()?.status === 'ACTIVE') return true;
      const q = query(
        collection(db, 'admins'),
        where('email', '==', cleanEmail),
        where('status', '==', 'ACTIVE'),
        limit(5)
      );
      const snapQuery = await getDocs(q);
      if (!snapQuery.empty) return true;
    }
    return false;
  } catch (err) {
    warnFirestore('checkIfUserIsAdmin error', err);
    return false;
  }
}

export async function fetchAdminsFromFirestore(): Promise<AdminUserRecord[]> {
  if (!db) return [];
  try {
    const q = query(collection(db, 'admins'), limit(100));
    const snap = await getDocs(q);
    const rawAdmins = snap.docs.map((d) => ({ ...d.data() } as AdminUserRecord));

    // Also include any users marked as ADMIN or TOP_ADMIN in users collection
    try {
      const usersSnap = await getDocs(
        query(collection(db, 'users'), where('role', 'in', ['ADMIN', 'TOP_ADMIN']), limit(50))
      );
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
            createdAt: uData.createdAt || new Date().toISOString(),
            createdBy: 'SYSTEM',
            creatorEmail: 'SYSTEM',
          });
        }
      }
    } catch {}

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
  } catch (err) {
    console.warn('[Firestore] fetchAdmins error:', err);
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
      cleanEmail === 'enochalayande8@gmail.come' ||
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

      if (!usersSnap.empty) {
        const uDoc = usersSnap.docs[0];
        targetUserId = uDoc.id;
        const uData = uDoc.data();
        targetUserName = uData.fullName || targetUserName;

        // Update user document role to ADMIN
        await updateDoc(uDoc.ref, { role: 'ADMIN' });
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
    if (targetUserId !== cleanEmail) {
      await setDoc(doc(db, 'admins', cleanEmail), newAdminRecord);
    }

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

    // 1. Update status on all admin record documents in 'admins' collection
    for (const k of keysToUpdate) {
      if (!k) continue;
      try {
        const aRef = doc(db, 'admins', k);
        const snap = await getDoc(aRef);
        if (snap.exists()) {
          await updateDoc(aRef, {
            status,
            updatedAt: new Date().toISOString(),
          });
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
        if (userSnap.exists()) {
          const uData = userSnap.data();
          if (uData.role !== 'TOP_ADMIN') {
            await updateDoc(userRef, {
              role: targetRole,
              adminStatus: targetAdminStatus,
            });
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
        for (const uDoc of usersSnap.docs) {
          if (uDoc.data().role !== 'TOP_ADMIN') {
            await updateDoc(uDoc.ref, {
              role: targetRole,
              adminStatus: targetAdminStatus,
            });
          }
        }
      } catch (emErr) {
        console.warn('[Firestore] Note updating user doc by email:', emErr);
      }
    }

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

    for (const k of keysToDelete) {
      if (!k) continue;
      try {
        await deleteDoc(doc(db, 'admins', k));
      } catch {}
    }

    // Also revert user role if user document exists
    try {
      if (userIdToRevert && !userIdToRevert.includes('@')) {
        const userRef = doc(db, 'users', userIdToRevert);
        const snap = await getDoc(userRef);
        if (snap.exists() && snap.data()?.role !== 'TOP_ADMIN') {
          await updateDoc(userRef, { role: 'REGISTERED_USER' });
        }
      }
      if (userEmailToRevert) {
        const usersSnap = await getDocs(
          query(collection(db, 'users'), where('email', '==', userEmailToRevert))
        );
        for (const uDoc of usersSnap.docs) {
          if (uDoc.data()?.role !== 'TOP_ADMIN') {
            await updateDoc(uDoc.ref, { role: 'REGISTERED_USER' });
          }
        }
      }
    } catch {}

    return { success: true, message: 'Admin privileges revoked.' };
  } catch (err: any) {
    console.error('[Firestore] removeAdmin error:', err);
    throw new Error(err.message || 'Failed to remove admin in Firestore.');
  }
}

/**
 * Authoritative System Stats Calculator directly from live Firestore collections.
 * Guarantees that System Stats ALWAYS work on static Vercel, offline/online, or hybrid environments.
 */
export async function fetchSystemStatsFromFirestore(): Promise<SystemStats> {
  const defaultStats: SystemStats = {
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

  if (!db) return defaultStats;

  try {
    const [usersSnap, subsSnap, challengesList, prizesList] = await Promise.all([
      getDocs(query(collection(db, 'users'), limit(300))).catch(() => ({ docs: [] })),
      getDocs(query(collection(db, 'submissions'), limit(300))).catch(() => ({ docs: [] })),
      fetchChallengesFromFirestore().catch(() => [] as Challenge[]),
      fetchPrizesFromFirestore().catch(() => [] as Prize[]),
    ]);

    const users = (usersSnap.docs || []).map((d) => d.data());
    const submissions = (subsSnap.docs || []).map((d) => d.data());
    const challenges = challengesList;
    const prizes = prizesList;

    const registeredUsersCount = users.length;
    const pendingSubmissionsCount = submissions.filter((s) => s.status === 'PENDING').length;
    const approvedSubmissions = submissions.filter((s) => s.status === 'APPROVED');
    const approvedSubmissionsCount = approvedSubmissions.length;
    const rejectedSubmissionsCount = submissions.filter((s) => s.status === 'REJECTED').length;

    // Aggregate bags avoided from approved submissions, with fallback to aggregated user profile tallies
    const bagsFromSubmissions = approvedSubmissions.reduce(
      (sum, s) => sum + (Number(s.bagsAvoided) || 0),
      0
    );
    const bagsFromUsers = users.reduce(
      (sum, u) => sum + (Number(u.verifiedBagsAvoided) || 0),
      0
    );
    const totalVerifiedBagsAvoided = Math.max(bagsFromSubmissions, bagsFromUsers);

    // Aggregate CO2e avoided from approved submissions
    const co2MinGramsFromSubmissions = approvedSubmissions.reduce(
      (sum, s) => sum + (Number(s.co2eGramsMin) || 0),
      0
    );
    const co2MaxGramsFromSubmissions = approvedSubmissions.reduce(
      (sum, s) => sum + (Number(s.co2eGramsMax) || 0),
      0
    );
    const co2MinGramsFromUsers = users.reduce(
      (sum, u) => sum + (Number(u.verifiedCo2eAvoidedGramsMin) || 0),
      0
    );
    const co2MaxGramsFromUsers = users.reduce(
      (sum, u) => sum + (Number(u.verifiedCo2eAvoidedGramsMax) || 0),
      0
    );

    const totalCo2MinGrams = Math.max(co2MinGramsFromSubmissions, co2MinGramsFromUsers);
    const totalCo2MaxGrams = Math.max(co2MaxGramsFromSubmissions, co2MaxGramsFromUsers);

    const totalVerifiedActions = Math.max(
      approvedSubmissionsCount,
      users.reduce((sum, u) => sum + (Number(u.verifiedActionsCount) || 0), 0)
    );

    const activeChallengesCount = challenges.filter((c) => c.status === 'ACTIVE').length;
    const activePrizesCount = prizes.filter((p) => p.status === 'ACTIVE').length;

    return {
      registeredUsersCount,
      pendingSubmissionsCount,
      approvedSubmissionsCount,
      rejectedSubmissionsCount,
      totalVerifiedActions,
      totalVerifiedBagsAvoided,
      totalCo2eAvoidedKgMin: Number((totalCo2MinGrams / 1000).toFixed(2)),
      totalCo2eAvoidedKgMax: Number((totalCo2MaxGrams / 1000).toFixed(2)),
      activeChallengesCount,
      activePrizesCount,
    };
  } catch (err) {
    console.warn('[Firestore] fetchSystemStats error:', err);
    return defaultStats;
  }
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

export async function createNotificationInFirestore(notification: AppNotification): Promise<void> {
  if (!db || !notification?.id) return;
  try {
    const rawDocId = notification.eventKey
      ? `notif_${notification.userId}_${notification.eventKey}`
      : notification.id;
    const docId = rawDocId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const notifRef = doc(db, 'notifications', docId);
    if (notification.eventKey) {
      const existing = await getDoc(notifRef).catch(() => null);
      if (existing?.exists()) {
        return; // Deduplicate identical eventKey notifications
      }
    }
    const cleanPayload: Record<string, any> = {
      ...notification,
      id: docId,
      ...(notification.userId === 'ALL' && !notification.readBy ? { readBy: [] } : {}),
    };
    await setDoc(notifRef, cleanPayload, { merge: true });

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
  firebaseUid?: string
): Promise<AppNotification[]> {
  if (!db) return [];
  const candidateIds = Array.from(
    new Set([userId, firebaseUid, auth?.currentUser?.uid].filter((v): v is string => Boolean(v && v.trim())))
  );
  if (candidateIds.length === 0) return [];

  try {
    const notifCol = collection(db, 'notifications');
    const queries = [
      getDocs(query(notifCol, where('userId', '==', 'ALL'), limit(40))).catch(() => ({ docs: [] })),
      ...candidateIds.map((uid) =>
        getDocs(query(notifCol, where('userId', '==', uid), limit(40))).catch(() => ({ docs: [] }))
      ),
    ];

    const snaps = await Promise.all(queries);
    const map = new Map<string, AppNotification>();
    for (const snap of snaps) {
      for (const d of snap.docs || []) {
        const raw = { id: d.id, ...d.data() } as AppNotification;
        map.set(d.id, normalizeNotificationReadState(raw, candidateIds));
      }
    }

    return Array.from(map.values()).sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );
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
  const cleanIds = Array.from(
    new Set([...userIds, auth?.currentUser?.uid].filter((v): v is string => Boolean(v && v.trim())))
  );
  if (cleanIds.length === 0) return () => {};

  const notifCol = collection(db, 'notifications');
  const sourceMaps = new Map<string, Map<string, AppNotification>>();

  const emitMerged = () => {
    const combined = new Map<string, AppNotification>();
    sourceMaps.forEach((m) => {
      m.forEach((val, key) => combined.set(key, normalizeNotificationReadState(val, cleanIds)));
    });
    const sorted = Array.from(combined.values()).sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );
    onUpdate(sorted);
  };

  const unsubs: Array<() => void> = [];
  const targets = ['ALL', ...cleanIds];

  targets.forEach((targetId) => {
    const bucket = new Map<string, AppNotification>();
    sourceMaps.set(targetId, bucket);
    try {
      const q = query(notifCol, where('userId', '==', targetId), limit(40));
      const unsub = onSnapshot(
        q,
        (snap) => {
          bucket.clear();
          snap.docs.forEach((d) => {
            bucket.set(d.id, { id: d.id, ...d.data() } as AppNotification);
          });
          emitMerged();
        },
        (err) => {
          warnFirestore(`Notification listener (${targetId})`, err);
        }
      );
      unsubs.push(unsub);
    } catch {
      // ignore setup failure
    }
  });

  return () => {
    unsubs.forEach((fn) => fn());
  };
}

export async function markNotificationReadInFirestore(
  notificationId: string,
  userId?: string,
  isBroadcast?: boolean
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
  } catch (err) {
    console.warn('[Firestore] markNotificationRead error:', err);
  }
}

export async function markAllNotificationsReadInFirestore(
  userId: string,
  firebaseUid?: string
): Promise<void> {
  if (!db || !userId) return;
  const candidateIds = Array.from(
    new Set([userId, firebaseUid, auth?.currentUser?.uid].filter((v): v is string => Boolean(v && v.trim())))
  );
  try {
    const list = await fetchUserNotificationsFromFirestore(userId, firebaseUid);
    const unread = list.filter((n) => !n.read);
    await Promise.all(
      unread.map((n) => {
        const ref = doc(db, 'notifications', n.id);
        if (n.userId === 'ALL') {
          return updateDoc(ref, { readBy: arrayUnion(...candidateIds) }).catch(() => {});
        }
        return updateDoc(ref, { read: true, readBy: arrayUnion(...candidateIds) }).catch(() => {});
      })
    );
  } catch (err) {
    console.warn('[Firestore] markAllNotificationsRead error:', err);
  }
}




