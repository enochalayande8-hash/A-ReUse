import React, { useState, useEffect, useMemo } from 'react';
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
import { CURRENT_TERMS_VERSION } from './utils/communityPolicy';
import { isChallengeActive } from './utils/challengeUtils';
import {
  setServerPushStatus,
  subscribeForegroundPushMessages,
  syncExistingPushRegistration,
} from './services/firebase/messagingService';
import { api } from './services/api';
import {
  fetchChallengesFromFirestore,
  fetchPrizesFromFirestore,
  fetchCommunityPostsFromFirestore,
  fetchOrgProfileFromFirestore,
  fetchUserSubmissionsFromFirestore,
  fetchAdminSubmissionsFromFirestore,
  fetchPeerReviewQueueFromFirestore,
  fetchLeaderboardFromFirestore,
  computeRankingsFromFirestoreFallback,
  invalidateFirestoreCache,
} from './services/firebase/firestoreService';
import {
  Challenge,
  Prize,
  LeaderboardEntry,
  ChallengeLeaderboardEntry,
  CommunityPost,
  ProofSubmission,
  PeerReviewQueueItem,
  OrganizationProfile,
  DEFAULT_ORGANIZATION_PROFILE,
} from './types';

const MainContent: React.FC = () => {
  const {
    user,
    isAuthenticated,
    isAdmin,
    isTopAdmin,
    serviceError,
    profileReadDegraded,
    agreementSkipped,
    refreshUser,
    clearServiceError,
    skipAgreementPrompt,
    updateProfile,
  } = useAuth();

  // Navigation State
  const [currentTab, setCurrentTab] = useState<string>('home');

  // Modals
  const [authModalOpen, setAuthModalOpen] = useState<boolean>(false);
  const [authMode, setAuthMode] = useState<'login' | 'signup' | 'forgot-password'>('login');
  const [ownerSetupModalOpen, setOwnerSetupModalOpen] = useState<boolean>(false);
  const [notificationsModalOpen, setNotificationsModalOpen] = useState<boolean>(false);
  const [unreadNotificationsCount, setUnreadNotificationsCount] = useState<number>(0);

  // Application Data
  const [challenges, setChallenges] = useState<Challenge[]>([]);
  const [prizes, setPrizes] = useState<Prize[]>([]);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [challengeLeaderboards, setChallengeLeaderboards] = useState<Record<string, ChallengeLeaderboardEntry[]>>({});
  const [masterChallengeLeaderboards, setMasterChallengeLeaderboards] = useState<Record<string, ChallengeLeaderboardEntry[]>>({});
  const [participantCounts, setParticipantCounts] = useState<Record<string, number>>({});
  const [communityPosts, setCommunityPosts] = useState<CommunityPost[]>([]);
  const [userSubmissions, setUserSubmissions] = useState<ProofSubmission[]>([]);
  const [pendingReviewsCount, setPendingReviewsCount] = useState<number>(0);
  const [peerQueueItems, setPeerQueueItems] = useState<PeerReviewQueueItem[]>([]);
  const [focusPeerReview, setFocusPeerReview] = useState<boolean>(false);
  const [orgProfile, setOrgProfile] = useState<OrganizationProfile>(DEFAULT_ORGANIZATION_PROFILE);
  const [preselectedChallengeId, setPreselectedChallengeId] = useState<string | null>(null);
  const [focusedChallengeId, setFocusedChallengeId] = useState<string | null>(null);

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

  // Fetch Public Data (Merge API + Cloud Firestore so local db.json never masks cloud records)
  const fetchPublicData = async () => {
    try {
      let fsChallengesOk = false;
      let fsPrizesOk = false;
      let fsPostsOk = false;
      let fsRankOk = false;
      let fsOrgOk = false;

      const [
        chRes,
        przRes,
        rankRes,
        rankingsRes,
        postRes,
        orgRes,
        fsChallenges,
        fsPrizes,
        fsPosts,
        fsRank,
        fsOrg,
      ] = await Promise.all([
        api.getChallenges().catch(() => ({ challenges: [] })),
        api.getPrizes().catch(() => ({ prizes: [] })),
        api.getLeaderboard().catch(() => ({ leaderboard: [] })),
        api.getRankings().catch(() => null),
        api.getCommunityPosts().catch(() => ({ posts: [] })),
        api.getOrgProfile().catch(() => ({ profile: undefined })),
        fetchChallengesFromFirestore(true)
          .then((res) => {
            fsChallengesOk = true;
            return res;
          })
          .catch(() => [] as Challenge[]),
        fetchPrizesFromFirestore(true)
          .then((res) => {
            fsPrizesOk = true;
            return res;
          })
          .catch(() => [] as Prize[]),
        fetchCommunityPostsFromFirestore(true)
          .then((res) => {
            fsPostsOk = true;
            return res;
          })
          .catch(() => [] as CommunityPost[]),
        fetchLeaderboardFromFirestore(true)
          .then((res) => {
            fsRankOk = true;
            return res;
          })
          .catch(() => [] as LeaderboardEntry[]),
        fetchOrgProfileFromFirestore(true)
          .then((res) => {
            fsOrgOk = true;
            return res;
          })
          .catch(() => null),
      ]);

      const challengeMap = new Map<string, Challenge>();
      (chRes.challenges || []).forEach((c) => c?.id && challengeMap.set(c.id, c));
      (fsChallenges || []).forEach((c) => c?.id && challengeMap.set(c.id, c));
      const safeChallenges = Array.from(challengeMap.values()).sort(
        (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
      );

      const prizeMap = new Map<string, Prize>();
      (przRes.prizes || []).forEach((p) => p?.id && prizeMap.set(p.id, p));
      (fsPrizes || []).forEach((p) => p?.id && prizeMap.set(p.id, p));
      const safePrizes = Array.from(prizeMap.values()).sort(
        (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
      );

      const postMap = new Map<string, CommunityPost>();
      (postRes.posts || []).forEach((p) => p?.id && postMap.set(p.id, p));
      (fsPosts || []).forEach((p) => {
        if (!p?.id) return;
        const prev = postMap.get(p.id);
        if (!prev) {
          postMap.set(p.id, p);
        } else {
          const resolvedAvatar =
            p.userProfileImageUrl || p.userAvatarUrl || prev.userProfileImageUrl || prev.userAvatarUrl;
          postMap.set(p.id, {
            ...prev,
            ...p,
            ...(resolvedAvatar
              ? { userProfileImageUrl: resolvedAvatar, userAvatarUrl: resolvedAvatar }
              : {}),
            userMembershipCategory: p.userMembershipCategory || prev.userMembershipCategory,
          });
        }
      });
      const safePosts = Array.from(postMap.values()).sort((a, b) => {
        if (a.isPinned && !b.isPinned) return -1;
        if (!a.isPinned && b.isPinned) return 1;
        return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
      });

      const rankMap = new Map<string, LeaderboardEntry>();
      (rankRes.leaderboard || []).forEach((r) => r?.userId && rankMap.set(r.userId, r));
      (rankingsRes?.globalLeaderboard || []).forEach((r) => r?.userId && rankMap.set(r.userId, r));
      (fsRank || []).forEach((r) => {
        if (!r?.userId) return;
        const prev = rankMap.get(r.userId);
        if (!prev) {
          rankMap.set(r.userId, r);
        } else {
          const useR = (r.verifiedPoints || 0) >= (prev.verifiedPoints || 0);
          const primary = useR ? r : prev;
          const secondary = useR ? prev : r;
          rankMap.set(r.userId, {
            ...secondary,
            ...primary,
            profileImageUrl:
              primary.profileImageUrl ||
              (primary as any).avatarUrl ||
              secondary.profileImageUrl ||
              (secondary as any).avatarUrl,
            bio: primary.bio || secondary.bio,
            membershipCategory: primary.membershipCategory || secondary.membershipCategory,
          });
        }
      });
      const safeRank = Array.from(rankMap.values())
        .sort((a, b) => (b.verifiedPoints || 0) - (a.verifiedPoints || 0))
        .map((entry, index) => ({ ...entry, position: index + 1 }));

      let resolvedChallengeRankings = rankingsRes?.challengeLeaderboards || null;
      let resolvedMasterRankings = rankingsRes?.masterChallengeLeaderboards || null;
      let resolvedParticipantCounts = rankingsRes?.participantCounts || null;

      if (!resolvedChallengeRankings || !resolvedMasterRankings) {
        const fallbackRankings = await computeRankingsFromFirestoreFallback(safeChallenges).catch(() => null);
        if (fallbackRankings) {
          resolvedChallengeRankings = fallbackRankings.challengeLeaderboards;
          resolvedMasterRankings = fallbackRankings.masterChallengeLeaderboards;
          resolvedParticipantCounts = fallbackRankings.participantCounts;
        }
      }

      const safeOrgProfile = fsOrg || orgRes.profile || DEFAULT_ORGANIZATION_PROFILE;

      setChallenges((prev) => (fsChallengesOk || safeChallenges.length > 0 ? safeChallenges : prev));
      setPrizes((prev) => (fsPrizesOk || safePrizes.length > 0 ? safePrizes : prev));
      setLeaderboard((prev) => (fsRankOk || safeRank.length > 0 ? safeRank : prev));
      if (resolvedChallengeRankings) setChallengeLeaderboards(resolvedChallengeRankings);
      if (resolvedMasterRankings) setMasterChallengeLeaderboards(resolvedMasterRankings);
      if (resolvedParticipantCounts) setParticipantCounts(resolvedParticipantCounts);
      setCommunityPosts((prev) => (fsPostsOk || safePosts.length > 0 ? safePosts : prev));
      if (fsOrgOk || orgRes.profile) {
        setOrgProfile(safeOrgProfile);
      }
    } catch (err) {
      console.error('Failed to fetch public data:', err);
    }
  };

  // Fetch User-specific & Admin Data
  const fetchUserData = async () => {
    if (!isAuthenticated) {
      setUserSubmissions([]);
      setPendingReviewsCount(0);
      setPeerQueueItems([]);
      return;
    }

    try {
      let fsSubsOk = false;
      const [subRes, fsSubs] = await Promise.all([
        api.getMySubmissions().catch(() => ({ submissions: [] })),
        user?.id
          ? fetchUserSubmissionsFromFirestore(user.id, true)
              .then((res) => {
                fsSubsOk = true;
                return res;
              })
              .catch(() => [] as ProofSubmission[])
          : Promise.resolve([]),
      ]);
      const subMap = new Map<string, ProofSubmission>();
      (subRes.submissions || []).forEach((s) => s?.id && subMap.set(s.id, s));
      (fsSubs || []).forEach((s) => s?.id && subMap.set(s.id, s));
      const subs = Array.from(subMap.values()).sort(
        (a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime()
      );
      setUserSubmissions((prev) => (fsSubsOk || subs.length > 0 ? subs : prev));

      if (user?.id) {
        const [apiPeer, fsPeer] = await Promise.all([
          api.getPeerReviewQueue().catch(() => null),
          fetchPeerReviewQueueFromFirestore(user.id, undefined, user.email).catch(() => null),
        ]);
        const peerMap = new Map<string, PeerReviewQueueItem>();
        apiPeer?.assignments?.forEach((a) => {
          if (a?.submission?.id) peerMap.set(a.submission.id, a);
        });
        fsPeer?.assignments?.forEach((a) => {
          if (a?.submission?.id) peerMap.set(a.submission.id, a);
        });
        setPeerQueueItems(Array.from(peerMap.values()));
      } else {
        setPeerQueueItems([]);
      }

      if (isAdmin) {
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
        const pendingMap = new Map<string, ProofSubmission>();
        (apiAdminRes.submissions || []).forEach((s) => s?.id && pendingMap.set(s.id, s));
        (fsPendingSubs || []).forEach((s) => s?.id && pendingMap.set(s.id, s));
        setPendingReviewsCount((prev) => (fsPendingOk || pendingMap.size > 0 ? pendingMap.size : prev));
      } else {
        setPendingReviewsCount(0);
      }
    } catch (err) {
      console.error('Failed to fetch user submissions:', err);
    }
  };

  useEffect(() => {
    fetchPublicData();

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
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
    };
  }, []);

  useEffect(() => {
    fetchUserData();
    let unsubPush: (() => void) | null = null;
    if (isAuthenticated && user?.id) {
      fetchPublicData();
      syncExistingPushRegistration(user.id)
        .then((token) => {
          if (token) {
            return api
              .registerPushToken(token)
              .then((res) => {
                setServerPushStatus(
                  typeof res?.serverFcmReady === 'boolean' ? res.serverFcmReady : null,
                  res?.serverFcmReason ?? null
                );
              })
              .catch(() => {});
          }
          return api
            .getPushStatus()
            .then((status) => {
              setServerPushStatus(status.serverFcmReady, status.serverFcmReason ?? null);
            })
            .catch(() => {});
        })
        .catch(() => {});
      unsubPush = subscribeForegroundPushMessages(() => {
        fetchPublicData();
        fetchUserData();
        refreshUser();
      });
    }
    return () => {
      if (unsubPush) unsubPush();
    };
  }, [isAuthenticated, isAdmin, user?.id]);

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
    fetchUserData();
    fetchPublicData();
  };

  const handleProofSubmitted = () => {
    invalidateFirestoreCache();
    fetchUserData();
    refreshUser();
  };

  const handleAdminReviewDone = () => {
    invalidateFirestoreCache();
    fetchUserData();
    fetchPublicData();
    refreshUser();
  };

  // Existing members missing membership classification or updated Community Rules / Terms acceptance
  // Never show onboarding prompt when a Firestore read error prevented loading the profile or user skipped re-prompt
  const needsClassificationOrTermsPrompt = Boolean(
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

  return (
    <div className="min-h-screen flex flex-col bg-[#fbf7ed] text-[#40281d] selection:bg-[#e2a72e]/30 selection:text-[#40281d] w-full max-w-full overflow-x-hidden">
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

      {/* Main View Router - Mobile First App Container */}
      <main
        className={`flex-1 w-full mx-auto px-3 sm:px-6 py-4 sm:py-8 pb-24 lg:pb-12 ${
          currentTab === 'top-admin' || currentTab === 'admin-reviews'
            ? 'max-w-5xl'
            : 'max-w-2xl'
        }`}
      >
        {serviceError && (
          <ServiceUnavailableBanner
            errorState={serviceError}
            onRetry={async () => {
              clearServiceError();
              invalidateFirestoreCache();
              await refreshUser();
              await fetchPublicData();
              await fetchUserData();
            }}
          />
        )}
        {currentTab === 'home' && (
          <HomeDashboard
            challenges={challenges}
            userSubmissions={userSubmissions}
            participantCounts={participantCounts}
            onNavigate={handleNavigateTab}
            onViewChallengeDetails={handleViewChallengeDetails}
            onSelectChallengeForProof={handleSelectChallengeForProof}
            onNavigateToPeerReview={handleNavigateToPeerReview}
            pendingSubmissionsCount={pendingPeerChallengeReviewsCount}
            hasActivePeerReviewChallenge={hasActivePeerReviewChallenge}
          />
        )}

        <div className={currentTab === 'challenge' ? 'block' : 'hidden'}>
          <ChallengePage
            challenges={challenges}
            userSubmissions={userSubmissions}
            isActive={currentTab === 'challenge'}
            focusedChallengeId={focusedChallengeId}
            onClearFocusedChallenge={() => setFocusedChallengeId(null)}
            onNavigateToProof={() => setCurrentTab('proof')}
            onSelectChallengeForProof={handleSelectChallengeForProof}
            onNavigateToTopAdmin={isTopAdmin ? () => setCurrentTab('top-admin') : undefined}
            focusPeerReview={focusPeerReview}
            onClearFocusPeerReview={() => setFocusPeerReview(false)}
            onChallengeDataUpdated={() => {
              invalidateFirestoreCache('challenges');
              fetchUserData();
              fetchPublicData();
            }}
          />
        </div>

        <div className={currentTab === 'proof' ? 'block' : 'hidden'}>
          <ProofPage
            isActive={currentTab === 'proof'}
            userSubmissions={userSubmissions}
            challenges={challenges}
            preselectedChallengeId={preselectedChallengeId}
            onClearPreselectedChallenge={() => setPreselectedChallengeId(null)}
            onSubmissionSuccess={handleProofSubmitted}
            onNavigateToAuth={() => handleOpenAuth('login')}
          />
        </div>

        {currentTab === 'win' && (
          <WinPage
            prizes={prizes}
            onNavigateToProof={() => setCurrentTab('proof')}
            onNavigateToTopAdmin={isTopAdmin ? () => setCurrentTab('top-admin') : undefined}
          />
        )}

        {currentTab === 'rank' && (
          <RankPage
            leaderboard={leaderboard}
            challenges={challenges}
            challengeLeaderboards={challengeLeaderboards}
            masterChallengeLeaderboards={masterChallengeLeaderboards}
            onNavigateToProof={() => setCurrentTab('proof')}
          />
        )}

        <div className={currentTab === 'connect' ? 'block' : 'hidden'}>
          <ConnectPage
            posts={communityPosts}
            onPostCreated={() => {
              invalidateFirestoreCache('communityPosts');
              fetchPublicData();
            }}
            onNavigateToAuth={() => handleOpenAuth('login')}
          />
        </div>

        <div className={currentTab === 'profile' ? 'block' : 'hidden'}>
          <ProfilePage
            onNavigateToProof={() => setCurrentTab('proof')}
            onNavigateToTopAdmin={isTopAdmin ? () => setCurrentTab('top-admin') : undefined}
            onNavigateToAuth={() => handleOpenAuth('login')}
            onProfileUpdated={() => {
              invalidateFirestoreCache();
              fetchPublicData();
            }}
          />
        </div>

        {currentTab === 'admin-reviews' && (
          <AdminReviewPage
            challenges={challenges}
            pendingPeerReviewsCount={pendingPeerChallengeReviewsCount}
            onNavigateToPeerReview={handleNavigateToPeerReview}
            onReviewCompleted={handleAdminReviewDone}
            onChallengesUpdated={() => {
              invalidateFirestoreCache('challenges');
              fetchPublicData();
            }}
          />
        )}

        {currentTab === 'top-admin' && (
          <TopAdminPanel
            challenges={challenges}
            prizes={prizes}
            pendingPeerReviewsCount={pendingPeerChallengeReviewsCount}
            onNavigateToPeerReview={handleNavigateToPeerReview}
            onRefreshData={() => {
              invalidateFirestoreCache();
              fetchPublicData();
              fetchUserData();
            }}
          />
        )}
      </main>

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
          onSkipReturningUser={skipAgreementPrompt}
          onComplete={async (updates) => {
            await updateProfile(updates);
            fetchPublicData();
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
          refreshUser();
          fetchUserData();
          fetchPublicData();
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
