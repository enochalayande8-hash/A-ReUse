import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { AuthProvider, useAuth } from './services/auth/AuthContext';
import {
  BackgroundTasksProvider,
  BackgroundTaskToaster,
} from './services/background/BackgroundTasksContext';
import { Navbar } from './components/Navbar';
import { Footer } from './components/Footer';
import { Modal } from './components/Modal';
import { AuthPages } from './pages/AuthPages';
import { TopAdminClaimModal } from './components/TopAdminClaimModal';
import { HomeDashboard } from './pages/HomeDashboard';
import { ChallengePage } from './pages/ChallengePage';
import { ProofPage } from './pages/ProofPage';
import { WinPage } from './pages/WinPage';
import { RankPage } from './pages/RankPage';
import { ConnectPage } from './pages/ConnectPage';
import { ProfilePage } from './pages/ProfilePage';
import { AdminReviewPage } from './pages/AdminReviewPage';
import { TopAdminPanel } from './pages/TopAdminPanel';
import { ChromeAuthReceiver } from './components/ChromeAuthReceiver';
import { NotificationCenter } from './components/NotificationCenter';
import { MembershipAndTermsModal } from './components/MembershipAndTermsModal';
import { ServiceUnavailableBanner } from './components/ServiceUnavailableBanner';
import { StartupSplash } from './components/StartupSplash';
import {
  AppearanceBackdrop,
  AppearanceBanner,
  AppearanceCornerLayer,
  AppearancePreviewBar,
  AppearanceSnowfall,
} from './components/AppearanceLayer';
import {
  isAppearanceEffectivelyActive,
  normalizeAppearanceConfig,
} from './utils/appearancePresets';
import { CURRENT_TERMS_VERSION } from './utils/communityPolicy';
import { isChallengeActive } from './utils/challengeUtils';
import {
  clearFirestoreServiceStatus,
  getCurrentFirestoreServiceStatus,
  isTransientOrQuotaFirestoreError,
  reportFirestoreError,
} from './utils/firestoreErrors';
import {
  readPublicSnapshot,
  writePublicSnapshot,
  readUserSnapshot,
  writeUserSnapshot,
} from './utils/offlineSnapshotCache';
import { subscribeForegroundPushMessages } from './services/firebase/messagingService';
import { api, ApiHttpError, getStoredToken } from './services/api';
import { auth } from './services/firebase/firebaseAuth';
import { ensureEducationCatalogCached } from './utils/environmentalEducation';
import {
  flushPendingActions,
  getCachedCategory,
  getStartupStatusSnapshot,
  isDeviceOnline,
  isQuotaCircuitOpen,
  markCategoryStale,
  markStartupReady,
  readActiveDisplayProfileHint,
  recordDiagnosticEvent,
  registerReconnectHandler,
  setActiveDiagnosticScreen,
  setCachedCategory,
  shouldFetchCategory,
  StartupStatusSnapshot,
  subscribeStartupStatus,
  subscribeSyncStatus,
} from './services/localFirst';
import {
  fetchChallengesFromFirestore,
  fetchPrizesFromFirestore,
  fetchCommunityPostsPageFromFirestore,
  CONNECT_FEED_PAGE_SIZE,
  fetchOrgProfileFromFirestore,
  fetchAppearanceFromFirestore,
  saveAppearanceToFirestore,
  fetchUserSubmissionsFromFirestore,
  fetchAdminSubmissionsFromFirestore,
  fetchPeerReviewQueueFromFirestore,
  fetchRankingsSnapshotFromFirestore,
  fetchMyMasterChallengeRegistrationsFromFirestore,
  computeRankingsFromFirestoreFallback,
  restoreRankingsDataInFirestore,
  invalidateFirestoreCache,
  verifyFirestoreConnection,
} from './services/firebase/firestoreService';
import {
  getConnectPaginationCursorFromPosts,
  mergeCommunityPostsPage,
} from './utils/connectUtils';
import {
  normalizeRankingsBoardsPayload,
  sortAndRankGlobalLeaderboard,
} from './utils/rankingUtils';
import {
  Challenge,
  Prize,
  LeaderboardEntry,
  ChallengeLeaderboardEntry,
  CommunityPost,
  ProofSubmission,
  PeerReviewQueueItem,
  MasterChallengeRegistration,
  MasterGroupScoreboardEntry,
  OrganizationProfile,
  AppearanceConfig,
  RankingsResponse,
  DEFAULT_ORGANIZATION_PROFILE,
  DEFAULT_ORIGINAL_APPEARANCE,
} from './types';

