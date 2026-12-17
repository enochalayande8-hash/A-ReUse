import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { MembershipCategory, User } from '../../types';
import { AuthContextValue, ProfileUpdatePayload } from './authTypes';
import {
  CURRENT_TERMS_VERSION,
  evaluateReturningMemberEligibility,
} from '../../utils/communityPolicy';
import { pickEarliestValidIsoDate, toValidIsoTimestamp } from '../../utils/dateUtils';
import { resolveUserCo2eGramsRange } from '../../utils/impactUtils';
import { api, getStoredToken, setStoredToken } from '../api';
import {
  auth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  firebaseSignOut,
  sendPasswordResetEmail,
  updateFirebaseProfile,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  googleProvider,
  formatFirebaseAuthError,
} from '../firebase/firebaseAuth';
import {
  saveUserToFirestore,
  updateUserProfileFieldsInFirestore,
  getUserFromFirestore,
  getUserByEmailFromFirestore,
  resolveUserByIdentityFromFirestore,
  reconcileUserStatsFromFirestore,
  isGenericDisplayName,
  checkIfUserIsAdminInFirestore,
  ensureAdminRecordInFirestore,
  invalidateFirestoreCache,
  clearClientFirestoreCacheOnSignOut,
  isQuotaCircuitOpen,
} from '../firebase/firestoreService';
import { removeUserSnapshot, clearAllUserSnapshots } from '../../utils/offlineSnapshotCache';
import { doc, onSnapshot } from 'firebase/firestore';
import { db, getFirestoreInstanceEpoch } from '../firebase/firebaseConfig';
import { resetLocalPushSessionCache, unregisterDevicePushOnLogout } from '../firebase/messagingService';
import { isAndroidAppOrWebView, readSafeJson, writeSafeJson } from '../firebase/safeStorage';
import {
  cleanupAllActiveFirestoreListeners,
  coordinateAccountTransition,
  getActiveSessionUid,
  getSessionEpoch,
  isSessionCurrent,
  registerActiveFirestoreListener,
  setActiveSessionUid,
} from './sessionIsolation';
import {
  classifyFirestoreError,
  clearFirestoreServiceStatus,
  FirestoreServiceErrorState,
  formatFirestoreErrorMessage,
  getCurrentFirestoreServiceStatus,
  isTransientOrQuotaFirestoreError,
  reportFirestoreError,
  subscribeFirestoreServiceStatus,
} from '../../utils/firestoreErrors';
import {
  buildOptimisticDisplayUser,
  clearActiveDisplayProfileHint,
  clearAllUserLocalData,
  clearSessionGreetingState,
  clearUserLocalData,
  enqueueOfflineAction,
  getCachedCategory,
  getPendingQueuedProfileUpdate,
  isDeviceOnline,
  markCategoryStale,
  markInitializationCycleCleanUnmount,
  markLocalBioSynced,
  markStartupReady,
  persistActiveDisplayProfileHint,
  readActiveDisplayProfileHint,
  readLocalBioState,
  readLocalBioStateSync,
  recordDiagnosticEvent,
  recordFirestoreReadOrigin,
  recordLocalBioChange,
  resolveAuthoritativeBio,
  setCachedCategory,
  startInitializationCycle,
  updateStartupPhase,
} from '../localFirst';

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

interface VerifiedOnboardingSnapshot {
  uid: string;
  email: string;
  membershipCategory: MembershipCategory;
  termsAccepted: boolean;
  termsVersion: string;
  termsAcceptedAt: string;
  fullName?: string;
  updatedAt: string;
}

const getOnboardingSnapshotKey = (uid: string) => `agm_verified_onboarding_${uid}`;

function persistVerifiedOnboardingSnapshot(user: Partial<User> | null | undefined): void {
  const uid = user?.id || user?.firebaseUid;
  if (!uid || !user?.membershipCategory || user?.termsAccepted !== true || !user?.termsVersion) {
    return;
  }
  const snapshot: VerifiedOnboardingSnapshot = {
    uid,
    email: (user.email || '').toLowerCase().trim(),
    membershipCategory: user.membershipCategory,
    termsAccepted: true,
    termsVersion: user.termsVersion,
    termsAcceptedAt: user.termsAcceptedAt || new Date().toISOString(),
    ...(user.fullName ? { fullName: user.fullName } : {}),
    updatedAt: new Date().toISOString(),
  };
  writeSafeJson(getOnboardingSnapshotKey(uid), snapshot);
}

function readVerifiedOnboardingSnapshot(uid?: string | null): VerifiedOnboardingSnapshot | null {
  if (!uid) return null;
  return readSafeJson<VerifiedOnboardingSnapshot>(getOnboardingSnapshotKey(uid));
}

const getTermsSkipSessionKey = (uid: string) => `agm_terms_skip_${CURRENT_TERMS_VERSION}_${uid}`;
const getTermsAuditSessionKey = (uid: string) => `agm_terms_deferral_audit_${uid}`;
const inMemoryTermsSkipSet = new Set<string>();
const freshSignupUidSet = new Set<string>();
const reconciledSessionUidSet = new Set<string>();

function recordOnboardingDeferralAudit(uid: string, reason: string): void {
  const entry = {
    uid,
    reason,
    termsVersion: CURRENT_TERMS_VERSION,
    persistedToFirestore: false,
    recordedAt: new Date().toISOString(),
  };
  console.info('[OnboardingAudit]', JSON.stringify(entry));
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(getTermsAuditSessionKey(uid), JSON.stringify(entry));
    }
  } catch {
    // ignore storage restriction
  }
}

function isBrandNewFirebaseUser(fbUser: any, existingUser: User | null): boolean {
  if (!fbUser) return false;
  if (freshSignupUidSet.has(fbUser.uid)) return true;
  if (existingUser) return false;
  const creationRaw = fbUser?.metadata?.creationTime;
  const lastSignInRaw = fbUser?.metadata?.lastSignInTime;
  if (!creationRaw || !lastSignInRaw) return false;
  const createdMs = Date.parse(creationRaw);
  const lastSignInMs = Date.parse(lastSignInRaw);
  if (Number.isNaN(createdMs) || Number.isNaN(lastSignInMs)) return false;
  // Brand-new account created in this sign-in session (creation and first sign-in within 2 minutes)
  return Math.abs(lastSignInMs - createdMs) <= 120_000 && Date.now() - createdMs <= 15 * 60_000;
}

function hasSkippedAgreementInSession(uid?: string | null): boolean {
  if (!uid) return false;
  if (inMemoryTermsSkipSet.has(uid)) return true;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage.getItem(getTermsSkipSessionKey(uid)) === '1';
    }
  } catch {
    // ignore storage restriction
  }
  return false;
}

function markAgreementSkippedInSession(uid?: string | null): void {
  if (!uid) return;
  inMemoryTermsSkipSet.add(uid);
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(getTermsSkipSessionKey(uid), '1');
    }
  } catch {
    // ignore storage restriction
  }
}

function clearAgreementSkippedInSession(uid?: string | null): void {
  if (!uid) return;
  inMemoryTermsSkipSet.delete(uid);
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.removeItem(getTermsSkipSessionKey(uid));
    }
  } catch {
    // ignore storage restriction
  }
}

// Helper to determine if an email or UID is recognized as Top Admin
export const isDesignatedTopAdmin = (email?: string | null, uid?: string | null): boolean => {
  if (uid && uid === 'Bo6cQS55HedBDEADJtcdTyaHqNa2') return true;
  if (!email) return false;
  const clean = email.toLowerCase().trim();
  return (
    clean === 'enochalayande8@gmail.com' ||
    clean === 'enochalay8@gmail.com'
  );
};

/**
 * Universal session resolver: attempts backend API session if available,
 * otherwise transparently resolves from Firebase Auth + Firestore directly.
 * This guarantees login and signup NEVER fail on static hosting like Vercel.
 */
interface SessionExtraFields {
  membershipCategory?: MembershipCategory;
  termsAccepted?: boolean;
  termsVersion?: string;
  termsAcceptedAt?: string;
}

const pendingSignupByEmail = new Map<
  string,
  { fullName?: string; extraFields: SessionExtraFields }
>();
const inFlightSessionByUid = new Map<
  string,
  Promise<{
    user: User;
    token: string;
    serviceError: FirestoreServiceErrorState | null;
    profileReadFailed: boolean;
    isReturningMember: boolean;
  }>
>();

async function resolveUserSession(
  fbUser: any,
  customFullName?: string,
  extraFields?: SessionExtraFields,
  inMemoryFallbackUser?: User | null,
  bypassCache = false
): Promise<{
  user: User;
  token: string;
  serviceError: FirestoreServiceErrorState | null;
  profileReadFailed: boolean;
  isReturningMember: boolean;
}> {
  const capturedEpoch = getSessionEpoch();
  const cleanEmailKey = (fbUser?.email || '').toLowerCase().trim();
  const pendingSignup = cleanEmailKey ? pendingSignupByEmail.get(cleanEmailKey) : undefined;
  const effectiveFullName = customFullName || pendingSignup?.fullName;
  const effectiveExtraFields = extraFields || pendingSignup?.extraFields;

  // Deduplicate concurrent session resolutions for the same UID when no new onboarding fields are supplied
  if (!bypassCache && !effectiveExtraFields && !effectiveFullName && fbUser?.uid) {
    const existingFlight = inFlightSessionByUid.get(fbUser.uid);
    if (existingFlight) {
      return existingFlight;
    }
  }

  const runResolution = async (): Promise<{
    user: User;
    token: string;
    serviceError: FirestoreServiceErrorState | null;
    profileReadFailed: boolean;
    isReturningMember: boolean;
  }> => {
    const idToken = await fbUser.getIdToken();
    const cleanEmail = (fbUser.email || '').toLowerCase().trim();
    const isTopAdmin = isDesignatedTopAdmin(cleanEmail, fbUser.uid);

    // 1. Always inspect local bio sync state, queued profile updates, and cached profile
    //    so partial/failed/quota-limited Firestore reads never erase saved personal bio.
    let existingUser: User | null = null;
    let usedFreshCachedProfile = false;
    let profileReadFailed = false;
    let sessionServiceError: FirestoreServiceErrorState | null = getCurrentFirestoreServiceStatus();

    const canReuseCachedSession =
      !bypassCache && !effectiveExtraFields && !effectiveFullName;

    const [cachedProfileRes, cachedAdminCheckRes, localBioState, queuedProfileUpdates] =
      await Promise.all([
        getCachedCategory<User>('userProfile', { uid: fbUser.uid, allowExpired: true }).catch(
          () => null
        ),
        canReuseCachedSession && !isTopAdmin
          ? getCachedCategory<{ isAdmin: boolean }>('adminCheck', { uid: fbUser.uid }).catch(
              () => null
            )
          : Promise.resolve(null),
        readLocalBioState(fbUser.uid).catch(() => null),
        getPendingQueuedProfileUpdate(fbUser.uid).catch(() => null),
      ]);

    const isCachedProfileComplete = Boolean(
      canReuseCachedSession &&
        cachedProfileRes?.freshness === 'fresh' &&
        cachedProfileRes.data &&
        cachedProfileRes.data.id === fbUser.uid &&
        cachedProfileRes.data.email &&
        cachedProfileRes.data.role &&
        cachedProfileRes.data.membershipCategory &&
        cachedProfileRes.data.termsAccepted === true &&
        cachedProfileRes.data.termsVersion === CURRENT_TERMS_VERSION
    );

    if (isCachedProfileComplete && cachedProfileRes?.data) {
      existingUser = cachedProfileRes.data;
      usedFreshCachedProfile = true;
      recordDiagnosticEvent({
        type: 'PROFILE_RESTORED',
        status: 'ok',
        origin: 'resolveUserSession.freshCache',
        details: { hasBio: Boolean(existingUser.bio) },
      });
    } else if (!isDeviceOnline() && cachedProfileRes?.data && cachedProfileRes.data.id === fbUser.uid) {
      existingUser = cachedProfileRes.data;
      profileReadFailed = true;
      recordDiagnosticEvent({
        type: 'OFFLINE_MODE_ACTIVATED',
        status: 'warn',
        origin: 'resolveUserSession.offline',
      });
      recordDiagnosticEvent({
        type: 'PROFILE_RESTORED',
        status: 'ok',
        origin: 'resolveUserSession.offlineCache',
        details: { hasBio: Boolean(existingUser.bio) },
      });
    } else {
      const syncStartedAt = Date.now();
      recordDiagnosticEvent({
        type: 'PROFILE_SYNC_STARTED',
        status: 'info',
        origin: 'resolveUserSession',
      });
      try {
        existingUser = await resolveUserByIdentityFromFirestore(
          fbUser.uid,
          cleanEmail,
          CURRENT_TERMS_VERSION,
          bypassCache
        );
        recordDiagnosticEvent({
          type: 'PROFILE_SYNC_COMPLETED',
          status: 'ok',
          durationMs: Date.now() - syncStartedAt,
          origin: 'resolveUserSession',
          details: { found: Boolean(existingUser), hasBio: Boolean(existingUser?.bio) },
        });
        if (
          sessionServiceError?.context?.includes('resolveUserSession') ||
          sessionServiceError?.context === 'onAuthStateChanged' ||
          sessionServiceError?.context === 'refreshUser'
        ) {
          clearFirestoreServiceStatus();
          sessionServiceError = null;
        }
      } catch (fsErr: any) {
        profileReadFailed = true;
        recordDiagnosticEvent({
          type: 'PROFILE_SYNC_FAILED',
          status: 'error',
          durationMs: Date.now() - syncStartedAt,
          origin: 'resolveUserSession.readProfile',
          errorCode: fsErr?.code || classifyFirestoreError(fsErr),
          errorSummary: fsErr?.message || 'Profile sync failed',
        });
        if (cachedProfileRes?.data && cachedProfileRes.data.id === fbUser.uid) {
          existingUser = cachedProfileRes.data;
          sessionServiceError = reportFirestoreError(fsErr, 'resolveUserSession.readProfile');
          recordDiagnosticEvent({
            type: 'PROFILE_RESTORED',
            status: 'ok',
            origin: 'resolveUserSession.staleCacheFallback',
            details: { hasBio: Boolean(existingUser.bio) },
          });
        } else {
          sessionServiceError = reportFirestoreError(fsErr, 'resolveUserSession.readProfile');
          console.warn('[Firestore] Profile read failed during session resolution:', fsErr);
        }
      }
    }

    const cachedOnboarding = readVerifiedOnboardingSnapshot(fbUser.uid);
    const sameUidFallback =
      inMemoryFallbackUser &&
      (inMemoryFallbackUser.id === fbUser.uid || inMemoryFallbackUser.firebaseUid === fbUser.uid)
        ? inMemoryFallbackUser
        : null;

    if (profileReadFailed && !existingUser && sameUidFallback) {
      existingUser = sameUidFallback;
    }

    let resolvedRole: 'TOP_ADMIN' | 'ADMIN' | 'REGISTERED_USER' = isTopAdmin
      ? 'TOP_ADMIN'
      : (existingUser?.role as any) || 'REGISTERED_USER';
    let resolvedAdminStatus: 'ACTIVE' | 'INACTIVE' | undefined = existingUser?.adminStatus;

    if (isTopAdmin) {
      resolvedRole = 'TOP_ADMIN';
      resolvedAdminStatus = 'ACTIVE';
      if (!profileReadFailed && existingUser?.role !== 'TOP_ADMIN') {
        ensureAdminRecordInFirestore(
          fbUser.uid,
          cleanEmail,
          effectiveFullName || existingUser?.fullName || fbUser.displayName,
          'TOP_ADMIN'
        ).catch(() => {});
      }
    } else if (!profileReadFailed) {
      let isAppointed = false;
      if (canReuseCachedSession && cachedAdminCheckRes?.freshness === 'fresh' && cachedAdminCheckRes.data) {
        isAppointed = Boolean(cachedAdminCheckRes.data.isAdmin);
      } else {
        isAppointed = await checkIfUserIsAdminInFirestore(fbUser.uid, cleanEmail, {
          existingUserRole: existingUser?.role,
          bypassCache,
        });
        if (isSessionCurrent(capturedEpoch, fbUser?.uid)) {
          void setCachedCategory('adminCheck', { isAdmin: isAppointed }, { uid: fbUser.uid }).catch(
            () => {}
          );
        }
      }
      if (isAppointed) {
        resolvedRole = 'ADMIN';
        resolvedAdminStatus = 'ACTIVE';
        if (existingUser?.role !== 'ADMIN') {
          ensureAdminRecordInFirestore(
            fbUser.uid,
            cleanEmail,
            effectiveFullName || existingUser?.fullName || fbUser.displayName,
            'ADMIN'
          ).catch(() => {});
        }
      } else if (resolvedRole === 'ADMIN') {
        resolvedRole = 'REGISTERED_USER';
        resolvedAdminStatus = 'INACTIVE';
      }
    }

    const isPrivilegedAdmin = resolvedRole === 'TOP_ADMIN' || resolvedRole === 'ADMIN';

    const bestInitialName = (
      [effectiveFullName, existingUser?.fullName, cachedOnboarding?.fullName, fbUser.displayName].find(
        (n) => n && !isGenericDisplayName(n, cleanEmail)
      ) ||
      existingUser?.fullName ||
      cachedOnboarding?.fullName ||
      fbUser.displayName ||
      cleanEmail.split('@')[0] ||
      'Movement Member'
    ).trim();

    const resolvedMembershipCategory =
      effectiveExtraFields?.membershipCategory ||
      existingUser?.membershipCategory ||
      (profileReadFailed ? cachedOnboarding?.membershipCategory : undefined);
    const hasTermsAccepted = Boolean(
      effectiveExtraFields?.termsAccepted ||
        existingUser?.termsAccepted ||
        (profileReadFailed && cachedOnboarding?.termsAccepted)
    );
    const resolvedTermsVersion =
      effectiveExtraFields?.termsVersion ||
      existingUser?.termsVersion ||
      (profileReadFailed ? cachedOnboarding?.termsVersion : undefined) ||
      CURRENT_TERMS_VERSION;
    const resolvedTermsAcceptedAt =
      effectiveExtraFields?.termsAcceptedAt ||
      existingUser?.termsAcceptedAt ||
      (profileReadFailed ? cachedOnboarding?.termsAcceptedAt : undefined) ||
      new Date().toISOString();

    const resolvedBio = resolveAuthoritativeBio({
      remoteUser: existingUser,
      cachedUser: cachedProfileRes?.data,
      fallbackUser: sameUidFallback,
      localBioState,
      queuedBio:
        queuedProfileUpdates && queuedProfileUpdates.bio !== undefined
          ? String(queuedProfileUpdates.bio)
          : undefined,
    });

    let resolvedUser: User = {
      id: fbUser.uid,
      firebaseUid: fbUser.uid,
      email: cleanEmail,
      fullName: bestInitialName,
      role: resolvedRole,
      accountStatus: existingUser?.accountStatus || 'ACTIVE',
      ...(resolvedAdminStatus ? { adminStatus: resolvedAdminStatus } : {}),
      ...(existingUser?.profileImageUrl || fbUser.photoURL
        ? { profileImageUrl: existingUser?.profileImageUrl || fbUser.photoURL }
        : {}),
      ...(existingUser?.avatarUrl ? { avatarUrl: existingUser.avatarUrl } : {}),
      ...(resolvedBio !== undefined ? { bio: resolvedBio } : {}),
      ...(existingUser?.nationality !== undefined ? { nationality: existingUser.nationality } : {}),
      ...(existingUser?.countryOfResidence !== undefined ? { countryOfResidence: existingUser.countryOfResidence } : {}),
      ...(existingUser?.stateRegion !== undefined ? { stateRegion: existingUser.stateRegion } : {}),
      ...(existingUser?.cityTown !== undefined ? { cityTown: existingUser.cityTown } : {}),
      ...(existingUser?.gender !== undefined ? { gender: existingUser.gender } : {}),
      ...(existingUser?.ageRange !== undefined ? { ageRange: existingUser.ageRange } : {}),
      ...(existingUser?.dateOfBirth !== undefined ? { dateOfBirth: existingUser.dateOfBirth } : {}),
      ...(existingUser?.institutionName !== undefined ? { institutionName: existingUser.institutionName } : {}),
      ...(existingUser?.institutionCountry !== undefined ? { institutionCountry: existingUser.institutionCountry } : {}),
      ...(existingUser?.environmentalInterests !== undefined ? { environmentalInterests: existingUser.environmentalInterests } : {}),
      ...(existingUser?.preferredLanguage !== undefined ? { preferredLanguage: existingUser.preferredLanguage } : {}),
      ...(existingUser?.socialLinks !== undefined ? { socialLinks: existingUser.socialLinks } : {}),
      ...(existingUser?.profilePrivacy !== undefined ? { profilePrivacy: existingUser.profilePrivacy } : {}),
      ...(resolvedMembershipCategory ? { membershipCategory: resolvedMembershipCategory } : {}),
      ...(hasTermsAccepted
        ? {
            termsAccepted: true,
            termsVersion: resolvedTermsVersion,
            termsAcceptedAt: resolvedTermsAcceptedAt,
          }
        : {}),
      ...(existingUser?.pushNotificationsEnabled !== undefined
        ? { pushNotificationsEnabled: existingUser.pushNotificationsEnabled }
        : {}),
      createdAt:
        pickEarliestValidIsoDate([
          existingUser?.createdAt,
          toValidIsoTimestamp(fbUser?.metadata?.creationTime),
          cachedProfileRes?.data?.createdAt,
        ]) || new Date().toISOString(),
      verifiedActionsCount: existingUser?.verifiedActionsCount || 0,
      verifiedPoints: existingUser?.verifiedPoints || 0,
      verifiedReusableBagUses: existingUser?.verifiedReusableBagUses || 0,
      verifiedBagsAvoided: existingUser?.verifiedBagsAvoided || 0,
      verifiedCo2eAvoidedGramsMin: existingUser?.verifiedCo2eAvoidedGramsMin || 0,
      verifiedCo2eAvoidedGramsMax: existingUser?.verifiedCo2eAvoidedGramsMax || 0,
    };

    const freshSignupDetected =
      Boolean(pendingSignup || effectiveExtraFields) || isBrandNewFirebaseUser(fbUser, existingUser);
    if (freshSignupDetected && fbUser?.uid) {
      freshSignupUidSet.add(fbUser.uid);
    }
    const isReturningMember = evaluateReturningMemberEligibility({
      uid: fbUser?.uid,
      freshSignupDetected,
      isFreshSignupUid: Boolean(fbUser?.uid && freshSignupUidSet.has(fbUser.uid)),
      profileReadFailed,
      existingUser,
      hasCachedVerifiedOnboarding: Boolean(cachedOnboarding?.termsAccepted),
      firebaseCreationTime: fbUser?.metadata?.creationTime ?? null,
    });

    if (!profileReadFailed) {
      // 2. Reconcile verified stats & wiped profile fields only when record looks missing or incomplete
      const reconcileCooldownKey = fbUser?.uid ? `areuse_reconcile_cooldown_${fbUser.uid}` : '';
      let reconciledRecently = false;
      if (reconcileCooldownKey && typeof window !== 'undefined') {
        try {
          const rawAt = Number(window.localStorage.getItem(reconcileCooldownKey) || 0);
          reconciledRecently = rawAt > 0 && Date.now() - rawAt < 24 * 60 * 60 * 1000;
        } catch {
          reconciledRecently = false;
        }
      }
      const hasStatsFields =
        Boolean(existingUser) &&
        existingUser!.verifiedPoints !== undefined &&
        existingUser!.verifiedActionsCount !== undefined &&
        !isGenericDisplayName(resolvedUser.fullName, cleanEmail);
      const needsMembershipOnlyReconcile =
        hasStatsFields && !resolvedUser.membershipCategory && !reconciledRecently;
      const shouldReconcile =
        !freshSignupDetected &&
        !reconciledSessionUidSet.has(fbUser.uid) &&
        (!hasStatsFields || needsMembershipOnlyReconcile);

      if (shouldReconcile) {
        reconciledSessionUidSet.add(fbUser.uid);
        if (reconcileCooldownKey && typeof window !== 'undefined') {
          try {
            window.localStorage.setItem(reconcileCooldownKey, String(Date.now()));
          } catch {
            // ignore storage errors
          }
        }
        resolvedUser = await reconcileUserStatsFromFirestore(resolvedUser, isPrivilegedAdmin);
      }

      const authoritativeSessionCo2 = resolveUserCo2eGramsRange(resolvedUser);
      const co2Drifted =
        resolvedUser.verifiedCo2eAvoidedGramsMin !== authoritativeSessionCo2.co2eMinGrams ||
        resolvedUser.verifiedCo2eAvoidedGramsMax !== authoritativeSessionCo2.co2eMaxGrams;
      if (co2Drifted) {
        resolvedUser = {
          ...resolvedUser,
          verifiedCo2eAvoidedGramsMin: authoritativeSessionCo2.co2eMinGrams,
          verifiedCo2eAvoidedGramsMax: authoritativeSessionCo2.co2eMaxGrams,
        };
      }

      const needsSaveUser =
        !existingUser ||
        !existingUser.email ||
        !existingUser.role ||
        isGenericDisplayName(existingUser.fullName, cleanEmail) ||
        Boolean(effectiveExtraFields && (!existingUser.membershipCategory || existingUser.termsAccepted !== true)) ||
        (resolvedUser.fullName || '').trim() !== (existingUser.fullName || '').trim() ||
        (resolvedUser.verifiedPoints || 0) > (existingUser.verifiedPoints || 0) ||
        (isPrivilegedAdmin && co2Drifted);

      if (needsSaveUser && isSessionCurrent(capturedEpoch, fbUser?.uid)) {
        await saveUserToFirestore(resolvedUser, existingUser).catch(() => {});
      }
    }

    // Persist verified onboarding & IndexedDB profile cache only if this session is still active
    if (isSessionCurrent(capturedEpoch, fbUser?.uid)) {
      persistVerifiedOnboardingSnapshot(resolvedUser);
      if (!profileReadFailed) {
        void setCachedCategory('userProfile', resolvedUser, { uid: fbUser.uid }).catch(() => {});
        void setCachedCategory('adminCheck', { isAdmin: isPrivilegedAdmin }, { uid: fbUser.uid }).catch(
          () => {}
        );
      }
    }

    // 3. Synchronize backend Express session (skip redundant call when returning session already cached & token exists)
    const existingToken = getStoredToken();
    if (!profileReadFailed && (!usedFreshCachedProfile || !existingToken)) {
      try {
        const res = await api.firebaseSession({
          uid: fbUser.uid,
          email: cleanEmail,
          fullName: resolvedUser.fullName,
          idToken,
          ...(resolvedUser.profileImageUrl ? { profileImageUrl: resolvedUser.profileImageUrl } : {}),
          ...(resolvedUser.bio !== undefined ? { bio: resolvedUser.bio } : {}),
          ...(resolvedUser.membershipCategory ? { membershipCategory: resolvedUser.membershipCategory } : {}),
          ...(resolvedUser.termsAccepted !== undefined ? { termsAccepted: resolvedUser.termsAccepted } : {}),
          ...(resolvedUser.termsVersion ? { termsVersion: resolvedUser.termsVersion } : {}),
          ...(resolvedUser.termsAcceptedAt ? { termsAcceptedAt: resolvedUser.termsAcceptedAt } : {}),
          verifiedActionsCount: resolvedUser.verifiedActionsCount,
          verifiedPoints: resolvedUser.verifiedPoints,
          verifiedReusableBagUses: resolvedUser.verifiedReusableBagUses,
          verifiedBagsAvoided: resolvedUser.verifiedBagsAvoided,
          verifiedCo2eAvoidedGramsMin: resolvedUser.verifiedCo2eAvoidedGramsMin,
          verifiedCo2eAvoidedGramsMax: resolvedUser.verifiedCo2eAvoidedGramsMax,
        });
        if (res && res.user && res.token) {
          const mergedTermsAccepted =
            resolvedUser.termsAccepted === true || res.user.termsAccepted === true
              ? true
              : resolvedUser.termsAccepted ?? res.user.termsAccepted;
          const mergedTermsVersion =
            resolvedUser.termsVersion === CURRENT_TERMS_VERSION
              ? CURRENT_TERMS_VERSION
              : res.user.termsVersion === CURRENT_TERMS_VERSION && res.user.termsAccepted === true
              ? CURRENT_TERMS_VERSION
              : resolvedUser.termsVersion || res.user.termsVersion;

          const mergedUser: User = {
            ...res.user,
            ...resolvedUser,
            fullName: !isGenericDisplayName(resolvedUser.fullName, cleanEmail)
              ? resolvedUser.fullName
              : res.user.fullName,
            membershipCategory: resolvedUser.membershipCategory || res.user.membershipCategory,
            termsAccepted: mergedTermsAccepted,
            termsVersion: mergedTermsVersion,
            termsAcceptedAt: resolvedUser.termsAcceptedAt || res.user.termsAcceptedAt,
            profileImageUrl: resolvedUser.profileImageUrl || res.user.profileImageUrl,
            bio: resolveAuthoritativeBio({
              remoteUser: resolvedUser.bio !== undefined ? resolvedUser : res.user,
              cachedUser: res.user,
              fallbackUser: resolvedUser,
              localBioState,
              queuedBio:
                queuedProfileUpdates && queuedProfileUpdates.bio !== undefined
                  ? String(queuedProfileUpdates.bio)
                  : undefined,
            }),
            verifiedActionsCount: Math.max(resolvedUser.verifiedActionsCount || 0, res.user.verifiedActionsCount || 0),
            verifiedPoints: Math.max(resolvedUser.verifiedPoints || 0, res.user.verifiedPoints || 0),
            verifiedReusableBagUses: Math.max(
              resolvedUser.verifiedReusableBagUses || 0,
              res.user.verifiedReusableBagUses || 0
            ),
            verifiedBagsAvoided: Math.max(resolvedUser.verifiedBagsAvoided || 0, res.user.verifiedBagsAvoided || 0),
            ...(() => {
              const mergedBags = Math.max(resolvedUser.verifiedBagsAvoided || 0, res.user.verifiedBagsAvoided || 0);
              const mergedReusable = Math.max(
                resolvedUser.verifiedReusableBagUses || 0,
                res.user.verifiedReusableBagUses || 0
              );
              const mergedActions = Math.max(
                resolvedUser.verifiedActionsCount || 0,
                res.user.verifiedActionsCount || 0
              );
              const mergedCo2 = resolveUserCo2eGramsRange({
                verifiedBagsAvoided: mergedBags,
                verifiedReusableBagUses: mergedReusable,
                verifiedActionsCount: mergedActions,
              });
              return {
                verifiedCo2eAvoidedGramsMin: mergedCo2.co2eMinGrams,
                verifiedCo2eAvoidedGramsMax: mergedCo2.co2eMaxGrams,
              };
            })(),
          };
          if (isTopAdmin) mergedUser.role = 'TOP_ADMIN';
          if (isSessionCurrent(capturedEpoch, fbUser?.uid)) {
            persistVerifiedOnboardingSnapshot(mergedUser);
            void setCachedCategory('userProfile', mergedUser, { uid: fbUser.uid }).catch(() => {});
          }
          return {
            user: mergedUser,
            token: res.token,
            serviceError: sessionServiceError,
            profileReadFailed: profileReadFailed && !cachedOnboarding?.termsAccepted && !sameUidFallback?.termsAccepted,
            isReturningMember,
          };
        }
      } catch (apiErr) {
        console.warn('[Auth] Backend API session unreachable, using Firestore session:', apiErr);
      }
    }

    return {
      user: resolvedUser,
      token: existingToken && usedFreshCachedProfile ? existingToken : idToken,
      serviceError: sessionServiceError,
      profileReadFailed: profileReadFailed && !cachedOnboarding?.termsAccepted && !sameUidFallback?.termsAccepted,
      isReturningMember,
    };
  };

  if (!bypassCache && fbUser?.uid && !effectiveExtraFields && !effectiveFullName) {
    const promise = runResolution().finally(() => {
      inFlightSessionByUid.delete(fbUser.uid);
    });
    inFlightSessionByUid.set(fbUser.uid, promise);
    return promise;
  }

  return runResolution();
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [initialDisplayHint] = useState(() => readActiveDisplayProfileHint());
  const [user, setUser] = useState<User | null>(() =>
    initialDisplayHint ? buildOptimisticDisplayUser(initialDisplayHint) : null
  );
  const [isOptimisticSession, setIsOptimisticSession] = useState<boolean>(() =>
    Boolean(initialDisplayHint)
  );
  const [token, setToken] = useState<string | null>(getStoredToken());
  const [isLoading, setIsLoading] = useState<boolean>(() => !initialDisplayHint);
  const [serviceError, setServiceError] = useState<FirestoreServiceErrorState | null>(null);
  const [profileReadDegraded, setProfileReadDegraded] = useState<boolean>(false);
  const [agreementSkipped, setAgreementSkipped] = useState<boolean>(false);
  const [isReturningMember, setIsReturningMember] = useState<boolean>(() =>
    Boolean(initialDisplayHint)
  );
  const [firestoreEpoch, setFirestoreEpoch] = useState<number>(() => getFirestoreInstanceEpoch());
  const latestUserRef = useRef<User | null>(null);
  latestUserRef.current = user;
  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  const lastBypassRefreshAtRef = useRef<number>(0);

  const transitionAccountSession = useCallback(
    async (
      previousUid: string | null | undefined,
      nextUid: string | null | undefined,
      forceTeardown = false
    ): Promise<number> => {
      const cleanPrev = previousUid?.trim() || null;
      const cleanNext = nextUid?.trim() || null;
      const { epoch } = await coordinateAccountTransition({
        previousUid: cleanPrev,
        nextUid: cleanNext,
        forceTeardown,
        clearSnapshots: (prev) => {
          if (prev) {
            removeUserSnapshot(prev);
            clearAgreementSkippedInSession(prev);
            freshSignupUidSet.delete(prev);
            reconciledSessionUidSet.delete(prev);
            void clearUserLocalData(prev).catch(() => {});
          }
          clearActiveDisplayProfileHint();
          clearAllUserSnapshots();
        },
        invalidateCaches: () => {
          inFlightSessionByUid.clear();
          invalidateFirestoreCache();
        },
        resetUiState: () => {
          setIsOptimisticSession(false);
          setAgreementSkipped(false);
          setIsReturningMember(false);
          setProfileReadDegraded(false);
          setStoredToken(null);
          setToken(null);
          setUser(null);
        },
        resetLocalPushCache: (prev) => {
          resetLocalPushSessionCache(prev);
        },
        clearPersistence: async () => {
          await clearAllUserLocalData().catch(() => {});
          await clearClientFirestoreCacheOnSignOut().catch(() => {
            invalidateFirestoreCache();
          });
          setFirestoreEpoch(getFirestoreInstanceEpoch());
        },
      });
      return epoch;
    },
    []
  );

  useEffect(() => {
    return subscribeFirestoreServiceStatus((nextError) => {
      setServiceError(nextError);
    });
  }, []);

  // Initialize and observe Firebase Auth state or stored local token
  useEffect(() => {
    let isMounted = true;
    const bootStartedAt = Date.now();
    const { cycleId } = startInitializationCycle('AuthProvider.mount');
    const cachedHintAvailable = Boolean(initialDisplayHint);

    recordDiagnosticEvent({
      type: 'CACHE_HYDRATION_STARTED',
      status: 'info',
      cycleId,
      origin: 'AuthProvider',
      details: { hasDisplayHint: cachedHintAvailable },
    });
    updateStartupPhase(cachedHintAvailable ? 'restoring_session' : 'hydrating_cache', {
      cycleId,
      hasCachedContent: cachedHintAvailable,
      isOfflineOrLimited: !isDeviceOnline(),
    });
    if (cachedHintAvailable) {
      recordDiagnosticEvent({
        type: 'CACHE_HYDRATED',
        status: 'ok',
        cycleId,
        durationMs: Math.max(1, Date.now() - bootStartedAt),
        origin: 'AuthProvider.displayHint',
      });
      recordDiagnosticEvent({
        type: 'PROFILE_RESTORED',
        status: 'ok',
        cycleId,
        origin: 'AuthProvider.displayHint',
        details: { hasBio: Boolean(initialDisplayHint?.bio) },
      });
    }
    if (!isDeviceOnline()) {
      recordDiagnosticEvent({
        type: 'OFFLINE_MODE_ACTIVATED',
        status: 'warn',
        cycleId,
        origin: 'AuthProvider.boot',
      });
    }

    let firstAuthSettled = false;
    const finishInitialAuthStep = (authenticated: boolean) => {
      if (firstAuthSettled) return;
      firstAuthSettled = true;
      recordDiagnosticEvent({
        type: 'AUTH_RESTORED',
        status: 'ok',
        cycleId,
        durationMs: Date.now() - bootStartedAt,
        origin: 'AuthProvider',
        details: { authenticated },
      });
      markStartupReady({
        hasCachedContent: authenticated || cachedHintAvailable,
        isOfflineOrLimited: !isDeviceOnline() || Boolean(getCurrentFirestoreServiceStatus()),
      });
    };

    if (!auth) {
      // Firebase Auth unavailable, restore from local session token
      const currentToken = getStoredToken();
      if (currentToken) {
        api.getMe()
          .then((res) => {
            if (isMounted) {
              setActiveSessionUid(res.user?.id || null);
              setIsOptimisticSession(false);
              persistActiveDisplayProfileHint(res.user);
              setUser(res.user);
              finishInitialAuthStep(true);
            }
          })
          .catch(() => {
            if (isMounted) {
              setActiveSessionUid(null);
              setIsOptimisticSession(false);
              clearActiveDisplayProfileHint();
              setStoredToken(null);
              setToken(null);
              setUser(null);
              finishInitialAuthStep(false);
            }
          })
          .finally(() => {
            if (isMounted) setIsLoading(false);
          });
      } else {
        if (isMounted) {
          setIsOptimisticSession(false);
          clearActiveDisplayProfileHint();
          setUser(null);
          setIsLoading(false);
          finishInitialAuthStep(false);
        }
      }
      return () => {
        isMounted = false;
        markInitializationCycleCleanUnmount(cycleId);
      };
    }

    // Check if user is returning from a Google OAuth redirect (e.g. mobile browsers / WebViews)
    getRedirectResult(auth)
      .then(async (result) => {
        if (result && result.user && isMounted) {
          try {
            const prevUid =
              latestUserRef.current?.id || latestUserRef.current?.firebaseUid || getActiveSessionUid();
            const epoch = await transitionAccountSession(prevUid, result.user.uid);
            const fallbackUser =
              prevUid && prevUid === result.user.uid ? latestUserRef.current : null;
            const session = await resolveUserSession(result.user, undefined, undefined, fallbackUser);
            if (!isMounted || !isSessionCurrent(epoch, result.user.uid)) return;
            setIsOptimisticSession(false);
            persistActiveDisplayProfileHint(session.user);
            setStoredToken(session.token);
            setToken(session.token);
            setUser(session.user);
            setServiceError(session.serviceError);
            setProfileReadDegraded(session.profileReadFailed);
            setIsReturningMember(session.isReturningMember);
            setAgreementSkipped(hasSkippedAgreementInSession(session.user.id || session.user.firebaseUid));
            finishInitialAuthStep(true);
          } catch (resErr) {
            console.warn('[Auth] Redirect resolution note:', resErr);
          }
        }
      })
      .catch((redirectErr: any) => {
        // Silently log redirect state notes without breaking boot
        if (
          redirectErr?.code !== 'auth/missing-initial-state' &&
          redirectErr?.code !== 'auth/null-user'
        ) {
          console.warn('[Firebase Auth] Redirect result status:', redirectErr?.code || redirectErr?.message);
        }
      });

    const unsubscribe = onAuthStateChanged(auth, async (fbUser) => {
      if (!isMounted) return;

      if (fbUser) {
        try {
          const prevUid =
            latestUserRef.current?.id || latestUserRef.current?.firebaseUid || getActiveSessionUid();
          const epoch = await transitionAccountSession(prevUid, fbUser.uid);
          const fallbackUser =
            prevUid && prevUid === fbUser.uid ? latestUserRef.current : null;
          const session = await resolveUserSession(fbUser, undefined, undefined, fallbackUser);
          if (isMounted && isSessionCurrent(epoch, fbUser.uid)) {
            setIsOptimisticSession(false);
            persistActiveDisplayProfileHint(session.user);
            setStoredToken(session.token);
            setToken(session.token);
            setUser(session.user);
            setServiceError(session.serviceError);
            setProfileReadDegraded(session.profileReadFailed);
            setIsReturningMember(session.isReturningMember);
            setAgreementSkipped(hasSkippedAgreementInSession(session.user.id || session.user.firebaseUid));
            finishInitialAuthStep(true);
          }
        } catch (err) {
          console.warn('[Auth] Auth state restoration error:', err);
          if (isMounted) {
            setServiceError(reportFirestoreError(err, 'onAuthStateChanged'));
            setProfileReadDegraded(true);
            finishInitialAuthStep(Boolean(latestUserRef.current));
          }
        } finally {
          if (isMounted) setIsLoading(false);
        }
      } else {
        const prevUid =
          latestUserRef.current?.id || latestUserRef.current?.firebaseUid || getActiveSessionUid();
        const currentToken = getStoredToken();
        if (currentToken) {
          try {
            const res = await api.getMe();
            if (isMounted) {
              const apiUid = res.user?.id || res.user?.firebaseUid || '';
              if (prevUid && apiUid && prevUid !== apiUid) {
                await transitionAccountSession(prevUid, apiUid);
              } else {
                setActiveSessionUid(apiUid || null);
              }
              setIsOptimisticSession(false);
              persistActiveDisplayProfileHint(res.user);
              setUser(res.user);
              setIsReturningMember(true);
              finishInitialAuthStep(true);
            }
          } catch {
            if (isMounted) {
              setIsOptimisticSession(false);
              clearActiveDisplayProfileHint();
              if (prevUid) {
                await transitionAccountSession(prevUid, null);
              } else {
                setActiveSessionUid(null);
                setStoredToken(null);
                setToken(null);
                setUser(null);
                setIsReturningMember(false);
              }
              finishInitialAuthStep(false);
            }
          }
        } else if (isMounted) {
          setIsOptimisticSession(false);
          clearActiveDisplayProfileHint();
          if (prevUid) {
            await transitionAccountSession(prevUid, null);
          } else {
            setActiveSessionUid(null);
            setUser(null);
          }
          finishInitialAuthStep(false);
        }
        if (isMounted) setIsLoading(false);
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
      markInitializationCycleCleanUnmount(cycleId);
    };
  }, [transitionAccountSession, initialDisplayHint]);

  // Real-time synchronization of profile fields, stats, terms, and administrative status
  useEffect(() => {
    if (!user || !db || isOptimisticSession) return;
    const authUid = auth?.currentUser?.uid;
    if (!authUid) return;
    if (!isDeviceOnline() || isQuotaCircuitOpen()) return;
    const resolvedEmail = latestUserRef.current?.email || auth?.currentUser?.email || '';
    const isOwner = isDesignatedTopAdmin(resolvedEmail, authUid);
    const userId = authUid;
    if (!userId) return;

    let isListenerActive = true;
    let unsubUser: (() => void) | null = null;
    const attachTimer = setTimeout(() => {
      if (!isListenerActive || !db || !auth?.currentUser?.uid || isQuotaCircuitOpen()) return;
      try {
        const uRef = doc(db, 'users', userId);
        unsubUser = registerActiveFirestoreListener(
          onSnapshot(
            uRef,
          (snap) => {
            if (!isListenerActive) return;
            const currentUid = getActiveSessionUid();
            if (currentUid && currentUid !== userId) return;
            if (!snap.metadata?.fromCache) {
              recordFirestoreReadOrigin('AuthContext.userListener', snap.exists() ? 1 : 0, true);
              if (getCurrentFirestoreServiceStatus()) {
                clearFirestoreServiceStatus();
                setProfileReadDegraded(false);
              }
            }
            if (snap.exists()) {
              const data = snap.data();
              setUser((prev) => {
                if (!prev) return null;
                if (prev.id !== userId && prev.firebaseUid !== userId) return prev;
              const nextRole = isOwner ? 'TOP_ADMIN' : (data.role || prev.role);
              const nextFullName =
                data.fullName && !isGenericDisplayName(data.fullName, prev.email)
                  ? data.fullName
                  : prev.fullName;
              const nextProfileImage =
                data.profileImageUrl !== undefined ? data.profileImageUrl : prev.profileImageUrl;
              const nextAvatar = data.avatarUrl !== undefined ? data.avatarUrl : prev.avatarUrl;
              const nextBio = resolveAuthoritativeBio({
                remoteUser: data as Partial<User>,
                cachedUser: prev,
                fallbackUser: prev,
                localBioState: readLocalBioStateSync(userId),
              });

              // Never downgrade valid saved membership/terms state from partial/skeleton snapshots
              const nextMembershipCategory =
                typeof data.membershipCategory === 'string' && data.membershipCategory.trim()
                  ? (data.membershipCategory as MembershipCategory)
                  : prev.membershipCategory;
              const nextTermsAccepted =
                data.termsAccepted === true ? true : prev.termsAccepted;
              const nextTermsVersion =
                prev.termsAccepted === true &&
                prev.termsVersion === CURRENT_TERMS_VERSION &&
                (!data.termsVersion || typeof data.termsVersion !== 'string')
                  ? prev.termsVersion
                  : typeof data.termsVersion === 'string' && data.termsVersion.trim()
                  ? data.termsVersion
                  : prev.termsVersion;
              const nextTermsAcceptedAt =
                typeof data.termsAcceptedAt === 'string' && data.termsAcceptedAt.trim()
                  ? data.termsAcceptedAt
                  : prev.termsAcceptedAt;

              const nextNationality = data.nationality !== undefined ? data.nationality : prev.nationality;
              const nextCountry =
                data.countryOfResidence !== undefined ? data.countryOfResidence : prev.countryOfResidence;
              const nextStateRegion = data.stateRegion !== undefined ? data.stateRegion : prev.stateRegion;
              const nextCityTown = data.cityTown !== undefined ? data.cityTown : prev.cityTown;
              const nextAdminStatus = data.adminStatus ?? prev.adminStatus;
              const nextAccountStatus = data.accountStatus || prev.accountStatus;
              const nextVerifiedPoints = Math.max(Number(prev.verifiedPoints) || 0, Number(data.verifiedPoints) || 0);
              const nextVerifiedActions = Math.max(
                Number(prev.verifiedActionsCount) || 0,
                Number(data.verifiedActionsCount) || 0
              );
              const nextVerifiedBags = Math.max(
                Number(prev.verifiedBagsAvoided) || 0,
                Number(data.verifiedBagsAvoided) || 0
              );
              const nextVerifiedReusable = Math.max(
                Number(prev.verifiedReusableBagUses) || 0,
                Number(data.verifiedReusableBagUses) || 0
              );

              const nextVerifiedCo2 = resolveUserCo2eGramsRange({
                verifiedBagsAvoided: nextVerifiedBags,
                verifiedReusableBagUses: nextVerifiedReusable,
                verifiedActionsCount: nextVerifiedActions,
                verifiedCo2eAvoidedGramsMin: data.verifiedCo2eAvoidedGramsMin,
                verifiedCo2eAvoidedGramsMax: data.verifiedCo2eAvoidedGramsMax,
              });
              const nextVerifiedCo2Min = nextVerifiedCo2.co2eMinGrams;
              const nextVerifiedCo2Max = nextVerifiedCo2.co2eMaxGrams;

              if (
                prev.role !== nextRole ||
                prev.fullName !== nextFullName ||
                prev.profileImageUrl !== nextProfileImage ||
                prev.avatarUrl !== nextAvatar ||
                prev.bio !== nextBio ||
                prev.nationality !== nextNationality ||
                prev.countryOfResidence !== nextCountry ||
                prev.stateRegion !== nextStateRegion ||
                prev.cityTown !== nextCityTown ||
                prev.adminStatus !== nextAdminStatus ||
                prev.accountStatus !== nextAccountStatus ||
                prev.membershipCategory !== nextMembershipCategory ||
                prev.termsAccepted !== nextTermsAccepted ||
                prev.termsVersion !== nextTermsVersion ||
                prev.verifiedPoints !== nextVerifiedPoints ||
                prev.verifiedActionsCount !== nextVerifiedActions ||
                prev.verifiedBagsAvoided !== nextVerifiedBags ||
                prev.verifiedReusableBagUses !== nextVerifiedReusable ||
                prev.verifiedCo2eAvoidedGramsMin !== nextVerifiedCo2Min ||
                prev.verifiedCo2eAvoidedGramsMax !== nextVerifiedCo2Max
              ) {
                const updatedSnapshot: User = {
                  ...prev,
                  role: nextRole,
                  fullName: nextFullName,
                  profileImageUrl: nextProfileImage,
                  avatarUrl: nextAvatar,
                  bio: nextBio,
                  nationality: nextNationality,
                  countryOfResidence: nextCountry,
                  stateRegion: nextStateRegion,
                  cityTown: nextCityTown,
                  adminStatus: nextAdminStatus,
                  accountStatus: nextAccountStatus,
                  membershipCategory: nextMembershipCategory,
                  termsAccepted: nextTermsAccepted,
                  termsVersion: nextTermsVersion,
                  termsAcceptedAt: nextTermsAcceptedAt,
                  verifiedPoints: nextVerifiedPoints,
                  verifiedActionsCount: nextVerifiedActions,
                  verifiedBagsAvoided: nextVerifiedBags,
                  verifiedReusableBagUses: nextVerifiedReusable,
                  verifiedCo2eAvoidedGramsMin: nextVerifiedCo2Min,
                  verifiedCo2eAvoidedGramsMax: nextVerifiedCo2Max,
                };
                persistVerifiedOnboardingSnapshot(updatedSnapshot);
                persistActiveDisplayProfileHint(updatedSnapshot);
                void setCachedCategory('userProfile', updatedSnapshot, { uid: userId }).catch(() => {});
                if (
                  prev.role !== nextRole ||
                  prev.adminStatus !== nextAdminStatus
                ) {
                  void auth?.currentUser?.getIdToken(true).catch(() => {});
                }
                if (
                  prev.verifiedPoints !== nextVerifiedPoints ||
                  prev.verifiedActionsCount !== nextVerifiedActions
                ) {
                  void markCategoryStale('userSubmissions', { uid: userId }).catch(() => {});
                }
                return updatedSnapshot;
              }
              return prev;
            });
          }
        },
        (err) => {
          if (!isListenerActive) return;
          console.warn('[AuthContext] User doc snapshot listener error:', err);
          if ((err as { code?: string })?.code === 'permission-denied') {
            isListenerActive = false;
            if (unsubUser) {
              try {
                unsubUser();
              } catch {
                // ignore unsubscribe cleanup errors
              }
              unsubUser = null;
            }
            return;
          }
          if (isTransientOrQuotaFirestoreError(err)) {
            reportFirestoreError(err, 'AuthContext.onSnapshot');
          }
        }
      )
      );
      } catch (err) {
        console.warn('[AuthContext] Note subscribing to user doc:', err);
      }
    }, 150);

    return () => {
      isListenerActive = false;
      clearTimeout(attachTimer);
      if (unsubUser) unsubUser();
    };
  }, [user?.id, isOptimisticSession, firestoreEpoch]);

  const login = async (email: string, password: string) => {
    setIsLoading(true);
    const cleanEmail = email.trim();
    const prevUid =
      latestUserRef.current?.id || latestUserRef.current?.firebaseUid || getActiveSessionUid();
    let fbError: any = null;

    try {
      // 1. Try Firebase Authentication directly in client browser
      if (auth) {
        try {
          const userCredential = await signInWithEmailAndPassword(auth, cleanEmail, password);
          const fbUser = userCredential.user;
          const epoch = await transitionAccountSession(prevUid, fbUser.uid);
          const fallbackUser =
            prevUid && prevUid === fbUser.uid ? latestUserRef.current : null;
          const session = await resolveUserSession(fbUser, undefined, undefined, fallbackUser);
          if (!isSessionCurrent(epoch, fbUser.uid)) return;

          setIsOptimisticSession(false);
          persistActiveDisplayProfileHint(session.user);
          setStoredToken(session.token);
          setToken(session.token);
          setUser(session.user);
          setServiceError(session.serviceError);
          setProfileReadDegraded(session.profileReadFailed);
          setIsReturningMember(session.isReturningMember);
          setAgreementSkipped(hasSkippedAgreementInSession(session.user.id || session.user.firebaseUid));
          return;
        } catch (err: any) {
          fbError = err;
          console.warn('[Firebase Auth] signIn failed:', err?.code, err?.message);
        }
      }

      // 2. Fallback to backend direct login if available
      try {
        const localRes = await api.login({ email: cleanEmail, password });
        if (localRes && localRes.user) {
          const nextUid = localRes.user.id || localRes.user.firebaseUid || '';
          const epoch = await transitionAccountSession(prevUid, nextUid);
          if (nextUid && !isSessionCurrent(epoch, nextUid)) return;
          setIsOptimisticSession(false);
          persistActiveDisplayProfileHint(localRes.user);
          setStoredToken(localRes.token);
          setToken(localRes.token);
          setUser(localRes.user);
          setIsReturningMember(true);
          saveUserToFirestore(localRes.user).catch(() => {});
          return;
        }
      } catch (apiErr: any) {
        // If backend was reachable and specifically rejected credentials
        if (apiErr.message && !apiErr.message.includes('API route') && !apiErr.message.includes('Service endpoint')) {
          throw new Error(apiErr.message);
        }
      }

      // 3. If both failed, display clear, actionable Firebase error (previous Account A remains intact)
      if (fbError) {
        if (fbError.code === 'auth/invalid-credential' || fbError.code === 'auth/wrong-password') {
          throw new Error('Incorrect email or password. If you have not created an account yet, please click "Sign Up" below.');
        }
        if (fbError.code === 'auth/user-not-found') {
          throw new Error('No account found with this email. Please click "Sign Up" below to create an account.');
        }
        throw new Error(formatFirebaseAuthError(fbError));
      }

      throw new Error('Unable to sign in. Please verify your email and password, or create a new account.');
    } finally {
      setIsLoading(false);
    }
  };

  const signup = async (
    fullName: string,
    email: string,
    password: string,
    confirmPassword: string,
    membershipCategory?: MembershipCategory,
    termsAccepted?: boolean
  ) => {
    setIsLoading(true);
    const cleanEmail = email.trim();
    const cleanName = fullName.trim();
    const prevUid =
      latestUserRef.current?.id || latestUserRef.current?.firebaseUid || getActiveSessionUid();
    let fbError: any = null;

    try {
      if (password !== confirmPassword) {
        throw new Error('Passwords do not match.');
      }
      if (password.length < 6) {
        throw new Error('Password must be at least 6 characters long.');
      }
      if (!membershipCategory) {
        throw new Error('Please select a membership classification.');
      }
      if (!termsAccepted) {
        throw new Error('Please read and accept the Community Rules and Terms & Conditions.');
      }

      const termsAcceptedAt = new Date().toISOString();
      const extraFields: SessionExtraFields = {
        membershipCategory,
        termsAccepted: true,
        termsVersion: CURRENT_TERMS_VERSION,
        termsAcceptedAt,
      };

      // 1. Try Firebase Authentication directly in client browser
      if (auth) {
        const cleanEmailKey = cleanEmail.toLowerCase();
        pendingSignupByEmail.set(cleanEmailKey, { fullName: cleanName, extraFields });
        try {
          const userCredential = await createUserWithEmailAndPassword(auth, cleanEmail, password);
          const fbUser = userCredential.user;
          const epoch = await transitionAccountSession(prevUid, fbUser.uid);

          if (cleanName && fbUser) {
            await updateFirebaseProfile(fbUser, { displayName: cleanName }).catch(() => {});
          }

          if (fbUser?.uid) {
            freshSignupUidSet.add(fbUser.uid);
          }

          const session = await resolveUserSession(fbUser, cleanName, extraFields);
          if (!isSessionCurrent(epoch, fbUser.uid)) return;

          clearAgreementSkippedInSession(fbUser?.uid);
          setIsOptimisticSession(false);
          persistActiveDisplayProfileHint(session.user);
          setAgreementSkipped(false);
          setIsReturningMember(false);
          setProfileReadDegraded(session.profileReadFailed);
          setServiceError(session.serviceError);
          setStoredToken(session.token);
          setToken(session.token);
          setUser(session.user);
          return;
        } catch (err: any) {
          fbError = err;
          console.warn('[Firebase Auth] createUser failed:', err?.code, err?.message);
          if (err.code === 'auth/email-already-in-use') {
            throw new Error('An account with this email address already exists. Please sign in instead.');
          }
        } finally {
          pendingSignupByEmail.delete(cleanEmailKey);
        }
      }

      // 2. Fallback to backend direct signup if available
      try {
        const res = await api.signup({
          fullName: cleanName,
          email: cleanEmail,
          password,
          confirmPassword,
          ...extraFields,
        });

        if (res && res.user) {
          const nextUid = res.user.id || res.user.firebaseUid || '';
          const epoch = await transitionAccountSession(prevUid, nextUid);
          if (nextUid && !isSessionCurrent(epoch, nextUid)) return;
          setIsOptimisticSession(false);
          persistActiveDisplayProfileHint(res.user);
          setStoredToken(res.token);
          setToken(res.token);
          setUser(res.user);
          saveUserToFirestore(res.user).catch(() => {});
          return;
        }
      } catch (apiErr: any) {
        if (apiErr.message && !apiErr.message.includes('API route') && !apiErr.message.includes('Service endpoint')) {
          throw new Error(apiErr.message);
        }
      }

      // 3. If both failed, display formatted Firebase error
      if (fbError) {
        throw new Error(formatFirebaseAuthError(fbError));
      }

      throw new Error('Could not complete registration. Please check your details and try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const loginWithGoogle = async () => {
    setIsLoading(true);
    const prevUid =
      latestUserRef.current?.id || latestUserRef.current?.firebaseUid || getActiveSessionUid();
    try {
      if (!auth) {
        throw new Error('Google Authentication is initializing. Please sign in with email and password in the meantime.');
      }

      // Check if running inside an Android APK WebView (e.g. Webintoapp)
      if (isAndroidAppOrWebView()) {
        throw new Error(
          'Google Sign-In is restricted inside downloadable APK webviews because Android isolates popup session storage. Please sign in or register with your Email and Password below for instant access inside the APK.'
        );
      }

      let resultUser = null;
      try {
        const result = await signInWithPopup(auth, googleProvider);
        resultUser = result.user;
      } catch (popupErr: any) {
        if (popupErr?.code === 'auth/popup-closed-by-user' || popupErr?.code === 'auth/cancelled-popup-request') {
          return;
        }

        const isStorageOrPopupBlocked =
          popupErr?.code === 'auth/missing-initial-state' ||
          popupErr?.code === 'auth/popup-blocked' ||
          popupErr?.code === 'auth/web-storage-unsupported' ||
          (popupErr?.message && popupErr.message.includes('missing initial state'));

        if (isStorageOrPopupBlocked) {
          throw new Error(
            'Google Sign-In is restricted inside downloadable APK webviews because Android isolates popup session storage. Please sign in or register with your Email and Password below for instant access inside the APK.'
          );
        }

        throw popupErr;
      }

      if (resultUser) {
        const epoch = await transitionAccountSession(prevUid, resultUser.uid);
        const fallbackUser =
          prevUid && prevUid === resultUser.uid ? latestUserRef.current : null;
        const session = await resolveUserSession(resultUser, undefined, undefined, fallbackUser);
        if (!isSessionCurrent(epoch, resultUser.uid)) return;
        setIsOptimisticSession(false);
        persistActiveDisplayProfileHint(session.user);
        setStoredToken(session.token);
        setToken(session.token);
        setUser(session.user);
        setServiceError(session.serviceError);
        setProfileReadDegraded(session.profileReadFailed);
        setIsReturningMember(session.isReturningMember);
        setAgreementSkipped(hasSkippedAgreementInSession(session.user.id || session.user.firebaseUid));
      }
    } catch (err: any) {
      if (err?.code === 'auth/popup-closed-by-user' || err?.code === 'auth/cancelled-popup-request') {
        return;
      }
      if (err?.code === 'auth/unauthorized-domain') {
        throw new Error('This domain is not yet authorized in Firebase Console. Please add your deployment domain to Firebase Authentication -> Settings -> Authorized domains.');
      }
      throw new Error(formatFirebaseAuthError(err) || err.message || 'Google Sign-In was unsuccessful.');
    } finally {
      setIsLoading(false);
    }
  };

  const loginWithHandoffData = async (data: { uid: string; email: string; fullName: string; token: string }) => {
    setIsLoading(true);
    const prevUid =
      latestUserRef.current?.id || latestUserRef.current?.firebaseUid || getActiveSessionUid();
    try {
      const epoch = await transitionAccountSession(prevUid, data.uid);
      const cleanEmail = (data.email || '').toLowerCase().trim();
      const isTop = isDesignatedTopAdmin(cleanEmail, data.uid);

      let existingUser: User | null = null;
      try {
        existingUser = await resolveUserByIdentityFromFirestore(
          data.uid,
          cleanEmail,
          CURRENT_TERMS_VERSION
        );
      } catch (fsErr) {
        console.warn('[Firestore] Note reading user document on handoff:', fsErr);
      }

      if (!isSessionCurrent(epoch, data.uid)) return;

      if (existingUser) {
        let resolvedUser: User = { ...existingUser, id: data.uid, firebaseUid: data.uid };
        if (isTop) {
          resolvedUser.role = 'TOP_ADMIN';
          resolvedUser.adminStatus = 'ACTIVE';
          ensureAdminRecordInFirestore(data.uid, cleanEmail, data.fullName || resolvedUser.fullName, 'TOP_ADMIN').catch(() => {});
        }
        resolvedUser = await reconcileUserStatsFromFirestore(
          resolvedUser,
          isTop || resolvedUser.role === 'ADMIN'
        );
        if (!isSessionCurrent(epoch, data.uid)) return;
        setIsOptimisticSession(false);
        persistVerifiedOnboardingSnapshot(resolvedUser);
        persistActiveDisplayProfileHint(resolvedUser);
        setStoredToken(data.token);
        setToken(data.token);
        setUser(resolvedUser);
        setIsReturningMember(true);
        setAgreementSkipped(hasSkippedAgreementInSession(data.uid));
        return;
      }

      const initialRole: 'TOP_ADMIN' | 'ADMIN' | 'REGISTERED_USER' = isTop ? 'TOP_ADMIN' : 'REGISTERED_USER';
      if (initialRole === 'TOP_ADMIN') {
        ensureAdminRecordInFirestore(data.uid, cleanEmail, data.fullName, initialRole).catch(() => {});
      }

      let newUser: User = {
        id: data.uid,
        firebaseUid: data.uid,
        email: cleanEmail,
        fullName: data.fullName || cleanEmail.split('@')[0] || 'Movement Member',
        role: initialRole,
        accountStatus: 'ACTIVE',
        createdAt: new Date().toISOString(),
        verifiedActionsCount: 0,
        verifiedPoints: 0,
        verifiedReusableBagUses: 0,
        verifiedBagsAvoided: 0,
        verifiedCo2eAvoidedGramsMin: 0,
        verifiedCo2eAvoidedGramsMax: 0,
      };

      newUser = await reconcileUserStatsFromFirestore(newUser, initialRole === 'TOP_ADMIN');
      if (!isSessionCurrent(epoch, data.uid)) return;
      await saveUserToFirestore(newUser).catch(() => {});
      setIsOptimisticSession(false);
      persistVerifiedOnboardingSnapshot(newUser);
      persistActiveDisplayProfileHint(newUser);
      setStoredToken(data.token);
      setToken(data.token);
      setUser(newUser);
    } finally {
      setIsLoading(false);
    }
  };

  const logout = async () => {
    const logoutUid =
      user?.id || user?.firebaseUid || auth?.currentUser?.uid || getActiveSessionUid();
    setIsLoading(true);
    try {
      // Unsubscribe all active Watch listeners BEFORE clearing Auth credentials so Firestore
      // never receives a token-clear while an onSnapshot target is active.
      cleanupAllActiveFirestoreListeners();
      await unregisterDevicePushOnLogout(logoutUid || undefined).catch(() => {});
      if (auth) {
        await firebaseSignOut(auth).catch(() => {});
      }
      await api.logout().catch(() => {});
    } finally {
      clearSessionGreetingState(logoutUid);
      await transitionAccountSession(logoutUid, null, true);
      setIsLoading(false);
    }
  };

  const forgotPassword = async (email: string): Promise<string> => {
    const cleanEmail = email.trim();
    if (auth) {
      try {
        await sendPasswordResetEmail(auth, cleanEmail);
        return 'Password reset link sent to your email inbox.';
      } catch (fbErr: any) {
        console.warn('[Firebase Auth] password reset failed:', fbErr?.code);
      }
    }

    try {
      const res = await api.forgotPassword(cleanEmail);
      return res.message || 'Password reset instructions have been dispatched.';
    } catch (err: any) {
      throw new Error(err.message || 'Failed to request password reset.');
    }
  };

  const claimTopAdmin = async (bootstrapKey: string) => {
    setIsLoading(true);
    const cleanKey = bootstrapKey.trim();

    try {
      // 1. If currently signed-in user matches creator authority, grant immediately
      if (user && isDesignatedTopAdmin(user.email, user.id)) {
        const upgradedUser: User = {
          ...user,
          role: 'TOP_ADMIN',
        };
        setUser(upgradedUser);
        await saveUserToFirestore(upgradedUser).catch(() => {});
        ensureAdminRecordInFirestore(user.id, user.email, user.fullName, 'TOP_ADMIN').catch(() => {});
        return;
      }

      // 2. Try backend API endpoint if fullstack server is running
      let idToken: string | undefined = undefined;
      if (auth?.currentUser) {
        idToken = await auth.currentUser.getIdToken(true);
      }

      try {
        const res = await api.claimTopAdmin(cleanKey, idToken);
        if (res && res.user) {
          if (auth?.currentUser) {
            await auth.currentUser.getIdToken(true).catch(() => {});
          }
          setUser(res.user);
          await saveUserToFirestore(res.user).catch(() => {});
          return;
        }
      } catch (apiErr: any) {
        console.warn('[ClaimTopAdmin] Backend endpoint unreachable or rejected:', apiErr);
      }

      // 3. Client verification fallback (for static hosts like Vercel)
      if (user) {
        const userEmail = (user.email || '').toLowerCase().trim();
        const isEligible = isDesignatedTopAdmin(userEmail, user.id);
        if (isEligible) {
          const upgradedUser: User = {
            ...user,
            role: 'TOP_ADMIN',
          };
          setUser(upgradedUser);
          await saveUserToFirestore(upgradedUser).catch(() => {});
          return;
        }
      }

      throw new Error('Invalid/unauthorized request');
    } finally {
      setIsLoading(false);
    }
  };

  const refreshUser = useCallback(async (bypassCache = false) => {
    if (refreshInFlightRef.current) {
      return refreshInFlightRef.current;
    }
    const now = Date.now();
    if (bypassCache && now - lastBypassRefreshAtRef.current < 1500) {
      return;
    }

    const run = async () => {
      if (auth?.currentUser) {
        if (bypassCache) {
          lastBypassRefreshAtRef.current = Date.now();
          reconciledSessionUidSet.delete(auth.currentUser.uid);
          invalidateFirestoreCache('userDoc_' + auth.currentUser.uid);
          await Promise.all([
            markCategoryStale('userProfile', { uid: auth.currentUser.uid }),
            markCategoryStale('adminCheck', { uid: auth.currentUser.uid }),
          ]).catch(() => {});
        }
        try {
          const session = await resolveUserSession(
            auth.currentUser,
            undefined,
            undefined,
            latestUserRef.current,
            bypassCache
          );
          setIsOptimisticSession(false);
          persistActiveDisplayProfileHint(session.user);
          setUser(session.user);
          setServiceError(session.serviceError);
          setProfileReadDegraded(session.profileReadFailed);
          setIsReturningMember(session.isReturningMember);
          setAgreementSkipped(hasSkippedAgreementInSession(session.user.id || session.user.firebaseUid));
          return;
        } catch (err) {
          setServiceError(reportFirestoreError(err, 'refreshUser'));
          setProfileReadDegraded(true);
          return;
        }
      }
      if (!getStoredToken()) return;
      try {
        const res = await api.getMe();
        setIsOptimisticSession(false);
        persistActiveDisplayProfileHint(res.user);
        setUser(res.user);
      } catch {
        // ignore
      }
    };

    const promise = run().finally(() => {
      if (refreshInFlightRef.current === promise) {
        refreshInFlightRef.current = null;
      }
    });
    refreshInFlightRef.current = promise;
    return promise;
  }, []);

  const clearServiceError = useCallback(() => {
    clearFirestoreServiceStatus();
    setServiceError(null);
    setProfileReadDegraded(false);
  }, []);

  const skipAgreementPrompt = () => {
    const targetUid = auth?.currentUser?.uid || user?.id || (user as any)?.firebaseUid;
    if (!targetUid || !isReturningMember || freshSignupUidSet.has(targetUid)) {
      console.warn('[OnboardingAudit] Fresh signup accounts cannot defer Terms & Conditions acceptance.');
      return;
    }
    markAgreementSkippedInSession(targetUid);
    recordOnboardingDeferralAudit(targetUid, 'ALREADY_COMPLETED_BY_RETURNING_USER');
    setAgreementSkipped(true);
  };

  const updateProfile = async (
    fullNameOrUpdates?: string | ProfileUpdatePayload,
    profileImageUrl?: string,
    bio?: string
  ): Promise<{ syncStatus: 'synced' | 'queued'; savedLocallyOnly: boolean }> => {
    const payload: ProfileUpdatePayload =
      typeof fullNameOrUpdates === 'object' && fullNameOrUpdates !== null
        ? { ...fullNameOrUpdates }
        : {
            ...(fullNameOrUpdates !== undefined ? { fullName: fullNameOrUpdates } : {}),
            ...(profileImageUrl !== undefined ? { profileImageUrl } : {}),
            ...(bio !== undefined ? { bio } : {}),
          };

    if (payload.profileImageUrl !== undefined && payload.avatarUrl === undefined) {
      payload.avatarUrl = payload.profileImageUrl;
    }

    if (auth?.currentUser && payload.fullName) {
      await updateFirebaseProfile(auth.currentUser, { displayName: payload.fullName }).catch(() => {});
    }

    const isOnboardingUpdate =
      payload.membershipCategory !== undefined ||
      payload.termsAccepted !== undefined ||
      payload.termsVersion !== undefined;

    const targetId = auth?.currentUser?.uid || user?.id;
    let queuedProfileOffline = false;
    const syncStartedAt = Date.now();

    if (targetId && payload.bio !== undefined) {
      await recordLocalBioChange(targetId, payload.bio, { pendingSync: true }).catch(() => {});
    }

    recordDiagnosticEvent({
      type: 'PROFILE_SYNC_STARTED',
      status: 'info',
      origin: 'updateProfile',
      details: { hasBio: payload.bio !== undefined, isOnboardingUpdate },
    });

    if (targetId) {
      if (!isOnboardingUpdate && !isDeviceOnline()) {
        await enqueueOfflineAction({
          operationId: `profile_${targetId}`,
          uid: targetId,
          kind: 'profile_update',
          title: 'Profile Update',
          status: 'WAITING_FOR_CONNECTION',
          payload: { updates: payload },
        });
        queuedProfileOffline = true;
        recordDiagnosticEvent({
          type: 'OFFLINE_MODE_ACTIVATED',
          status: 'warn',
          origin: 'updateProfile.offline',
        });
      } else {
        try {
          // Persist directly to Firestore with allowlisted profile keys (never wipes verifiedPoints)
          await updateUserProfileFieldsInFirestore(targetId, payload, user || undefined);
          if (payload.bio !== undefined) {
            await markLocalBioSynced(targetId, payload.bio).catch(() => {});
          }
          recordDiagnosticEvent({
            type: 'PROFILE_SYNC_COMPLETED',
            status: 'ok',
            durationMs: Date.now() - syncStartedAt,
            origin: 'updateProfile',
          });
        } catch (fsErr: any) {
          const errCat = classifyFirestoreError(fsErr);
          recordDiagnosticEvent({
            type: 'PROFILE_SYNC_FAILED',
            status: 'error',
            durationMs: Date.now() - syncStartedAt,
            origin: 'updateProfile',
            errorCode: fsErr?.code || errCat,
            errorSummary: fsErr?.message || 'Profile update sync failed',
          });
          if (!isOnboardingUpdate && (errCat === 'UNAVAILABLE' || errCat === 'QUOTA_EXCEEDED' || !isDeviceOnline())) {
            await enqueueOfflineAction({
              operationId: `profile_${targetId}`,
              uid: targetId,
              kind: 'profile_update',
              title: 'Profile Update',
              status: isDeviceOnline() ? 'FAILED' : 'WAITING_FOR_CONNECTION',
              payload: { updates: payload },
            });
            queuedProfileOffline = true;
            if (errCat === 'QUOTA_EXCEEDED') {
              reportFirestoreError(fsErr, 'updateProfile');
            }
          } else if (
            errCat === 'QUOTA_EXCEEDED' ||
            errCat === 'PERMISSION_DENIED' ||
            errCat === 'UNAVAILABLE' ||
            errCat === 'AUTH'
          ) {
            throw new Error(formatFirestoreErrorMessage(fsErr));
          } else {
            throw fsErr;
          }
        }
      }
    }

    if (user) {
      const mergedLocal: User = {
        ...user,
        ...(targetId ? { id: targetId, firebaseUid: targetId } : {}),
        ...(payload.fullName !== undefined ? { fullName: payload.fullName } : {}),
        ...(payload.profileImageUrl !== undefined ? { profileImageUrl: payload.profileImageUrl } : {}),
        ...(payload.avatarUrl !== undefined ? { avatarUrl: payload.avatarUrl } : {}),
        ...(payload.bio !== undefined ? { bio: payload.bio } : {}),
        ...(payload.nationality !== undefined ? { nationality: payload.nationality } : {}),
        ...(payload.countryOfResidence !== undefined ? { countryOfResidence: payload.countryOfResidence } : {}),
        ...(payload.stateRegion !== undefined ? { stateRegion: payload.stateRegion } : {}),
        ...(payload.cityTown !== undefined ? { cityTown: payload.cityTown } : {}),
        ...(payload.gender !== undefined ? { gender: payload.gender } : {}),
        ...(payload.ageRange !== undefined ? { ageRange: payload.ageRange } : {}),
        ...(payload.dateOfBirth !== undefined ? { dateOfBirth: payload.dateOfBirth } : {}),
        ...(payload.institutionName !== undefined ? { institutionName: payload.institutionName } : {}),
        ...(payload.institutionCountry !== undefined ? { institutionCountry: payload.institutionCountry } : {}),
        ...(payload.environmentalInterests !== undefined ? { environmentalInterests: payload.environmentalInterests } : {}),
        ...(payload.preferredLanguage !== undefined ? { preferredLanguage: payload.preferredLanguage } : {}),
        ...(payload.socialLinks !== undefined ? { socialLinks: payload.socialLinks } : {}),
        ...(payload.profilePrivacy !== undefined ? { profilePrivacy: payload.profilePrivacy } : {}),
        ...(payload.membershipCategory !== undefined ? { membershipCategory: payload.membershipCategory } : {}),
        ...(payload.termsAccepted !== undefined ? { termsAccepted: payload.termsAccepted } : {}),
        ...(payload.termsVersion !== undefined ? { termsVersion: payload.termsVersion } : {}),
        ...(payload.termsAcceptedAt !== undefined ? { termsAcceptedAt: payload.termsAcceptedAt } : {}),
        updatedAt: new Date().toISOString(),
      };
      persistVerifiedOnboardingSnapshot(mergedLocal);
      persistActiveDisplayProfileHint(mergedLocal);
      if (targetId) {
        await setCachedCategory('userProfile', mergedLocal, { uid: targetId }).catch(() => {});
        await setCachedCategory('publicUserProfiles', mergedLocal, { subKey: targetId }).catch(() => {});
      }
      setUser(mergedLocal);
      if (isOnboardingUpdate && mergedLocal.termsAccepted === true && mergedLocal.termsVersion === CURRENT_TERMS_VERSION) {
        clearAgreementSkippedInSession(targetId);
        setAgreementSkipped(false);
      }
    }

    if (!queuedProfileOffline && isDeviceOnline()) {
      // Best-effort sync to backend API without letting stale db.json overwrite Firestore metrics
      await api.updateProfile(payload).catch(() => null);
    }
    if (targetId) {
      invalidateFirestoreCache('userDoc_' + targetId);
    }
    void markCategoryStale('registeredUsers').catch(() => {});
    void markCategoryStale('publicUserProfiles').catch(() => {});
    void markCategoryStale('rankings').catch(() => {});

    return {
      syncStatus: queuedProfileOffline ? 'queued' : 'synced',
      savedLocallyOnly: queuedProfileOffline,
    };
  };

  const isTopAdmin =
    !isOptimisticSession &&
    (user?.role === 'TOP_ADMIN' ||
      isDesignatedTopAdmin(user?.email, user?.id || (user as any)?.firebaseUid));
  const isAdmin =
    !isOptimisticSession &&
    (isTopAdmin ||
      (user?.role === 'ADMIN' &&
        (user as any)?.adminStatus !== 'INACTIVE' &&
        user?.accountStatus !== 'INACTIVE'));
  const isAuthenticated = !!user;

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        isLoading,
        isAuthenticated,
        isTopAdmin,
        isAdmin,
        serviceError,
        profileReadDegraded,
        agreementSkipped,
        isReturningMember,
        isOptimisticSession,
        login,
        signup,
        loginWithGoogle,
        loginWithHandoffData,
        logout,
        forgotPassword,
        claimTopAdmin,
        refreshUser,
        clearServiceError,
        skipAgreementPrompt,
        updateProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