const MainContent: React.FC = () => {
  const {
    user,
    isLoading: authLoading,
    isAuthenticated,
    isAdmin,
    isTopAdmin,
    serviceError,
    profileReadDegraded,
    agreementSkipped,
    isReturningMember,
    isOptimisticSession,
    refreshUser,
    clearServiceError,
    skipAgreementPrompt,
    updateProfile,
  } = useAuth();

  const [syncOnline, setSyncOnline] = useState<boolean>(() => isDeviceOnline());
  const [startupStatus, setStartupStatus] = useState<StartupStatusSnapshot>(() =>
    getStartupStatusSnapshot()
  );
  const [splashTimedOut, setSplashTimedOut] = useState<boolean>(false);

  // Navigation State
  const [currentTab, setCurrentTab] = useState<string>('home');

  // Modals
  const [authModalOpen, setAuthModalOpen] = useState<boolean>(false);
  const [authMode, setAuthMode] = useState<'login' | 'signup' | 'forgot-password'>('login');
  const [ownerSetupModalOpen, setOwnerSetupModalOpen] = useState<boolean>(false);
  const [notificationsModalOpen, setNotificationsModalOpen] = useState<boolean>(false);
  const [unreadNotificationsCount, setUnreadNotificationsCount] = useState<number>(0);

  // Application Data (hydrated from bounded local snapshots so temporary quota limits never blank active views)
  const [initialPublicSnapshot] = useState(() => readPublicSnapshot());
  const [challenges, setChallenges] = useState<Challenge[]>(
    () => initialPublicSnapshot?.challenges || []
  );
  const [prizes, setPrizes] = useState<Prize[]>(() => initialPublicSnapshot?.prizes || []);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>(
    () => initialPublicSnapshot?.leaderboard || []
  );
  const [challengeLeaderboards, setChallengeLeaderboards] = useState<
    Record<string, ChallengeLeaderboardEntry[]>
  >(() => initialPublicSnapshot?.challengeLeaderboards || {});
  const [masterChallengeLeaderboards, setMasterChallengeLeaderboards] = useState<
    Record<string, ChallengeLeaderboardEntry[]>
  >(() => initialPublicSnapshot?.masterChallengeLeaderboards || {});
  const [masterGroupScoreboards, setMasterGroupScoreboards] = useState<
    Record<string, MasterGroupScoreboardEntry[]>
  >(() => initialPublicSnapshot?.masterGroupScoreboards || {});
  const [participantCounts, setParticipantCounts] = useState<Record<string, number>>(
    () => initialPublicSnapshot?.participantCounts || {}
  );
  const [communityPosts, setCommunityPosts] = useState<CommunityPost[]>(
    () => initialPublicSnapshot?.communityPosts || []
  );
  const [userSubmissions, setUserSubmissions] = useState<ProofSubmission[]>([]);
  const [masterRegistrations, setMasterRegistrations] = useState<MasterChallengeRegistration[]>([]);
  const [pendingReviewsCount, setPendingReviewsCount] = useState<number>(0);
  const [peerQueueItems, setPeerQueueItems] = useState<PeerReviewQueueItem[]>([]);
  const [focusPeerReview, setFocusPeerReview] = useState<boolean>(false);
  const [orgProfile, setOrgProfile] = useState<OrganizationProfile>(
    () => initialPublicSnapshot?.orgProfile || DEFAULT_ORGANIZATION_PROFILE
  );
  const [publishedAppearance, setPublishedAppearance] = useState<AppearanceConfig>(() =>
    normalizeAppearanceConfig(initialPublicSnapshot?.appearance || DEFAULT_ORIGINAL_APPEARANCE)
  );
  const [previewAppearance, setPreviewAppearance] = useState<AppearanceConfig | null>(null);
  const [isSavingPreviewAppearance, setIsSavingPreviewAppearance] = useState<boolean>(false);
  const [previewAppearanceError, setPreviewAppearanceError] = useState<string | null>(null);
  const [challengesUnavailable, setChallengesUnavailable] = useState<boolean>(false);
  const [prizesUnavailable, setPrizesUnavailable] = useState<boolean>(false);
  const [rankingsUnavailable, setRankingsUnavailable] = useState<boolean>(false);
  const [rankingsStaleInfo, setRankingsStaleInfo] = useState<{
    isStale: boolean;
    updatedAt?: string;
    reason?: string;
  }>(() => ({
    isStale: Boolean(initialPublicSnapshot?.leaderboard?.length),
    updatedAt: initialPublicSnapshot?.savedAt,
  }));
  const [postsUnavailable, setPostsUnavailable] = useState<boolean>(false);
  const [hasMorePosts, setHasMorePosts] = useState<boolean>(false);
  const [isLoadingMorePosts, setIsLoadingMorePosts] = useState<boolean>(false);
  const [preselectedChallengeId, setPreselectedChallengeId] = useState<string | null>(null);
  const [focusedChallengeId, setFocusedChallengeId] = useState<string | null>(null);

  const publicFetchInFlightRef = useRef<Promise<void> | null>(null);
  const lastPublicFetchAtRef = useRef<number>(0);
  const postsNextCursorRef = useRef<any>(null);
  const loadedExtraPostsRef = useRef<CommunityPost[]>([]);
  const userFetchInFlightRef = useRef<Promise<void> | null>(null);
  const lastUserFetchAtRef = useRef<number>(0);
  const lastUserFetchKeyRef = useRef<string>('');
  const hydratedSnapshotUidRef = useRef<string>('');
  const lastMemberListSyncUidRef = useRef<string>('');
  const lastMemberListSyncAtRef = useRef<number>(0);
  const activeUserIdRef = useRef<string>(user?.id || '');
  activeUserIdRef.current = user?.id || '';
  const isAdminRef = useRef<boolean>(isAdmin);
  isAdminRef.current = isAdmin;
  const isTopAdminRef = useRef<boolean>(isTopAdmin);
  isTopAdminRef.current = isTopAdmin;
  const isOptimisticSessionRef = useRef<boolean>(isOptimisticSession);
  isOptimisticSessionRef.current = isOptimisticSession;
  const challengesRef = useRef<Challenge[]>(challenges);
  challengesRef.current = challenges;
  const communityPostsRef = useRef<CommunityPost[]>(communityPosts);
  communityPostsRef.current = communityPosts;
  const currentTabRef = useRef<string>(currentTab);
  currentTabRef.current = currentTab;
  const connectSyncInFlightRef = useRef<Promise<void> | null>(null);
  const lastConnectResumeAtRef = useRef<number>(0);
  const lastPushSyncAtRef = useRef<number>(0);
  const userEmailRef = useRef<string | undefined>(user?.email);
  userEmailRef.current = user?.email;

  useEffect(() => {
    setActiveDiagnosticScreen(currentTab || 'home');
  }, [currentTab]);

  const normalizeTab = (tab?: string | null): string => {
    if (!tab) return 'home';
    if (tab === 'challenges') return 'challenge';
    return tab;
  };

  const handleNavigateTab = (tab: string) => {
    setCurrentTab(normalizeTab(tab));
  };

  const handleNavigateToPeerReview = () => {
    setFocusPeerReview(true);
    setCurrentTab('challenge');
  };

  const handleViewChallengeDetails = (challengeId: string) => {
    setFocusedChallengeId(challengeId);
    setCurrentTab('challenge');
  };

  const handleSelectChallengeForProof = (challengeId: string) => {
    setPreselectedChallengeId(challengeId);
    setCurrentTab('proof');
  };

  // Fetch Public Data (Deduplicated + cooldown-protected + selective dirtyOnly sync)
  const fetchPublicData = useCallback(
    async (options?: {
      force?: boolean;
      dirtyOnly?: boolean;
      freshRankings?: boolean;
      manualRankings?: boolean;
    }) => {
      const force = Boolean(options?.force);
      const dirtyOnly = Boolean(options?.dirtyOnly);
      const freshRankings = Boolean(options?.freshRankings);
      const manualRankings = Boolean(options?.manualRankings);
      const now = Date.now();

      if (!force) {
        if (publicFetchInFlightRef.current) {
          if (!dirtyOnly) {
            return publicFetchInFlightRef.current;
          }
          await publicFetchInFlightRef.current.catch(() => {});
        }
        if (!dirtyOnly && lastPublicFetchAtRef.current > 0 && Date.now() - lastPublicFetchAtRef.current < 15_000) {
          return;
        }
      }

      const run = async () => {
        const remoteSyncStartedAt = Date.now();
        try {
          if (!isDeviceOnline()) {
            const [cachedCh, cachedPrz, cachedRank, cachedPosts, cachedOrg, cachedApp] = await Promise.all([
              getCachedCategory<Challenge[]>('challenges', { allowExpired: true }),
              getCachedCategory<Prize[]>('prizes', { allowExpired: true }),
              getCachedCategory<RankingsResponse>('rankings', { allowExpired: true }),
              getCachedCategory<{ posts: CommunityPost[]; hasMore?: boolean }>('connectPostsPage1', {
                allowExpired: true,
              }),
              getCachedCategory<OrganizationProfile>('orgProfile', { allowExpired: true }),
              getCachedCategory<AppearanceConfig>('appearance', { allowExpired: true }),
            ]);
            if (cachedCh?.data?.length) setChallenges(cachedCh.data);
            if (cachedPrz?.data?.length) setPrizes(cachedPrz.data);
            if (cachedRank?.data) {
              setLeaderboard(cachedRank.data.globalLeaderboard || []);
              setChallengeLeaderboards(cachedRank.data.challengeLeaderboards || {});
              setMasterChallengeLeaderboards(cachedRank.data.masterChallengeLeaderboards || {});
              setMasterGroupScoreboards(cachedRank.data.masterGroupScoreboards || {});
              setParticipantCounts(cachedRank.data.participantCounts || {});
              setRankingsStaleInfo({
                isStale: true,
                updatedAt: cachedRank.updatedAtIso,
                reason: 'OFFLINE_CACHE',
              });
            }
            if (cachedPosts?.data?.posts?.length) {
              setCommunityPosts(cachedPosts.data.posts);
              setHasMorePosts(Boolean(cachedPosts.data.hasMore));
            }
            if (cachedOrg?.data) setOrgProfile(cachedOrg.data);
            if (cachedApp?.data) setPublishedAppearance(normalizeAppearanceConfig(cachedApp.data));
            return;
          }

          const [
            shouldFetchChallenges,
            shouldFetchPrizes,
            shouldFetchRankings,
            shouldFetchPosts,
            shouldFetchOrg,
            shouldFetchAppearance,
            cachedRankings,
          ] = await Promise.all([
            shouldFetchCategory('challenges', { force }),
            shouldFetchCategory('prizes', { force }),
            shouldFetchCategory('rankings', { force: force || freshRankings }),
            shouldFetchCategory('connectPostsPage1', { force }),
            shouldFetchCategory('orgProfile', { force }),
            shouldFetchCategory('appearance', { force }),
            getCachedCategory<RankingsResponse>('rankings', { allowExpired: true }),
          ]);

          if (
            dirtyOnly &&
            !force &&
            !shouldFetchChallenges &&
            !shouldFetchPrizes &&
            !shouldFetchRankings &&
            !shouldFetchPosts &&
            !shouldFetchOrg &&
            !shouldFetchAppearance
          ) {
            return;
          }

          recordDiagnosticEvent({
            type: 'REMOTE_SYNC_STARTED',
            status: 'info',
            origin: 'App.fetchPublicData',
            details: { force, dirtyOnly, freshRankings },
          });

          let fsChallengesOk = !shouldFetchChallenges;
          let fsPrizesOk = !shouldFetchPrizes;
          let fsPostsOk = !shouldFetchPosts;
          let fsRankOk = false;
          let fsOrgOk = !shouldFetchOrg;
          let fsAppearanceOk = !shouldFetchAppearance;
          let rankingsServiceLimited = false;

          const [
            chRes,
            przRes,
            rankingsRes,
            postRes,
            orgRes,
            fsChallenges,
            fsPrizes,
            fsPostsPage,
            fsOrg,
            fsAppearance,
          ] = await Promise.all([
            shouldFetchChallenges
              ? api.getChallenges().catch(() => ({ challenges: [] as Challenge[] }))
              : Promise.resolve({ challenges: [] as Challenge[] }),
            shouldFetchPrizes
              ? api.getPrizes().catch(() => ({ prizes: [] as Prize[] }))
              : Promise.resolve({ prizes: [] as Prize[] }),
            shouldFetchRankings
              ? api
                  .getRankings(freshRankings, manualRankings)
                  .then((res) => {
                    if (
                      res &&
                      !res.stale &&
                      !res.localFallbackMode &&
                      Array.isArray(res.globalLeaderboard)
                    ) {
                      void setCachedCategory('rankings', res).catch(() => {});
                    }
                    return res;
                  })
                  .catch((err) => {
                    if (
                      err instanceof ApiHttpError &&
                      (err.status === 503 || err.code === 'QUOTA_EXCEEDED' || err.code === 'UNAVAILABLE')
                    ) {
                      rankingsServiceLimited = true;
                      reportFirestoreError(err, 'fetchPublicData.rankings');
                    }
                    return cachedRankings?.data || null;
                  })
              : Promise.resolve(cachedRankings?.data || null),
            shouldFetchPosts
              ? api.getCommunityPosts().catch(() => ({ posts: [] as CommunityPost[] }))
              : Promise.resolve({ posts: [] as CommunityPost[] }),
            shouldFetchOrg
              ? api.getOrgProfile().catch(() => ({ profile: undefined }))
              : Promise.resolve({ profile: undefined }),
            shouldFetchChallenges
              ? fetchChallengesFromFirestore(true, force)
                  .then((res) => {
                    fsChallengesOk = true;
                    return res;
                  })
                  .catch((err) => {
                    if (isTransientOrQuotaFirestoreError(err)) {
                      reportFirestoreError(err, 'fetchPublicData.challenges');
                    }
                    return [] as Challenge[];
                  })
              : Promise.resolve(null),
            shouldFetchPrizes
              ? fetchPrizesFromFirestore(true, force)
                  .then((res) => {
                    fsPrizesOk = true;
                    return res;
                  })
                  .catch((err) => {
                    if (isTransientOrQuotaFirestoreError(err)) {
                      reportFirestoreError(err, 'fetchPublicData.prizes');
                    }
                    return [] as Prize[];
                  })
              : Promise.resolve(null),
            shouldFetchPosts
              ? fetchCommunityPostsPageFromFirestore({
                  pageSize: CONNECT_FEED_PAGE_SIZE,
                  bypassCache: force,
                  checkForUpdates: true,
                  throwOnError: true,
                })
                  .then((res) => {
                    fsPostsOk = true;
                    return res;
                  })
                  .catch((err) => {
                    if (isTransientOrQuotaFirestoreError(err)) {
                      reportFirestoreError(err, 'fetchPublicData.communityPosts');
                    }
                    return { posts: [] as CommunityPost[], lastCursor: null, hasMore: false };
                  })
              : Promise.resolve(null),
            shouldFetchOrg
              ? fetchOrgProfileFromFirestore(true, force)
                  .then((res) => {
                    fsOrgOk = true;
                    return res;
                  })
                  .catch(() => null)
              : Promise.resolve(null),
            shouldFetchAppearance
              ? fetchAppearanceFromFirestore(true, force)
                  .then((res) => {
                    fsAppearanceOk = true;
                    return res;
                  })
                  .catch(() => null)
              : Promise.resolve(null),
          ]);

          // Only treat /api/rankings as authoritative if it did not come from Express local-store fallback (data/db.json).
          // During quota exhaustion or valid empty Firestore HTTP 200 payloads, never run redundant full collection scans.
          const isLocalStoreRankings = Boolean(rankingsRes?.localFallbackMode);
          const effectiveApiRankings = rankingsRes && !isLocalStoreRankings ? rankingsRes : null;
          const hasApiGlobalRank = Boolean(
            rankingsRes && Array.isArray(rankingsRes.globalLeaderboard) && !isLocalStoreRankings
          );
          const canRunClientRankFallback =
            shouldFetchRankings &&
            !rankingsServiceLimited &&
            !getCurrentFirestoreServiceStatus()?.isQuota &&
            isDeviceOnline();

          let safeChallenges: Challenge[] = challengesRef.current;
          if (shouldFetchChallenges) {
            const challengeMap = new Map<string, Challenge>();
            (chRes.challenges || []).forEach((c) => c?.id && challengeMap.set(c.id, c));
            (fsChallenges || []).forEach((c) => c?.id && challengeMap.set(c.id, c));
            safeChallenges = Array.from(challengeMap.values()).sort(
              (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
            );
          }

          let safePrizes: Prize[] = [];
          if (shouldFetchPrizes) {
            const prizeMap = new Map<string, Prize>();
            (przRes.prizes || []).forEach((p) => p?.id && prizeMap.set(p.id, p));
            (fsPrizes || []).forEach((p) => p?.id && prizeMap.set(p.id, p));
            safePrizes = Array.from(prizeMap.values()).sort(
              (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
            );
          }

          let safePosts: CommunityPost[] = [];
          if (shouldFetchPosts && fsPostsPage) {
            const fsPosts = fsPostsPage.posts || [];
            safePosts = mergeCommunityPostsPage(
              mergeCommunityPostsPage(postRes.posts || [], fsPosts),
              loadedExtraPostsRef.current
            );
            if (fsPostsOk && loadedExtraPostsRef.current.length === 0) {
              const resolvedHasMore = Boolean(fsPostsPage.hasMore);
              postsNextCursorRef.current =
                fsPostsPage.lastCursor ||
                (resolvedHasMore ? getConnectPaginationCursorFromPosts(safePosts) : null);
              setHasMorePosts(resolvedHasMore);
            }
          }

          const rankMap = new Map<string, LeaderboardEntry>();
          (effectiveApiRankings?.globalLeaderboard || []).forEach(
            (r) => r?.userId && rankMap.set(r.userId, r)
          );

          let resolvedChallengeRankings = effectiveApiRankings?.challengeLeaderboards || null;
          let resolvedMasterRankings = effectiveApiRankings?.masterChallengeLeaderboards || null;
          let resolvedMasterGroupScoreboards = effectiveApiRankings?.masterGroupScoreboards || {};
          let resolvedParticipantCounts = effectiveApiRankings?.participantCounts || null;

          if (
            shouldFetchRankings &&
            (!hasApiGlobalRank || !resolvedChallengeRankings || !resolvedMasterRankings) &&
            canRunClientRankFallback
          ) {
            // Prefer the single-doc materialized settings/rankingsSnapshot (1 Firestore read)
            // BEFORE any user collection or multi-collection fallback scans.
            const snapshotRankings = await fetchRankingsSnapshotFromFirestore().catch(() => null);
            const fallbackRankings =
              snapshotRankings ||
              (await computeRankingsFromFirestoreFallback(
                safeChallenges,
                isAdminRef.current,
                {
                  skipSnapshotDoc: true,
                  isTopAdmin: isTopAdminRef.current,
                  force: manualRankings,
                }
              ).catch(() => null));
            if (fallbackRankings) {
              if (!hasApiGlobalRank && fallbackRankings.globalLeaderboard?.length) {
                fallbackRankings.globalLeaderboard.forEach((r) => {
                  if (!r?.userId) return;
                  const prev = rankMap.get(r.userId);
                  if (!prev || (r.verifiedPoints || 0) >= (prev.verifiedPoints || 0)) {
                    rankMap.set(r.userId, { ...prev, ...r });
                  }
                });
                fsRankOk = true;
              }
              if (!resolvedChallengeRankings) {
                resolvedChallengeRankings = fallbackRankings.challengeLeaderboards;
              }
              if (!resolvedMasterRankings) {
                resolvedMasterRankings = fallbackRankings.masterChallengeLeaderboards;
              }
              if (
                !effectiveApiRankings ||
                Object.keys(resolvedMasterGroupScoreboards).length === 0
              ) {
                resolvedMasterGroupScoreboards = fallbackRankings.masterGroupScoreboards || {};
              }
              if (!resolvedParticipantCounts) {
                resolvedParticipantCounts = fallbackRankings.participantCounts;
              }
              if (snapshotRankings || fallbackRankings.globalLeaderboard?.length > 0) {
                void setCachedCategory('rankings', fallbackRankings).catch(() => {});
              }
            }
          }

          const safeRank = sortAndRankGlobalLeaderboard(Array.from(rankMap.values()));

          const normalizedBoards = normalizeRankingsBoardsPayload({
            ...(resolvedChallengeRankings ? { challengeLeaderboards: resolvedChallengeRankings } : {}),
            ...(resolvedMasterRankings ? { masterChallengeLeaderboards: resolvedMasterRankings } : {}),
            ...(resolvedMasterGroupScoreboards
              ? { masterGroupScoreboards: resolvedMasterGroupScoreboards }
              : {}),
          });
          if (normalizedBoards.challengeLeaderboards) {
            resolvedChallengeRankings = normalizedBoards.challengeLeaderboards;
          }
          if (normalizedBoards.masterChallengeLeaderboards) {
            resolvedMasterRankings = normalizedBoards.masterChallengeLeaderboards;
          }
          if (normalizedBoards.masterGroupScoreboards) {
            resolvedMasterGroupScoreboards = normalizedBoards.masterGroupScoreboards;
          }

          const safeOrgProfile = fsOrg || orgRes.profile || DEFAULT_ORGANIZATION_PROFILE;

          const liveFirestoreHealthy =
            isDeviceOnline() &&
            !isQuotaCircuitOpen() &&
            !getCurrentFirestoreServiceStatus()?.isQuota;

          if (shouldFetchChallenges) {
            setChallenges((prev) => {
              const canAcceptEmpty = fsChallengesOk && liveFirestoreHealthy && prev.length === 0;
              const next = safeChallenges.length > 0 || canAcceptEmpty ? safeChallenges : prev;
              setChallengesUnavailable(!fsChallengesOk && next.length === 0);
              return next;
            });
          }
          if (shouldFetchPrizes) {
            setPrizes((prev) => {
              const canAcceptEmpty = fsPrizesOk && liveFirestoreHealthy && prev.length === 0;
              const next = safePrizes.length > 0 || canAcceptEmpty ? safePrizes : prev;
              setPrizesUnavailable(!fsPrizesOk && next.length === 0);
              return next;
            });
          }
          if (shouldFetchRankings) {
            setLeaderboard((prev) => {
              const next =
                fsRankOk || effectiveApiRankings !== null || safeRank.length > 0 ? safeRank : prev;
              setRankingsUnavailable(
                effectiveApiRankings === null && !fsRankOk && next.length === 0
              );
              return next;
            });
          }
          if (effectiveApiRankings && !effectiveApiRankings.stale) {
            setRankingsStaleInfo({
              isStale: false,
              updatedAt: effectiveApiRankings.generatedAt || new Date().toISOString(),
            });
          } else if (effectiveApiRankings?.stale) {
            setRankingsStaleInfo((prev) => ({
              isStale: true,
              updatedAt:
                effectiveApiRankings.snapshotSavedAt ||
                effectiveApiRankings.generatedAt ||
                prev.updatedAt ||
                initialPublicSnapshot?.savedAt,
              reason: effectiveApiRankings.staleReason || 'QUOTA_EXCEEDED',
            }));
          } else if (fsRankOk) {
            setRankingsStaleInfo({
              isStale: false,
              updatedAt: new Date().toISOString(),
            });
          } else if (shouldFetchRankings) {
            setRankingsStaleInfo((prev) => ({
              isStale: true,
              updatedAt: prev.updatedAt || initialPublicSnapshot?.savedAt,
              reason: rankingsServiceLimited ? 'QUOTA_EXCEEDED' : 'UNAVAILABLE',
            }));
          }
          if (resolvedChallengeRankings) setChallengeLeaderboards(resolvedChallengeRankings);
          if (resolvedMasterRankings) setMasterChallengeLeaderboards(resolvedMasterRankings);
          if (resolvedMasterGroupScoreboards) setMasterGroupScoreboards(resolvedMasterGroupScoreboards);
          if (resolvedParticipantCounts) setParticipantCounts(resolvedParticipantCounts);
          if (shouldFetchPosts) {
            setCommunityPosts((prev) => {
              const next = fsPostsOk || safePosts.length > 0 ? safePosts : prev;
              setPostsUnavailable(!fsPostsOk && next.length === 0);
              return next;
            });
          }
          if (shouldFetchOrg && (fsOrgOk || orgRes.profile)) {
            setOrgProfile(safeOrgProfile);
          }
          if (shouldFetchAppearance && fsAppearanceOk && fsAppearance) {
            setPublishedAppearance(normalizeAppearanceConfig(fsAppearance));
          }

          // Persist fresh public snapshot slices for offline/quota resilience (never overwrite with empty catalogs)
          const snapshotUpdates: Parameters<typeof writePublicSnapshot>[0] = {};
          if (shouldFetchChallenges && safeChallenges.length > 0) {
            snapshotUpdates.challenges = safeChallenges;
          }
          if (shouldFetchPrizes && safePrizes.length > 0) {
            snapshotUpdates.prizes = safePrizes;
          }
          if (
            shouldFetchRankings &&
            (fsRankOk || effectiveApiRankings !== null || safeRank.length > 0)
          ) {
            snapshotUpdates.leaderboard = safeRank;
          }
          if (resolvedChallengeRankings) snapshotUpdates.challengeLeaderboards = resolvedChallengeRankings;
          if (resolvedMasterRankings) snapshotUpdates.masterChallengeLeaderboards = resolvedMasterRankings;
          if (resolvedMasterGroupScoreboards) {
            snapshotUpdates.masterGroupScoreboards = resolvedMasterGroupScoreboards;
          }
          if (resolvedParticipantCounts) snapshotUpdates.participantCounts = resolvedParticipantCounts;
          if (shouldFetchPosts && (fsPostsOk || safePosts.length > 0)) {
            snapshotUpdates.communityPosts = safePosts.slice(0, 40);
          }
          if (shouldFetchOrg && (fsOrgOk || orgRes.profile)) {
            snapshotUpdates.orgProfile = safeOrgProfile;
          }
          if (shouldFetchAppearance && fsAppearanceOk && fsAppearance) {
            snapshotUpdates.appearance = normalizeAppearanceConfig(fsAppearance);
          }
          if (Object.keys(snapshotUpdates).length > 0) {
            writePublicSnapshot(snapshotUpdates);
          }

          // Automatically clear banner error if core live reads succeeded cleanly
          if (fsChallengesOk && fsPrizesOk && fsPostsOk && !rankingsServiceLimited) {
            clearFirestoreServiceStatus();
          }

          if (fsChallengesOk || fsPrizesOk || fsPostsOk || fsOrgOk) {
            recordDiagnosticEvent({
              type: 'REMOTE_SYNC_COMPLETED',
              status: 'ok',
              origin: 'App.fetchPublicData',
              durationMs: Date.now() - remoteSyncStartedAt,
              details: {
                fsChallengesOk,
                fsPrizesOk,
                fsPostsOk,
                rankingsServiceLimited,
              },
            });
          } else {
            recordDiagnosticEvent({
              type: 'REMOTE_SYNC_FAILED',
              status: 'error',
              origin: 'App.fetchPublicData',
              durationMs: Date.now() - remoteSyncStartedAt,
              errorSummary: rankingsServiceLimited
                ? 'Database capacity temporarily limited during public sync.'
                : 'Remote public data queries returned unavailable.',
            });
          }

          lastPublicFetchAtRef.current = Date.now();
        } catch (err: any) {
          recordDiagnosticEvent({
            type: 'REMOTE_SYNC_FAILED',
            status: 'error',
            origin: 'App.fetchPublicData',
            durationMs: Date.now() - remoteSyncStartedAt,
            errorCode: err?.code ? String(err.code) : undefined,
            errorSummary: err?.message || 'Public remote sync failed.',
          });
          console.error('Failed to fetch public data:', err);
        } finally {
          publicFetchInFlightRef.current = null;
        }
      };

      const promise = run();
      publicFetchInFlightRef.current = promise;
      return promise;
    },
    []
  );

  // Fetch User-specific & Admin Data (Deduplicated & shares masterRegistrations across all tabs)
  const fetchUserData = useCallback(
    async (options: boolean | { force?: boolean; dirtyOnly?: boolean } = false) => {
      const force = typeof options === 'boolean' ? options : Boolean(options?.force);
      const dirtyOnly = typeof options === 'object' ? Boolean(options?.dirtyOnly) : false;
      const requestUid = user?.id || '';
      if (!isAuthenticated || !requestUid) {
        hydratedSnapshotUidRef.current = '';
        userFetchInFlightRef.current = null;
        setUserSubmissions([]);
        setMasterRegistrations([]);
        setPendingReviewsCount(0);
        setPeerQueueItems([]);
        lastUserFetchKeyRef.current = '';
        lastUserFetchAtRef.current = 0;
        return;
      }

      const userSnap = readUserSnapshot(requestUid);
      if (hydratedSnapshotUidRef.current !== requestUid) {
        const prevHydratedUid = hydratedSnapshotUidRef.current;
        hydratedSnapshotUidRef.current = requestUid;
        userFetchInFlightRef.current = null;
        lastUserFetchKeyRef.current = '';
        lastUserFetchAtRef.current = 0;
        if (prevHydratedUid && prevHydratedUid !== requestUid) {
          lastMemberListSyncUidRef.current = '';
          lastMemberListSyncAtRef.current = 0;
          setPendingReviewsCount(0);
        }
        setUserSubmissions(
          userSnap && Array.isArray(userSnap.userSubmissions) ? userSnap.userSubmissions : []
        );
        setMasterRegistrations(
          userSnap && Array.isArray(userSnap.masterRegistrations) ? userSnap.masterRegistrations : []
        );
        setPeerQueueItems(
          userSnap && Array.isArray(userSnap.peerQueueItems) ? userSnap.peerQueueItems : []
        );
      }

      const fetchKey = `${requestUid}|${isAdmin ? '1' : '0'}`;
      const now = Date.now();
      if (!force) {
        if (userFetchInFlightRef.current && lastUserFetchKeyRef.current === fetchKey) {
          if (!dirtyOnly) {
            return userFetchInFlightRef.current;
          }
          await userFetchInFlightRef.current.catch(() => {});
        }
        if (
          !dirtyOnly &&
          lastUserFetchKeyRef.current === fetchKey &&
          lastUserFetchAtRef.current > 0 &&
          Date.now() - lastUserFetchAtRef.current < 10_000
        ) {
          return;
        }
      }
      lastUserFetchKeyRef.current = fetchKey;

      const run = async () => {
        try {
          if (
            !userSnap?.userSubmissions?.length ||
            !userSnap?.masterRegistrations?.length ||
            !userSnap?.peerQueueItems?.length
          ) {
            const [idbSubs, idbMasterRegs, idbPeer] = await Promise.all([
              getCachedCategory<ProofSubmission[]>('userSubmissions', {
                uid: requestUid,
                allowExpired: true,
              }),
              getCachedCategory<MasterChallengeRegistration[]>('masterRegistrations', {
                uid: requestUid,
                allowExpired: true,
              }),
              getCachedCategory<PeerReviewQueueItem[]>('peerQueueItems', {
                uid: requestUid,
                allowExpired: true,
              }),
            ]);
            if (activeUserIdRef.current !== requestUid) return;
            if (idbSubs?.data?.length) {
              setUserSubmissions((prev) => (prev.length > 0 ? prev : idbSubs.data));
            }
            if (idbMasterRegs?.data?.length) {
              setMasterRegistrations((prev) => (prev.length > 0 ? prev : idbMasterRegs.data));
            }
            if (idbPeer?.data?.length) {
              setPeerQueueItems((prev) => (prev.length > 0 ? prev : idbPeer.data));
            }
          }

          if (!isDeviceOnline()) {
            return;
          }

          // During pre-auth optimistic display hydration, local caches render immediately;
          // wait until Firebase Auth / token resolves before running authenticated member queries.
          if (isOptimisticSessionRef.current) {
            return;
          }

          const memberListsSyncedRecently =
            !force &&
            !dirtyOnly &&
            lastMemberListSyncUidRef.current === requestUid &&
            lastMemberListSyncAtRef.current > 0 &&
            Date.now() - lastMemberListSyncAtRef.current < 60_000;

          if (!memberListsSyncedRecently) {
            const [shouldFetchSubs, shouldFetchMasterRegs, shouldFetchPeerQueue] = await Promise.all([
              shouldFetchCategory('userSubmissions', { uid: requestUid, force }),
              shouldFetchCategory('masterRegistrations', { uid: requestUid, force }),
              shouldFetchCategory('peerQueueItems', { uid: requestUid, force }),
            ]);

            let fsSubsOk = false;
            let fsMasterRegsOk = false;
            let fsPeerOk = false;

            const [subRes, fsSubs, apiMasterRegs, fsMasterRegs, apiPeer, fsPeer] = await Promise.all([
              shouldFetchSubs ? api.getMySubmissions().catch(() => null) : Promise.resolve(null),
              shouldFetchSubs
                ? fetchUserSubmissionsFromFirestore(requestUid, true, force)
                    .then((res) => {
                      fsSubsOk = true;
                      return res;
                    })
                    .catch(() => [] as ProofSubmission[])
                : Promise.resolve(null),
              shouldFetchMasterRegs
                ? api.getMyMasterChallengeRegistrations().catch(() => null)
                : Promise.resolve(null),
              shouldFetchMasterRegs
                ? fetchMyMasterChallengeRegistrationsFromFirestore(requestUid, force)
                    .then((res) => {
                      fsMasterRegsOk = true;
                      return res;
                    })
                    .catch(() => [] as MasterChallengeRegistration[])
                : Promise.resolve(null),
              shouldFetchPeerQueue ? api.getPeerReviewQueue().catch(() => null) : Promise.resolve(null),
              shouldFetchPeerQueue
                ? fetchPeerReviewQueueFromFirestore(
                    requestUid,
                    undefined,
                    userEmailRef.current,
                    challengesRef.current,
                    force
                  )
                    .then((res) => {
                      fsPeerOk = !res?.degraded;
                      return res;
                    })
                    .catch(() => null)
                : Promise.resolve(null),
            ]);

            if (activeUserIdRef.current !== requestUid) {
              return;
            }

            const userSnapUpdates: Parameters<typeof writeUserSnapshot>[1] = {};

            if (shouldFetchSubs) {
              const subMap = new Map<string, ProofSubmission>();
              (subRes?.submissions || []).forEach((s) => s?.id && subMap.set(s.id, s));
              (fsSubs || []).forEach((s) => s?.id && subMap.set(s.id, s));
              const subs = Array.from(subMap.values()).sort(
                (a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime()
              );
              setUserSubmissions((prev) => (fsSubsOk || subs.length > 0 ? subs : prev));
              if (fsSubsOk || subs.length > 0) userSnapUpdates.userSubmissions = subs;
            }

            if (shouldFetchMasterRegs) {
              const masterMap = new Map<string, MasterChallengeRegistration>();
              (apiMasterRegs?.registrations || []).forEach(
                (r) => r?.challengeId && masterMap.set(r.challengeId, r)
              );
              (fsMasterRegs || []).forEach((r) => r?.challengeId && masterMap.set(r.challengeId, r));
              const nextMasterRegs = Array.from(masterMap.values());
              setMasterRegistrations((prev) =>
                fsMasterRegsOk || apiMasterRegs !== null || nextMasterRegs.length > 0
                  ? nextMasterRegs
                  : prev
              );
              if (fsMasterRegsOk || apiMasterRegs !== null || nextMasterRegs.length > 0) {
                userSnapUpdates.masterRegistrations = nextMasterRegs;
              }
            }

            if (shouldFetchPeerQueue) {
              const peerMap = new Map<string, PeerReviewQueueItem>();
              apiPeer?.assignments?.forEach((a) => {
                if (a?.submission?.id) peerMap.set(a.submission.id, a);
              });
              fsPeer?.assignments?.forEach((a) => {
                if (a?.submission?.id) peerMap.set(a.submission.id, a);
              });
              const nextPeerItems = Array.from(peerMap.values());
              setPeerQueueItems((prev) =>
                fsPeerOk || apiPeer !== null || nextPeerItems.length > 0 ? nextPeerItems : prev
              );
              if (fsPeerOk || apiPeer !== null || nextPeerItems.length > 0) {
                userSnapUpdates.peerQueueItems = nextPeerItems;
              }
            }

            if (Object.keys(userSnapUpdates).length > 0) {
              writeUserSnapshot(requestUid, userSnapUpdates);
            }

            lastMemberListSyncUidRef.current = requestUid;
            lastMemberListSyncAtRef.current = Date.now();
          }

          if (isAdmin) {
            const shouldFetchAdminPending = await shouldFetchCategory('adminSubmissions', {
              uid: requestUid,
              force,
            });
            if (shouldFetchAdminPending) {
              let fsPendingOk = false;
              const [apiAdminRes, fsPendingSubs] = await Promise.all([
                api.getAdminSubmissions('PENDING').catch(() => ({ submissions: [] })),
                fetchAdminSubmissionsFromFirestore('PENDING', true)
                  .then((res) => {
                    fsPendingOk = true;
                    return res;
                  })
                  .catch(() => [] as ProofSubmission[]),
              ]);
              if (activeUserIdRef.current !== requestUid) {
                return;
              }
              const pendingMap = new Map<string, ProofSubmission>();
              (apiAdminRes.submissions || []).forEach((s) => s?.id && pendingMap.set(s.id, s));
              (fsPendingSubs || []).forEach((s) => s?.id && pendingMap.set(s.id, s));
              setPendingReviewsCount((prev) => (fsPendingOk || pendingMap.size > 0 ? pendingMap.size : prev));
            }
          } else {
            setPendingReviewsCount(0);
          }

          lastUserFetchAtRef.current = Date.now();
        } catch (err) {
          console.error('Failed to fetch user submissions:', err);
        } finally {
          userFetchInFlightRef.current = null;
        }
      };

      const promise = run();
      userFetchInFlightRef.current = promise;
      return promise;
    },
    [isAuthenticated, isAdmin, user?.id]
  );

  useEffect(() => {
    void ensureEducationCatalogCached();

    // Hydrate IndexedDB public cache slices on startup when localStorage snapshot had gaps
    void (async () => {
      const [cachedCh, cachedPrz, cachedRank, cachedPosts, cachedOrg, cachedApp] = await Promise.all([
        getCachedCategory<Challenge[]>('challenges', { allowExpired: true }),
        getCachedCategory<Prize[]>('prizes', { allowExpired: true }),
        getCachedCategory<RankingsResponse>('rankings', { allowExpired: true }),
        getCachedCategory<{ posts: CommunityPost[]; hasMore?: boolean }>('connectPostsPage1', {
          allowExpired: true,
        }),
        getCachedCategory<OrganizationProfile>('orgProfile', { allowExpired: true }),
        getCachedCategory<AppearanceConfig>('appearance', { allowExpired: true }),
      ]);
      if (cachedCh?.data?.length) {
        setChallenges((prev) => (prev.length > 0 ? prev : cachedCh.data));
      }
      if (cachedPrz?.data?.length) {
        setPrizes((prev) => (prev.length > 0 ? prev : cachedPrz.data));
      }
      if (cachedRank?.data) {
        const normalizedCachedRank = normalizeRankingsBoardsPayload(cachedRank.data);
        setLeaderboard((prev) =>
          prev.length > 0 ? prev : normalizedCachedRank.globalLeaderboard || []
        );
        setChallengeLeaderboards((prev) =>
          Object.keys(prev).length > 0 ? prev : normalizedCachedRank.challengeLeaderboards || {}
        );
        setMasterChallengeLeaderboards((prev) =>
          Object.keys(prev).length > 0
            ? prev
            : normalizedCachedRank.masterChallengeLeaderboards || {}
        );
        setMasterGroupScoreboards((prev) =>
          Object.keys(prev).length > 0 ? prev : normalizedCachedRank.masterGroupScoreboards || {}
        );
        setParticipantCounts((prev) =>
          Object.keys(prev).length > 0 ? prev : normalizedCachedRank.participantCounts || {}
        );
      }
      if (cachedPosts?.data?.posts?.length) {
        setCommunityPosts((prev) => (prev.length > 0 ? prev : cachedPosts.data.posts));
        if (loadedExtraPostsRef.current.length === 0) {
          const cachedHasMore = Boolean(cachedPosts.data.hasMore);
          if (cachedHasMore) setHasMorePosts(true);
          if (!postsNextCursorRef.current && cachedHasMore) {
            postsNextCursorRef.current = getConnectPaginationCursorFromPosts(cachedPosts.data.posts);
          }
        }
      }
      if (cachedOrg?.data) {
        setOrgProfile((prev) =>
          prev === DEFAULT_ORGANIZATION_PROFILE ? cachedOrg.data : prev
        );
      }
      if (cachedApp?.data) {
        setPublishedAppearance(normalizeAppearanceConfig(cachedApp.data));
      }
    })();

    fetchPublicData();

    const unsubSync = subscribeSyncStatus((snap) => {
      setSyncOnline(snap.isOnline);
    });
    const unsubStartup = subscribeStartupStatus(setStartupStatus);
    const startupSafetyTimer = setTimeout(() => {
      setSplashTimedOut(true);
      markStartupReady({ isOfflineOrLimited: !isDeviceOnline() });
    }, 2500);

    // Deep-link via URL ?tab= query parameter (e.g., opened from a push notification)
    if (typeof window !== 'undefined') {
      const urlTab = new URLSearchParams(window.location.search).get('tab');
      if (urlTab) {
        setCurrentTab(normalizeTab(urlTab));
      }
    }

    // Listen to Service Worker notification click messages
    const handleSwMessage = (event: MessageEvent) => {
      const targetTab = event.data?.linkTab || event.data?.tab;
      if (event.data?.type === 'NOTIFICATION_NAVIGATE' && targetTab) {
        setCurrentTab(normalizeTab(targetTab));
      }
    };
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }

    return () => {
      clearTimeout(startupSafetyTimer);
      unsubSync();
      unsubStartup();
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
    };
  }, [fetchPublicData]);

  // Targeted incremental Connect feed sync (never touches other collections or triggers full reloads)
  const syncConnectFeed = useCallback(
    async (options?: { bypassCache?: boolean; markStaleFirst?: boolean }) => {
      if (connectSyncInFlightRef.current && !options?.bypassCache && !options?.markStaleFirst) {
        return connectSyncInFlightRef.current;
      }
      const run = async () => {
        if (!isDeviceOnline()) {
          const cachedPosts = await getCachedCategory<{ posts: CommunityPost[]; hasMore?: boolean }>(
            'connectPostsPage1',
            { allowExpired: true }
          );
          if (cachedPosts?.data?.posts?.length) {
            const mergedOffline = mergeCommunityPostsPage(
              cachedPosts.data.posts,
              loadedExtraPostsRef.current
            );
            setCommunityPosts(mergedOffline);
            if (loadedExtraPostsRef.current.length === 0) {
              const offlineHasMore = Boolean(cachedPosts.data.hasMore);
              setHasMorePosts(offlineHasMore);
              postsNextCursorRef.current = offlineHasMore
                ? getConnectPaginationCursorFromPosts(mergedOffline)
                : null;
            }
          }
          return;
        }

        if (options?.markStaleFirst) {
          await markCategoryStale('connectPostsPage1').catch(() => {});
        }

        try {
          const pageRes = await fetchCommunityPostsPageFromFirestore({
            pageSize: CONNECT_FEED_PAGE_SIZE,
            bypassCache: Boolean(options?.bypassCache),
            checkForUpdates: true,
            throwOnError: true,
          });
          const nextPosts = mergeCommunityPostsPage(
            pageRes.posts || [],
            loadedExtraPostsRef.current
          );
          if (nextPosts.length > 0) {
            setCommunityPosts(nextPosts);
            setPostsUnavailable(false);
            writePublicSnapshot({ communityPosts: nextPosts.slice(0, 40) });
          } else {
            setCommunityPosts((prev) => {
              setPostsUnavailable(prev.length === 0 && !pageRes.posts);
              return prev;
            });
          }
          if (loadedExtraPostsRef.current.length === 0) {
            const nextHasMore = Boolean(pageRes.hasMore);
            setHasMorePosts(nextHasMore);
            postsNextCursorRef.current =
              pageRes.lastCursor ||
              (nextHasMore ? getConnectPaginationCursorFromPosts(nextPosts) : null);
          }
        } catch (err) {
          if (isTransientOrQuotaFirestoreError(err)) {
            reportFirestoreError(err, 'syncConnectFeed');
          }
        }
      };

      const promise = run().finally(() => {
        if (connectSyncInFlightRef.current === promise) {
          connectSyncInFlightRef.current = null;
        }
      });
      connectSyncInFlightRef.current = promise;
      return promise;
    },
    []
  );

  // Sync Connect incrementally on tab activation, WebView/app resume, and network reconnection
  useEffect(() => {
    const unsubReconnect = registerReconnectHandler(() => {
      void markCategoryStale('connectPostsPage1').then(() => {
        if (currentTabRef.current === 'connect') {
          void syncConnectFeed();
        }
      });
    });
    return () => {
      unsubReconnect();
    };
  }, [syncConnectFeed]);

  useEffect(() => {
    if (currentTab !== 'connect') return;
    void syncConnectFeed();

    const handleConnectResume = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      const nowMs = Date.now();
      if (nowMs - lastConnectResumeAtRef.current < 3000) {
        return;
      }
      lastConnectResumeAtRef.current = nowMs;
      if (currentTabRef.current === 'connect') {
        void syncConnectFeed();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleConnectResume);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pageshow', handleConnectResume);
      window.addEventListener('focus', handleConnectResume);
    }

    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleConnectResume);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('pageshow', handleConnectResume);
        window.removeEventListener('focus', handleConnectResume);
      }
    };
  }, [currentTab, syncConnectFeed]);

  // Auto-flush locally queued actions once device is online and session is confirmed
  useEffect(() => {
    const canFlushSession =
      !authLoading &&
      !isOptimisticSession &&
      isAuthenticated &&
      Boolean(user?.id) &&
      syncOnline &&
      (Boolean(auth?.currentUser) || Boolean(getStoredToken()));
    if (!canFlushSession || !user?.id) return;

    let cancelled = false;
    void flushPendingActions(user.id).then(async (completed) => {
      if (!cancelled && completed > 0) {
        await Promise.all([
          markCategoryStale('userSubmissions', { uid: user.id }),
          markCategoryStale('connectPostsPage1'),
          markCategoryStale('userProfile', { uid: user.id }),
        ]);
        fetchUserData({ dirtyOnly: true });
        fetchPublicData({ dirtyOnly: true });
        refreshUser(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    authLoading,
    isOptimisticSession,
    isAuthenticated,
    user?.id,
    syncOnline,
    fetchUserData,
    fetchPublicData,
    refreshUser,
  ]);

  useEffect(() => {
    fetchUserData();
    let unsubPush: (() => void) | null = null;
    if (!isOptimisticSession && isAuthenticated && user?.id) {
      unsubPush = subscribeForegroundPushMessages((payload) => {
        const now = Date.now();
        if (now - lastPushSyncAtRef.current < 15_000) {
          return;
        }
        lastPushSyncAtRef.current = now;
        const uid = user.id;
        const tab = payload?.linkTab;
        const staleTasks: Array<Promise<void>> = [
          markCategoryStale('notifications', { uid }),
          markCategoryStale('userSubmissions', { uid }),
          markCategoryStale('userProfile', { uid }),
        ];
        if (tab === 'challenges' || tab === 'challenge') {
          staleTasks.push(markCategoryStale('challenges'));
          staleTasks.push(markCategoryStale('peerQueueItems', { uid }));
        } else if (tab === 'connect') {
          staleTasks.push(markCategoryStale('connectPostsPage1'));
        } else if (tab === 'rank') {
          staleTasks.push(markCategoryStale('rankings'));
        }
        invalidateFirestoreCache('userDoc_' + uid);
        void Promise.all(staleTasks).then(() => {
          fetchPublicData({ dirtyOnly: true, freshRankings: tab === 'rank' });
          fetchUserData({ dirtyOnly: true });
          refreshUser(true);
        });
      });
    }
    return () => {
      if (unsubPush) unsubPush();
    };
  }, [isAuthenticated, isAdmin, isOptimisticSession, user?.id, fetchUserData, fetchPublicData, refreshUser]);

  // Immediately redirect if administrative access is revoked or deactivated
  useEffect(() => {
    if (currentTab === 'admin-reviews' && !isAdmin) {
      setCurrentTab('home');
    }
    if (currentTab === 'top-admin' && !isTopAdmin) {
      setCurrentTab('home');
    }
  }, [currentTab, isAdmin, isTopAdmin]);

  const handleOpenAuth = (mode: 'login' | 'signup') => {
    setAuthMode(mode);
    setAuthModalOpen(true);
  };

  const handleAuthSuccess = () => {
    setAuthModalOpen(false);
    fetchUserData(true);
  };

  const handleProofSubmitted = () => {
    const uid = user?.id;
    const staleOps: Array<Promise<void>> = [];
    if (uid) {
      invalidateFirestoreCache('userDoc_' + uid);
      staleOps.push(markCategoryStale('userSubmissions', { uid }));
      staleOps.push(markCategoryStale('peerQueueItems', { uid }));
      staleOps.push(markCategoryStale('userProfile', { uid }));
    }
    void Promise.all(staleOps).then(() => {
      fetchUserData({ dirtyOnly: true });
      refreshUser(true);
    });
  };

  // Refresh rankings cleanly when switching to Rank tab if marked stale
  useEffect(() => {
    if (currentTab !== 'rank') return;
    void shouldFetchCategory('rankings').then((dirty) => {
      if (dirty) {
        void fetchPublicData({ dirtyOnly: true });
      }
    });
  }, [currentTab, fetchPublicData]);

  const handleAdminReviewDone = () => {
    const uid = user?.id;
    const staleOps: Array<Promise<void>> = [
      markCategoryStale('adminSubmissions'),
      markCategoryStale('rankings'),
      markCategoryStale('systemStats'),
    ];
    if (uid) {
      staleOps.push(markCategoryStale('userSubmissions', { uid }));
      staleOps.push(markCategoryStale('peerQueueItems', { uid }));
    }
    void Promise.all(staleOps).then(() => {
      if (currentTabRef.current === 'rank') {
        fetchPublicData({ dirtyOnly: true, freshRankings: true });
      }
    });
  };

  const handleChallengeDataUpdated = useCallback(() => {
    const uid = activeUserIdRef.current;
    void Promise.all([
      markCategoryStale('userSubmissions', uid ? { uid } : undefined),
      markCategoryStale('peerQueueItems', uid ? { uid } : undefined),
      markCategoryStale('rankings'),
    ]).then(() => {
      fetchUserData({ dirtyOnly: true });
      if (currentTabRef.current === 'rank') {
        fetchPublicData({ dirtyOnly: true });
      }
    });
  }, [fetchUserData, fetchPublicData]);

  const handleRankingsRestored = useCallback((restored: RankingsResponse) => {
    const normalized = normalizeRankingsBoardsPayload(restored);
    setLeaderboard(normalized.globalLeaderboard || []);
    setChallengeLeaderboards(normalized.challengeLeaderboards || {});
    setMasterChallengeLeaderboards(normalized.masterChallengeLeaderboards || {});
    setMasterGroupScoreboards(normalized.masterGroupScoreboards || {});
    setParticipantCounts(normalized.participantCounts || {});
    setRankingsUnavailable(false);
    setRankingsStaleInfo({
      isStale: false,
      updatedAt: normalized.generatedAt || new Date().toISOString(),
    });
    writePublicSnapshot({
      leaderboard: normalized.globalLeaderboard || [],
      challengeLeaderboards: normalized.challengeLeaderboards || {},
      masterChallengeLeaderboards: normalized.masterChallengeLeaderboards || {},
      masterGroupScoreboards: normalized.masterGroupScoreboards || {},
      participantCounts: normalized.participantCounts || {},
    });
    void setCachedCategory('rankings', normalized).catch(() => {});
  }, []);

  const handleTopAdminRestoreRankingsFromRankPage = useCallback(async () => {
    if (!isTopAdminRef.current) return;
    try {
      const apiRes = await api.restoreRankingData().catch(() => null);
      if (apiRes?.success && apiRes?.rankings) {
        handleRankingsRestored(apiRes.rankings);
        return;
      }
    } catch {
      // Fallback to direct Top Admin Firestore SDK restoration
    }
    const fsRes = await restoreRankingsDataInFirestore({ isTopAdmin: true });
    handleRankingsRestored(fsRes.rankings);
  }, [handleRankingsRestored]);

  const handleMasterRegistrationAdded = useCallback(
    (reg: MasterChallengeRegistration) => {
      setMasterRegistrations((prev) => {
        const next = [...prev.filter((r) => r.challengeId !== reg.challengeId), reg];
        if (user?.id) {
          void setCachedCategory('masterRegistrations', next, { uid: user.id }).catch(() => {});
          writeUserSnapshot(user.id, { masterRegistrations: next });
        }
        return next;
      });
    },
    [user?.id]
  );

  const handleLoadMorePosts = useCallback(async () => {
    const cursor =
      postsNextCursorRef.current || getConnectPaginationCursorFromPosts(communityPostsRef.current);
    if (isLoadingMorePosts || !hasMorePosts || !cursor) return;
    setIsLoadingMorePosts(true);
    try {
      const pageRes = await fetchCommunityPostsPageFromFirestore({
        pageSize: CONNECT_FEED_PAGE_SIZE,
        cursor,
        throwOnError: true,
      });
      if (pageRes.posts.length > 0) {
        loadedExtraPostsRef.current = mergeCommunityPostsPage(
          loadedExtraPostsRef.current,
          pageRes.posts
        );
        const mergedAll = mergeCommunityPostsPage(communityPostsRef.current, pageRes.posts);
        setCommunityPosts(mergedAll);
        postsNextCursorRef.current =
          pageRes.lastCursor ||
          (pageRes.hasMore ? getConnectPaginationCursorFromPosts(mergedAll) : null);
      } else {
        postsNextCursorRef.current = pageRes.lastCursor;
      }
      setHasMorePosts(Boolean(pageRes.hasMore));
    } catch (err) {
      if (isTransientOrQuotaFirestoreError(err)) {
        reportFirestoreError(err, 'handleLoadMorePosts');
      }
      console.warn('[App] Load more Connect posts note:', err);
    } finally {
      setIsLoadingMorePosts(false);
    }
  }, [isLoadingMorePosts, hasMorePosts]);

  // Existing members missing membership classification or updated Community Rules / Terms acceptance
  // Never show onboarding prompt while auth is loading, when a Firestore read error prevented loading the profile, or user deferred
  const needsClassificationOrTermsPrompt = Boolean(
    !authLoading &&
      !isOptimisticSession &&
      !serviceError &&
      !profileReadDegraded &&
      !agreementSkipped &&
      isAuthenticated &&
      user &&
      (!user.membershipCategory ||
        !user.termsAccepted ||
        user.termsVersion !== CURRENT_TERMS_VERSION)
  );

  const hasActivePeerReviewChallenge = useMemo(
    () => challenges.some((c) => isChallengeActive(c) && c.peerReviewEnabled === true),
    [challenges]
  );

  const { pendingPeerReviewsCount, pendingPeerChallengeReviewsCount } = useMemo(() => {
    const challengeById = new Map<string, Challenge>();
    challenges.forEach((c) => c?.id && challengeById.set(c.id, c));

    let totalEligible = 0;
    let challengePeerOnly = 0;

    for (const item of peerQueueItems) {
      const sub = item?.submission;
      if (!sub?.id) continue;
      const isPersonal =
        sub.submissionCategory === 'PERSONAL' ||
        (!sub.challengeId && sub.submissionCategory !== 'CHALLENGE');
      if (isPersonal) {
        if (sub.status === 'PENDING') {
          totalEligible += 1;
        }
        continue;
      }
      const ch = sub.challengeId ? challengeById.get(sub.challengeId) : undefined;
      const isPeerChallenge = ch ? ch.peerReviewEnabled === true : sub.peerReviewEnabled === true;
      if (isPeerChallenge) {
        totalEligible += 1;
        challengePeerOnly += 1;
      }
    }

    return {
      pendingPeerReviewsCount: totalEligible,
      pendingPeerChallengeReviewsCount: challengePeerOnly,
    };
  }, [peerQueueItems, challenges]);

  const hasUsableLocalData = Boolean(
    initialPublicSnapshot?.challenges?.length ||
      initialPublicSnapshot?.leaderboard?.length ||
      initialPublicSnapshot?.communityPosts?.length ||
      challenges.length ||
      communityPosts.length ||
      readActiveDisplayProfileHint() ||
      user
  );
  const showColdStartupSplash =
    startupStatus.phase !== 'ready' && !hasUsableLocalData && !splashTimedOut;

  // Automatically clear any Top Admin preview state on logout or role switch
  useEffect(() => {
    if (!isTopAdmin && previewAppearance) {
      setPreviewAppearance(null);
    }
  }, [isTopAdmin, previewAppearance]);

  const effectiveAppearance =
    isTopAdmin && previewAppearance ? previewAppearance : publishedAppearance;
  const hasActiveFestiveCards =
    isAppearanceEffectivelyActive(effectiveAppearance) &&
    effectiveAppearance.decorations.cardFestiveBorders;

  const handlePublishAppearance = useCallback(async (config: AppearanceConfig) => {
    const saved = await saveAppearanceToFirestore(config);
    setPublishedAppearance(saved);
    setPreviewAppearance(null);
    setPreviewAppearanceError(null);
    writePublicSnapshot({ appearance: saved });
  }, []);

  return (
    <div
      className={`min-h-screen flex flex-col bg-[#fbf7ed] text-[#40281d] selection:bg-[#e2a72e]/30 selection:text-[#40281d] w-full max-w-full overflow-x-hidden relative ${
        hasActiveFestiveCards ? 'areuse-festive-cards' : ''
      }`}
    >
      <AppearanceBackdrop config={effectiveAppearance} />
      <AppearanceCornerLayer config={effectiveAppearance} />
      <AppearanceSnowfall config={effectiveAppearance} />
      {showColdStartupSplash && <StartupSplash status={startupStatus} />}
      {/* Top Navigation */}
      <Navbar
        currentTab={currentTab}
        onSelectTab={handleNavigateTab}
        onOpenOwnerSetup={() => setOwnerSetupModalOpen(true)}
        onOpenAuthModal={handleOpenAuth}
        onOpenNotifications={() => setNotificationsModalOpen(true)}
        onNavigateToPeerReview={handleNavigateToPeerReview}
        unreadNotificationsCount={unreadNotificationsCount}
        pendingReviewsCount={isAdmin ? pendingReviewsCount : pendingPeerReviewsCount}
        pendingPeerReviewsCount={pendingPeerReviewsCount}
        orgProfile={orgProfile}
      />

      <AppearanceBanner
        config={effectiveAppearance}
        onNavigateTab={handleNavigateTab}
      />

      {/* Main View Router - Mobile First App Container */}
      <main
        className={`relative z-10 flex-1 w-full mx-auto px-3 sm:px-6 py-4 sm:py-8 pb-24 lg:pb-12 ${
          currentTab === 'top-admin' || currentTab === 'admin-reviews'
            ? 'max-w-5xl'
            : 'max-w-2xl'
        }`}
      >
        {serviceError && (
          <ServiceUnavailableBanner
            errorState={serviceError}
            onRetry={async () => {
              const probe = await verifyFirestoreConnection();
              if (!probe.ok) {
                return false;
              }
              clearServiceError();
              invalidateFirestoreCache();
              if (profileReadDegraded || !user) {
                await refreshUser(true);
              }
              await Promise.all([
                fetchPublicData({ force: true, freshRankings: true, manualRankings: true }),
                fetchUserData(true),
              ]);
              return true;
            }}
          />
        )}
        <div className={currentTab === 'home' ? 'block' : 'hidden'}>
          <HomeDashboard
            challenges={challenges}
            userSubmissions={userSubmissions}
            participantCounts={participantCounts}
            masterRegistrations={masterRegistrations}
            isChallengesUnavailable={challengesUnavailable}
            onNavigate={handleNavigateTab}
            onViewChallengeDetails={handleViewChallengeDetails}
            onSelectChallengeForProof={handleSelectChallengeForProof}
            onNavigateToPeerReview={handleNavigateToPeerReview}
            pendingSubmissionsCount={pendingPeerChallengeReviewsCount}
            hasActivePeerReviewChallenge={hasActivePeerReviewChallenge}
          />
        </div>

        <div className={currentTab === 'challenge' ? 'block' : 'hidden'}>
          <ChallengePage
            challenges={challenges}
            userSubmissions={userSubmissions}
            masterRegistrations={masterRegistrations}
            masterGroupScoreboards={masterGroupScoreboards}
            isDataUnavailable={challengesUnavailable}
            isActive={currentTab === 'challenge'}
            focusedChallengeId={focusedChallengeId}
            onClearFocusedChallenge={() => setFocusedChallengeId(null)}
            onNavigateToProof={() => setCurrentTab('proof')}
            onSelectChallengeForProof={handleSelectChallengeForProof}
            onNavigateToTopAdmin={isTopAdmin ? () => setCurrentTab('top-admin') : undefined}
            focusPeerReview={focusPeerReview}
            onClearFocusPeerReview={() => setFocusPeerReview(false)}
            onChallengeDataUpdated={handleChallengeDataUpdated}
            onMasterRegistrationAdded={handleMasterRegistrationAdded}
          />
        </div>

        <div className={currentTab === 'proof' ? 'block' : 'hidden'}>
          <ProofPage
            isActive={currentTab === 'proof'}
            userSubmissions={userSubmissions}
            challenges={challenges}
            masterRegistrations={masterRegistrations}
            isChallengesUnavailable={challengesUnavailable}
            preselectedChallengeId={preselectedChallengeId}
            onClearPreselectedChallenge={() => setPreselectedChallengeId(null)}
            onSubmissionSuccess={handleProofSubmitted}
            onMasterRegistrationAdded={handleMasterRegistrationAdded}
            onNavigateToAuth={() => handleOpenAuth('login')}
          />
        </div>

        <div className={currentTab === 'win' ? 'block' : 'hidden'}>
          <WinPage
            prizes={prizes}
            isDataUnavailable={prizesUnavailable}
            onNavigateToProof={() => setCurrentTab('proof')}
            onNavigateToTopAdmin={isTopAdmin ? () => setCurrentTab('top-admin') : undefined}
          />
        </div>

        <div className={currentTab === 'rank' ? 'block' : 'hidden'}>
          <RankPage
            leaderboard={leaderboard}
            challenges={challenges}
            challengeLeaderboards={challengeLeaderboards}
            masterChallengeLeaderboards={masterChallengeLeaderboards}
            masterGroupScoreboards={masterGroupScoreboards}
            isDataUnavailable={rankingsUnavailable || challengesUnavailable}
            isRankingsStale={rankingsStaleInfo.isStale}
            rankingsUpdatedAt={rankingsStaleInfo.updatedAt}
            onNavigateToProof={() => setCurrentTab('proof')}
            onRestoreRankings={isTopAdmin ? handleTopAdminRestoreRankingsFromRankPage : undefined}
          />
        </div>

        <div className={currentTab === 'connect' ? 'block' : 'hidden'}>
          <ConnectPage
            isActive={currentTab === 'connect'}
            posts={communityPosts}
            isDataUnavailable={postsUnavailable}
            hasMorePosts={hasMorePosts}
            isLoadingMorePosts={isLoadingMorePosts}
            onLoadMorePosts={handleLoadMorePosts}
            onPostCreated={() => {
              void syncConnectFeed({ markStaleFirst: true });
            }}
            onNavigateToAuth={() => handleOpenAuth('login')}
          />
        </div>

        <div className={currentTab === 'profile' ? 'block' : 'hidden'}>
          <ProfilePage
            isActive={currentTab === 'profile'}
            onNavigateToProof={() => setCurrentTab('proof')}
            onNavigateToTopAdmin={isTopAdmin ? () => setCurrentTab('top-admin') : undefined}
            onNavigateToAuth={() => handleOpenAuth('login')}
            onProfileUpdated={() => {
              const uid = user?.id;
              if (uid) invalidateFirestoreCache('userDoc_' + uid);
              void Promise.all([
                ...(uid ? [markCategoryStale('userProfile', { uid })] : []),
                ...(uid ? [markCategoryStale('publicUserProfiles', { subKey: uid })] : []),
                markCategoryStale('registeredUsers'),
                markCategoryStale('rankings'),
              ]).then(() => {
                if (currentTabRef.current === 'rank') {
                  fetchPublicData({ dirtyOnly: true });
                }
              });
            }}
          />
        </div>

        {isAdmin && (
          <div className={currentTab === 'admin-reviews' ? 'block' : 'hidden'}>
            <AdminReviewPage
              isActive={currentTab === 'admin-reviews'}
              challenges={challenges}
              pendingPeerReviewsCount={pendingPeerChallengeReviewsCount}
              onNavigateToPeerReview={handleNavigateToPeerReview}
              onReviewCompleted={handleAdminReviewDone}
              onChallengesUpdated={() => {
                void markCategoryStale('challenges').then(() => {
                  fetchPublicData({ dirtyOnly: true });
                });
              }}
            />
          </div>
        )}

        {isTopAdmin && (
          <div className={currentTab === 'top-admin' ? 'block' : 'hidden'}>
            <TopAdminPanel
              isActive={currentTab === 'top-admin'}
              challenges={challenges}
              prizes={prizes}
              pendingPeerReviewsCount={pendingPeerChallengeReviewsCount}
              onNavigateToPeerReview={handleNavigateToPeerReview}
              onRankingsRestored={handleRankingsRestored}
              publishedAppearance={publishedAppearance}
              previewAppearance={previewAppearance}
              onStartAppearancePreview={(config) => {
                setPreviewAppearanceError(null);
                setPreviewAppearance(config);
              }}
              onCancelAppearancePreview={() => {
                setPreviewAppearanceError(null);
                setPreviewAppearance(null);
              }}
              onPublishAppearance={handlePublishAppearance}
              onRefreshData={(categories) => {
                if (Array.isArray(categories) && categories.length > 0) {
                  void Promise.all(categories.map((cat) => markCategoryStale(cat))).then(() => {
                    const needsPublic = categories.some((c) =>
                      ['challenges', 'prizes', 'rankings', 'appearance', 'orgProfile'].includes(c)
                    );
                    if (needsPublic) {
                      fetchPublicData({
                        dirtyOnly: true,
                        freshRankings: categories.includes('rankings'),
                      });
                    }
                  });
                  return;
                }
                void Promise.all([
                  markCategoryStale('rankings'),
                  markCategoryStale('registeredUsers'),
                  markCategoryStale('adminSubmissions'),
                  markCategoryStale('systemStats'),
                  markCategoryStale('appearance'),
                ]).then(() => {
                  fetchPublicData({ dirtyOnly: true, freshRankings: true, manualRankings: true });
                  fetchUserData({ dirtyOnly: true });
                });
              }}
            />
          </div>
        )}
      </main>

      {isTopAdmin && previewAppearance && (
        <AppearancePreviewBar
          previewConfig={previewAppearance}
          isSaving={isSavingPreviewAppearance}
          errorMessage={previewAppearanceError}
          onCancelPreview={() => {
            setPreviewAppearanceError(null);
            setPreviewAppearance(null);
          }}
          onPublishPreview={async () => {
            setIsSavingPreviewAppearance(true);
            setPreviewAppearanceError(null);
            try {
              await handlePublishAppearance(previewAppearance);
            } catch (err: any) {
              setPreviewAppearanceError(
                err?.message || 'Unable to activate appearance right now. Please try again.'
              );
            } finally {
              setIsSavingPreviewAppearance(false);
            }
          }}
        />
      )}

      {/* Global Background Upload & Publish Progress Indicator */}
      <BackgroundTaskToaster onNavigateTab={handleNavigateTab} />

      {/* Footer */}
      <Footer orgProfile={orgProfile} />

      {/* Notification Center Drawer */}
      <NotificationCenter
        isOpen={notificationsModalOpen}
        onClose={() => setNotificationsModalOpen(false)}
        onNavigateTab={handleNavigateTab}
        onUnreadCountChange={setUnreadNotificationsCount}
      />

      {/* Compulsory Membership Classification & Community Rules/Terms Prompt for Existing Users */}
      {needsClassificationOrTermsPrompt && user && (
        <MembershipAndTermsModal
          user={user}
          onSkipReturningUser={isReturningMember ? skipAgreementPrompt : undefined}
          onComplete={async (updates) => {
            await updateProfile(updates);
            if (user?.id) {
              await markCategoryStale('userProfile', { uid: user.id });
            }
            await markCategoryStale('registeredUsers');
            fetchPublicData({ dirtyOnly: true });
          }}
        />
      )}

      {/* Auth Modal */}
      <Modal
        isOpen={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        title=""
        maxWidth="md"
      >
        <AuthPages
          initialMode={authMode}
          onSuccess={handleAuthSuccess}
          onClose={() => setAuthModalOpen(false)}
        />
      </Modal>

      {/* Owner Setup / Claim Top Admin Modal */}
      <TopAdminClaimModal
        isOpen={ownerSetupModalOpen}
        onClose={() => setOwnerSetupModalOpen(false)}
        onSuccess={() => {
          refreshUser(true);
          fetchUserData(true);
          fetchPublicData({ force: true, freshRankings: true, manualRankings: true });
        }}
      />
    </div>
  );
};

export function App() {
  const [handoffId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('google_auth_handoff');
  });

  if (handoffId) {
    return <ChromeAuthReceiver handoffId={handoffId} />;
  }

  return (
    <AuthProvider>
      <BackgroundTasksProvider>
        <MainContent />
      </BackgroundTasksProvider>
    </AuthProvider>
  );
}

export default App;
