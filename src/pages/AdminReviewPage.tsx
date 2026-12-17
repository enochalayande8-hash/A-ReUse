import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  CachedSystemStatsSnapshot,
  Challenge,
  MembershipCategory,
  ProofSubmission,
  SystemHealthResponse,
} from '../types';
import { useAuth } from '../services/auth/AuthContext';
import { auth } from '../services/firebase/firebaseConfig';
import { api } from '../services/api';
import {
  fetchAdminSubmissionsFromFirestore,
  reviewSubmissionInFirestore,
  fetchImpactSettingsFromFirestore,
  fetchChallengesFromFirestore,
  fetchPrizesFromFirestore,
  fetchRegisteredUsersFromFirestore,
  saveChallengeToFirestore,
  updateChallengeDetailsInFirestore,
  renewChallengeInFirestore,
  createNotificationInFirestore,
  getCurrentFirestoreServiceStatus,
} from '../services/firebase/firestoreService';
import {
  getActionQueueCount,
  getCachedCategory,
  getSanitizedAdminHealthSummary,
  getSyncStatusSnapshot,
  isDeviceOnline,
  registerReconnectHandler,
  SanitizedAdminHealthSummary,
  setCachedCategory,
} from '../services/localFirst';
import { EmptyState } from '../components/EmptyState';
import { ImageModal } from '../components/ImageModal';
import { FormattedDescription } from '../components/FormattedDescription';
import { MEMBERSHIP_CATEGORIES } from '../utils/communityPolicy';
import {
  formatLocalDateInputValue,
  isAnyMasterScopeChallenge,
  isChallengeExpired,
  isMasterHostedChildChallenge,
  getChallengeRemainingLabel,
  formatEligibleCategoriesLabel,
  resolveStandardChallengeSchedule,
} from '../utils/challengeUtils';
import {
  BAGS_AVOIDED_PER_TRIP,
  calculateCo2eAvoidedRange,
  getActiveImpactSettings,
  resolveUserCo2eGramsRange,
} from '../utils/impactUtils';
import {
  buildAdminPeerReviewMonitoringSummary,
  classifySubmissionMonitoringState,
  getTrustedNowMs,
  SIX_HOUR_NO_REVIEW_LABEL,
  syncServerClockOffset,
  TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL,
} from '../utils/peerReviewUtils';
import { PeerReviewMonitoringPanel } from '../components/PeerReviewMonitoringPanel';
import { readSafeJson, writeSafeJson } from '../services/firebase/safeStorage';
import {
  ShieldCheck,
  CheckCircle,
  XCircle,
  Clock,
  ExternalLink,
  AlertCircle,
  CheckCircle2,
  Award,
  Film,
  Scale,
  RotateCcw,
  PlusCircle,
  RefreshCw,
  ArrowRight,
  Pencil,
  Activity,
} from 'lucide-react';

interface AdminReviewPageProps {
  isActive?: boolean;
  challenges?: Challenge[];
  pendingPeerReviewsCount?: number;
  onNavigateToPeerReview?: () => void;
  onReviewCompleted: () => void;
  onChallengesUpdated?: () => void;
}

export const AdminReviewPage: React.FC<AdminReviewPageProps> = ({
  isActive = true,
  challenges: propChallenges = [],
  pendingPeerReviewsCount = 0,
  onNavigateToPeerReview,
  onReviewCompleted,
  onChallengesUpdated,
}) => {
  const { user, isAdmin } = useAuth();
  const hasLoadedInitialRef = useRef<string>('');
  const submissionsInFlightRef = useRef<Promise<void> | null>(null);
  const lastSubmissionsFetchAtRef = useRef<number>(0);
  const [adminTab, setAdminTab] = useState<'reviews' | 'challenges' | 'health'>('reviews');
  const [allSubmissions, setAllSubmissions] = useState<ProofSubmission[]>([]);
  const [challengesList, setChallengesList] = useState<Challenge[]>(propChallenges);
  const [sanitizedHealth, setSanitizedHealth] = useState<SanitizedAdminHealthSummary | null>(null);
  const [serverHealth, setServerHealth] = useState<SystemHealthResponse | null>(null);
  const [isLoadingHealth, setIsLoadingHealth] = useState(false);
  const [filter, setFilter] = useState<
    | 'ALL'
    | 'PENDING'
    | 'PEER_REVIEW'
    | 'UNREVIEWED'
    | 'PARTIAL'
    | 'FULLY_REVIEWED'
    | '6H_NO_REVIEW'
    | '12H_INSUFFICIENT'
    | 'AWAITING_RELEASE'
    | 'ESCALATION'
    | 'INTEGRITY'
    | 'APPROVED'
    | 'REJECTED'
  >('PENDING');
  const [serverNowTick, setServerNowTick] = useState<number>(() => getTrustedNowMs());
  const [isLoading, setIsLoading] = useState(true);
  const [defaultPersonalPoints, setDefaultPersonalPoints] = useState<number>(10);
  const [adminStatsSnapshot, setAdminStatsSnapshot] = useState<CachedSystemStatsSnapshot | null>(null);

  // Reviewing modal / form state
  const [selectedSubmission, setSelectedSubmission] = useState<ProofSubmission | null>(null);
  const [reviewStatus, setReviewStatus] = useState<'APPROVED' | 'REJECTED'>('APPROVED');
  const [isOverrideMode, setIsOverrideMode] = useState<boolean>(false);
  const [reviewNote, setReviewNote] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [imageLoadError, setImageLoadError] = useState(false);
  const [modalImageSubmission, setModalImageSubmission] = useState<ProofSubmission | null>(null);

  // Challenge Creation / Renewal State (NO Peer Review Toggle in Regular Admin Interface!)
  const [showChallengeForm, setShowChallengeForm] = useState(false);
  const [challengeTitle, setChallengeTitle] = useState('');
  const [challengeDescription, setChallengeDescription] = useState('');
  const [challengePoints, setChallengePoints] = useState<number>(15);
  const [challengeStartDate, setChallengeStartDate] = useState<string>(() =>
    formatLocalDateInputValue()
  );
  const [eligibleCategories, setEligibleCategories] = useState<MembershipCategory[]>([
    ...MEMBERSHIP_CATEGORIES,
  ]);
  const [requiredActionsText, setRequiredActionsText] = useState(
    'Use reusable bag for grocery or retail trip\nSubmit clear photographic or video proof'
  );
  const [rulesText, setRulesText] = useState(
    'Submit genuine evidence of your reusable bag action\nChallenge remains active for 7 days from start date'
  );
  const [isSavingChallenge, setIsSavingChallenge] = useState(false);
  const [renewingChallengeId, setRenewingChallengeId] = useState<string | null>(null);
  const [editingChallengeId, setEditingChallengeId] = useState<string | null>(null);
  const [editChallengeForm, setEditChallengeForm] = useState({
    title: '',
    description: '',
    pointsReward: 15,
    startDate: formatLocalDateInputValue(),
    eligibleCategories: [...MEMBERSHIP_CATEGORIES] as MembershipCategory[],
    requiredActionsText: '',
    rulesText: '',
    status: 'ACTIVE' as Challenge['status'],
  });
  const [isSavingChallengeEdit, setIsSavingChallengeEdit] = useState(false);

  const challengesListRef = useRef<Challenge[]>(propChallenges);
  challengesListRef.current = challengesList;

  useEffect(() => {
    setChallengesList(propChallenges);
  }, [propChallenges]);

  const fetchSubmissions = useCallback(async (forceRefresh = false) => {
    if (!forceRefresh) {
      if (submissionsInFlightRef.current) {
        return submissionsInFlightRef.current;
      }
      if (lastSubmissionsFetchAtRef.current > 0 && Date.now() - lastSubmissionsFetchAtRef.current < 15_000) {
        return;
      }
    }

    const executeFetch = async () => {
    setIsLoading(true);
    try {
      const uid = user?.id || '';
      let priorCachedStats: CachedSystemStatsSnapshot | null = null;
      if (uid && isAdmin) {
        const cachedStats = await getCachedCategory<CachedSystemStatsSnapshot>('systemStats', {
          uid,
          allowExpired: true,
        }).catch(() => null);
        if (cachedStats?.data?.stats) {
          priorCachedStats = cachedStats.data;
          setAdminStatsSnapshot((prev) =>
            prev || {
              ...cachedStats.data,
              source: 'cache',
              availability: isDeviceOnline() ? 'stale' : 'offline',
            }
          );
        }
      }

      const mergedMap = new Map<string, ProofSubmission>();

      // Load default personal points formula from 12h IndexedDB cache before Firestore fallback
      const settingsRes = await api
        .getImpactSettings()
        .then((r) => r.settings)
        .catch(() => null);
      const resolvedImpact = settingsRes || (await fetchImpactSettingsFromFirestore(forceRefresh).catch(() => null));
      if (resolvedImpact?.pointsPerApprovedAction) {
        setDefaultPersonalPoints(Number(resolvedImpact.pointsPerApprovedAction) || 10);
      }

      // Fetch all submissions once from Firestore & API and filter client-side
      let fsFailed = false;
      try {
        const fsAll = await fetchAdminSubmissionsFromFirestore('ALL', true, forceRefresh);
        (fsAll || []).forEach((s) => mergedMap.set(s.id, s));
      } catch (fsErr) {
        fsFailed = true;
        console.warn('Direct Firestore fetch note:', fsErr);
      }

      let apiSucceeded = false;
      try {
        const res = await api.getAdminSubmissions();
        apiSucceeded = true;
        if (res && res.submissions) {
          res.submissions.forEach((s) => {
            if (!mergedMap.has(s.id)) {
              mergedMap.set(s.id, s);
            }
          });
        }
      } catch {
        // Backend unavailable or running standalone client
      }

      const combined = Array.from(mergedMap.values()).sort(
        (a, b) => new Date(b.submittedAt || 0).getTime() - new Date(a.submittedAt || 0).getTime()
      );
      if (combined.length > 0 || !fsFailed || apiSucceeded) {
        setAllSubmissions(combined);
      }

      if (uid && isAdmin) {
        const [registeredUsers, prizesList] = await Promise.all([
          fetchRegisteredUsersFromFirestore(false, forceRefresh).catch(() => []),
          fetchPrizesFromFirestore(false, forceRefresh).catch(() => []),
        ]);

        if (combined.length > 0 || !fsFailed || apiSucceeded || registeredUsers.length > 0) {
          const pendingCount = combined.filter((s) => s.status === 'PENDING').length;
          const approvedSubs = combined.filter((s) => s.status === 'APPROVED');
          const rejectedCount = combined.filter((s) => s.status === 'REJECTED').length;
          const bagsFromSubmissions = approvedSubs.reduce(
            (sum, s) => sum + Number(s.bagsAvoided ?? s.bagsCountCredited ?? BAGS_AVOIDED_PER_TRIP),
            0
          );
          const bagsFromUsers = registeredUsers.reduce((sum, u) => sum + (Number(u.verifiedBagsAvoided) || 0), 0);
          const effectiveImpact = getActiveImpactSettings();
          const co2MinSubs = approvedSubs.reduce((sum, s) => {
            const bags = Number(s.bagsAvoided ?? s.bagsCountCredited ?? BAGS_AVOIDED_PER_TRIP);
            return (
              sum +
              calculateCo2eAvoidedRange(
                bags,
                effectiveImpact.co2eMinGramsPerBag,
                effectiveImpact.co2eMaxGramsPerBag
              ).co2eMin
            );
          }, 0);
          const co2MaxSubs = approvedSubs.reduce((sum, s) => {
            const bags = Number(s.bagsAvoided ?? s.bagsCountCredited ?? BAGS_AVOIDED_PER_TRIP);
            return (
              sum +
              calculateCo2eAvoidedRange(
                bags,
                effectiveImpact.co2eMinGramsPerBag,
                effectiveImpact.co2eMaxGramsPerBag
              ).co2eMax
            );
          }, 0);
          const co2MinUsers = registeredUsers.reduce(
            (sum, u) => sum + resolveUserCo2eGramsRange(u, effectiveImpact).co2eMinGrams,
            0
          );
          const co2MaxUsers = registeredUsers.reduce(
            (sum, u) => sum + resolveUserCo2eGramsRange(u, effectiveImpact).co2eMaxGrams,
            0
          );
          const totalCo2MinGrams = Math.max(co2MinSubs, co2MinUsers);
          const totalCo2MaxGrams = Math.max(co2MaxSubs, co2MaxUsers);
          const base = priorCachedStats?.stats;

          const nextSnapshot: CachedSystemStatsSnapshot = {
            stats: {
              registeredUsersCount: registeredUsers.length || base?.registeredUsersCount || 0,
              pendingSubmissionsCount: pendingCount,
              approvedSubmissionsCount: approvedSubs.length,
              rejectedSubmissionsCount: rejectedCount,
              totalVerifiedActions: Math.max(
                approvedSubs.length,
                registeredUsers.reduce((sum, u) => sum + (Number(u.verifiedActionsCount) || 0), 0),
                base?.totalVerifiedActions || 0
              ),
              totalVerifiedBagsAvoided: Math.max(
                bagsFromSubmissions,
                bagsFromUsers,
                base?.totalVerifiedBagsAvoided || 0
              ),
              totalCo2eAvoidedKgMin:
                totalCo2MinGrams > 0
                  ? Number((totalCo2MinGrams / 1000).toFixed(3))
                  : base?.totalCo2eAvoidedKgMin || 0,
              totalCo2eAvoidedKgMax:
                totalCo2MaxGrams > 0
                  ? Number((totalCo2MaxGrams / 1000).toFixed(3))
                  : base?.totalCo2eAvoidedKgMax || 0,
              activeChallengesCount:
                challengesListRef.current.filter((c) => c.status === 'ACTIVE').length ||
                base?.activeChallengesCount ||
                0,
              activePrizesCount:
                prizesList.filter((p) => p.status === 'ACTIVE').length || base?.activePrizesCount || 0,
            },
            lastUpdatedAt: new Date().toISOString(),
            source: fsFailed && !apiSucceeded ? 'cache' : 'live',
            availability: fsFailed && !apiSucceeded ? 'stale' : 'fresh',
          };
          setAdminStatsSnapshot(nextSnapshot);
          if (nextSnapshot.source === 'live') {
            await setCachedCategory('systemStats', nextSnapshot, { uid }).catch(() => {});
          }
        }
      }
      lastSubmissionsFetchAtRef.current = Date.now();
    } catch (err) {
      console.error('Error fetching submissions for admin review:', err);
    } finally {
      setIsLoading(false);
    }
    };

    const promise = executeFetch().finally(() => {
      if (submissionsInFlightRef.current === promise) {
        submissionsInFlightRef.current = null;
      }
    });
    submissionsInFlightRef.current = promise;
    return promise;
  }, [user?.id, isAdmin]);

  const {
    submissions,
    peerPendingSubmissionsCount,
    peerHeldObligationCount,
    monitoringSummary,
  } = useMemo(() => {
    const resolvedChallenges = challengesList.length > 0 ? challengesList : propChallenges;
    const challengeMap = new Map<string, Challenge>();
    resolvedChallenges.forEach((c) => {
      if (c?.id) challengeMap.set(c.id, c);
    });

    const isActivePeerChallengeSub = (s: ProofSubmission): boolean => {
      const isChallengeSub = s.submissionCategory === 'CHALLENGE' || Boolean(s.challengeId);
      if (!isChallengeSub) return false;
      const parentCh = s.challengeId ? challengeMap.get(s.challengeId) : undefined;
      return parentCh ? parentCh.peerReviewEnabled === true : s.peerReviewEnabled === true;
    };

    const peerAwaiting = allSubmissions.filter(
      (s) =>
        isActivePeerChallengeSub(s) &&
        (s.peerReviewCompletedCount || 0) < 5 &&
        s.peerReviewStatus !== 'OVERRIDDEN'
    );
    const peerHeld = allSubmissions.filter(
      (s) => isActivePeerChallengeSub(s) && s.pointsEntitlementStatus === 'PENDING_OBLIGATION'
    );

    const summary = buildAdminPeerReviewMonitoringSummary(
      allSubmissions,
      resolvedChallenges,
      serverNowTick
    );

    const isStatusFilter = filter === 'PENDING' || filter === 'APPROVED' || filter === 'REJECTED';
    const finalFiltered = allSubmissions.filter((s) => {
      if (filter === 'ALL') return true;
      if (filter === 'PEER_REVIEW') return isActivePeerChallengeSub(s);
      if (isStatusFilter) return s.status === filter;
      const mon = classifySubmissionMonitoringState(s, serverNowTick);
      if (filter === 'UNREVIEWED') return mon.bucket === 'UNREVIEWED';
      if (filter === 'PARTIAL') return mon.bucket === 'PARTIALLY_REVIEWED';
      if (filter === 'FULLY_REVIEWED') return mon.bucket === 'FULLY_REVIEWED';
      if (filter === '6H_NO_REVIEW') return mon.isSixHourNoReview;
      if (filter === '12H_INSUFFICIENT') return mon.isTwelveHourInsufficientReviews;
      if (filter === 'AWAITING_RELEASE') return mon.pointsAwardingStatus === 'POINTS_AWAITING_RELEASE';
      if (filter === 'ESCALATION') return mon.requiresAdminIntervention || mon.escalation !== 'NONE';
      if (filter === 'INTEGRITY') return mon.hasIntegrityFlag;
      return true;
    });

    return {
      submissions: finalFiltered,
      peerPendingSubmissionsCount: peerAwaiting.length,
      peerHeldObligationCount: peerHeld.length,
      monitoringSummary: summary,
    };
  }, [allSubmissions, filter, challengesList, propChallenges, serverNowTick]);

  const refreshAdminChallenges = async () => {
    try {
      const apiRes = await api.getChallenges().catch(() => null);
      if (apiRes?.challenges) {
        setChallengesList(apiRes.challenges);
      } else {
        const fsCh = await fetchChallengesFromFirestore().catch(() => []);
        if (fsCh.length > 0) setChallengesList(fsCh);
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (!isAdmin || !user?.id) {
      hasLoadedInitialRef.current = '';
      return;
    }
    if (!isActive) return;
    if (hasLoadedInitialRef.current === user.id) return;
    hasLoadedInitialRef.current = user.id;
    void fetchSubmissions(false);
  }, [isActive, isAdmin, user?.id, fetchSubmissions]);

  useEffect(() => {
    if (!isAdmin) return;
    return registerReconnectHandler(() => {
      if (isActive) {
        void fetchSubmissions(false);
      }
    });
  }, [isAdmin, isActive, fetchSubmissions]);

  useEffect(() => {
    if (!isActive || !isAdmin || !isDeviceOnline()) return;
    const saved = readSafeJson<{ checkedAt?: number }>('areuse_admin_fallback_sweep_v1');
    const lastCheckedAt = typeof saved?.checkedAt === 'number' ? saved.checkedAt : 0;
    if (Date.now() - lastCheckedAt < 15 * 60 * 1000) return;

    writeSafeJson('areuse_admin_fallback_sweep_v1', { checkedAt: Date.now() });
    api
      .checkPeerReviewFallback()
      .then((res) => {
        if (typeof res?.serverNowMs === 'number') {
          syncServerClockOffset(res.serverNowMs);
          setServerNowTick(res.serverNowMs);
        }
        if (
          (res?.releasedSubmissionIds?.length || 0) > 0 ||
          (res?.fallbackFinalizedIds?.length || 0) > 0
        ) {
          void fetchSubmissions(false);
        }
      })
      .catch(() => {});
  }, [isActive, isAdmin, fetchSubmissions]);

  const loadSanitizedSystemHealth = useCallback(async () => {
    if (!isAdmin) return;
    setIsLoadingHealth(true);
    try {
      const syncSnap = getSyncStatusSnapshot();
      const fsStatus = getCurrentFirestoreServiceStatus();
      const pendingQueueCount = await getActionQueueCount(user?.id).catch(() => 0);
      const localSummary = await getSanitizedAdminHealthSummary({
        isOnline: syncSnap.isOnline,
        quotaCircuitOpen: Boolean(syncSnap.quotaCircuitOpen || fsStatus?.isQuota),
        pendingQueueCount,
        lastSuccessfulSyncAt: syncSnap.lastSyncAt,
      });
      setSanitizedHealth(localSummary);

      const remoteHealth = await api.getSystemHealth().catch(() => null);
      if (remoteHealth) {
        setServerHealth(remoteHealth);
      }
    } finally {
      setIsLoadingHealth(false);
    }
  }, [isAdmin, user?.id]);

  useEffect(() => {
    if (adminTab === 'health' && isAdmin) {
      void loadSanitizedSystemHealth();
    }
  }, [adminTab, isAdmin, loadSanitizedSystemHealth]);

  useEffect(() => {
    setImageLoadError(false);
  }, [selectedSubmission?.id]);

  const getFixedSubmissionPoints = (sub: ProofSubmission): number => {
    const isChallengeSub = sub.submissionCategory === 'CHALLENGE' || Boolean(sub.challengeId);
    if (isChallengeSub) {
      return Number(sub.originalChallengePoints ?? 15);
    }
    return defaultPersonalPoints || 10;
  };

  const isOwnSubmission = (sub: ProofSubmission): boolean => {
    const actorIds = new Set(
      [user?.id, user?.firebaseUid, auth?.currentUser?.uid].filter(
        (v): v is string => Boolean(v && v.trim())
      )
    );
    const actorEmail = (user?.email || auth?.currentUser?.email || '').toLowerCase().trim();
    const subEmail = (sub.userEmail || '').toLowerCase().trim();
    return (
      actorIds.has(sub.userId) ||
      Boolean(actorEmail && subEmail && actorEmail === subEmail)
    );
  };

  const isChallengePeerReviewActive = (sub: ProofSubmission): boolean => {
    const isChallengeSub = sub.submissionCategory === 'CHALLENGE' || Boolean(sub.challengeId);
    if (!isChallengeSub) return false;
    const parentCh = sub.challengeId
      ? challengesList.find((c) => c.id === sub.challengeId)
      : undefined;
    return parentCh ? parentCh.peerReviewEnabled === true : sub.peerReviewEnabled === true;
  };

  const handleOpenReview = (
    sub: ProofSubmission,
    action: 'APPROVED' | 'REJECTED',
    overrideMode = false
  ) => {
    if (isOwnSubmission(sub)) {
      setFeedback({
        type: 'error',
        text: 'Admins and Top Admins cannot review their own submissions. Another Admin or peer must review it.',
      });
      return;
    }
    const peerChallengeActive = isChallengePeerReviewActive(sub);
    setSelectedSubmission(sub);
    setImageLoadError(false);
    setReviewStatus(action);
    setIsOverrideMode(overrideMode || peerChallengeActive);
    setReviewNote(
      overrideMode
        ? action === 'APPROVED'
          ? 'Administrative override: verified submission complies with movement rules.'
          : 'Administrative override: submission did not meet verification requirements.'
        : action === 'APPROVED'
        ? 'Verified clear photographic evidence of reusable bag use.'
        : 'Evidence photo is unclear or missing reusable bag usage.'
    );
    setFeedback(null);
  };

  const handleProcessReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSubmission) return;
    if (!isAdmin) {
      setFeedback({
        type: 'error',
        text: 'Administrative access restricted. Your account does not have active administrator permissions.',
      });
      return;
    }
    if (isOwnSubmission(selectedSubmission)) {
      setFeedback({
        type: 'error',
        text: 'Admins and Top Admins cannot review or override their own submissions.',
      });
      return;
    }

    const requiresOverrideReason = isOverrideMode || isChallengePeerReviewActive(selectedSubmission);
    if ((reviewStatus === 'REJECTED' || requiresOverrideReason) && !reviewNote.trim()) {
      setFeedback({
        type: 'error',
        text: requiresOverrideReason
          ? 'Please enter an explanation note for overriding a peer-reviewed submission.'
          : 'Please provide a review note explaining the rejection reason.',
      });
      return;
    }

    setIsSubmitting(true);
    setFeedback(null);

    try {
      let reviewResultMsg = 'Review recorded successfully!';
      const fixedPts = getFixedSubmissionPoints(selectedSubmission);
      const useOverrideEndpoint =
        isOverrideMode || isChallengePeerReviewActive(selectedSubmission);

      try {
        if (useOverrideEndpoint) {
          const res = await api.overrideSubmission(selectedSubmission.id, {
            status: reviewStatus,
            reviewNote: reviewNote.trim(),
          });
          if (res?.message) reviewResultMsg = res.message;
        } else {
          const res = await api.reviewSubmission(selectedSubmission.id, {
            status: reviewStatus,
            reviewNote: reviewNote.trim(),
          });
          if (res?.message) reviewResultMsg = res.message;
        }
      } catch (apiErr) {
        console.warn('Backend review endpoint unavailable, recording directly in Firestore:', apiErr);
        const fsRes = await reviewSubmissionInFirestore(
          selectedSubmission.id,
          {
            status: reviewStatus,
            reviewNote: reviewNote.trim(),
            isOverride: useOverrideEndpoint,
          },
          user,
          selectedSubmission
        );
        if (fsRes.message) reviewResultMsg = fsRes.message;
      }

      setFeedback({ type: 'success', text: reviewResultMsg });
      setAllSubmissions((prev) =>
        prev.map((s) =>
          s.id === selectedSubmission.id
            ? {
                ...s,
                status: reviewStatus,
                reviewNote: reviewNote.trim(),
                pointsAwarded: reviewStatus === 'APPROVED' ? fixedPts : 0,
                reviewedAt: new Date().toISOString(),
                reviewedBy: user?.id || 'admin',
                reviewerEmail: user?.email || 'admin@movement.org',
                ...(useOverrideEndpoint ? { peerReviewStatus: 'OVERRIDDEN' as const } : {}),
              }
            : s
        )
      );
      setSelectedSubmission(null);
      onReviewCompleted();
    } catch (err: any) {
      setFeedback({ type: 'error', text: err.message || 'Failed to submit review decision.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const toggleCategorySelection = (category: MembershipCategory) => {
    setEligibleCategories((prev) =>
      prev.includes(category) ? prev.filter((c) => c !== category) : [...prev, category]
    );
  };

  const handleCreateChallenge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!challengeTitle.trim() || !challengeDescription.trim()) {
      setFeedback({ type: 'error', text: 'Challenge title and description are required.' });
      return;
    }
    if (eligibleCategories.length === 0) {
      setFeedback({ type: 'error', text: 'Select at least one eligible membership category.' });
      return;
    }

    setIsSavingChallenge(true);
    setFeedback(null);

    try {
      const nowMs = Date.now();
      const schedule = resolveStandardChallengeSchedule(challengeStartDate, nowMs);
      const parsedActions = requiredActionsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const parsedRules = rulesText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

      // Note: Regular administrators NEVER pass or enable peerReviewEnabled here (Feature 7)
      const payload: Partial<Challenge> = {
        title: challengeTitle.trim(),
        description: challengeDescription,
        pointsReward: Math.max(1, Number(challengePoints) || 15),
        startDate: schedule.startDate,
        endDate: schedule.endDate,
        startAtMs: schedule.startAtMs,
        endAtMs: schedule.endAtMs,
        eligibleCategories,
        eligibilityRequirements: eligibleCategories.join(', '),
        requiredActions: parsedActions,
        rules: parsedRules,
        durationDays: 7,
        status: schedule.status,
      };

      let createdChallenge: Challenge | null = null;
      try {
        const res = await api.createChallenge(payload);
        if (res && res.challenge) {
          createdChallenge = res.challenge;
        }
      } catch {
        // Fallback directly to Firestore
      }

      if (createdChallenge) {
        await saveChallengeToFirestore({
          ...createdChallenge,
          startDate: schedule.startDate,
          endDate: schedule.endDate,
          startAtMs: schedule.startAtMs,
          endAtMs: schedule.endAtMs,
          peerReviewEnabled: false,
        });
      } else {
        const newChallenge: Challenge = {
          id: 'ch_' + Date.now(),
          title: payload.title || '',
          description: payload.description || '',
          startDate: schedule.startDate,
          endDate: schedule.endDate,
          startAtMs: schedule.startAtMs,
          endAtMs: schedule.endAtMs,
          pointsReward: payload.pointsReward || 15,
          eligibleCategories,
          eligibilityRequirements: eligibleCategories.join(', '),
          requiredActions: parsedActions,
          rules: parsedRules,
          durationDays: 7,
          peerReviewEnabled: false,
          status: payload.status || 'ACTIVE',
          createdAt: new Date(nowMs).toISOString(),
          createdBy: user?.id || 'admin',
        };
        await saveChallengeToFirestore(newChallenge);
        if (newChallenge.status === 'ACTIVE') {
          await createNotificationInFirestore({
            id: `notif_ALL_chal_${newChallenge.id}`,
            userId: 'ALL',
            title: 'New Movement Challenge Available! 🌱',
            message: `"${newChallenge.title}" is now active! Earn +${newChallenge.pointsReward} points upon verification.`,
            type: 'NEW_CHALLENGE',
            read: false,
            createdAt: new Date().toISOString(),
            linkTab: 'challenges',
            actionLabel: 'Join Challenge',
            eventKey: `new_chal_${newChallenge.id}`,
            metadata: { challengeId: newChallenge.id },
          });
        }
      }

      setFeedback({ type: 'success', text: '7-day challenge published successfully.' });
      setChallengeTitle('');
      setChallengeDescription('');
      setShowChallengeForm(false);
      await refreshAdminChallenges();
      onChallengesUpdated?.();
    } catch (err: any) {
      setFeedback({ type: 'error', text: err.message || 'Failed to publish challenge.' });
    } finally {
      setIsSavingChallenge(false);
    }
  };

  const handleRenewChallenge = async (challenge: Challenge) => {
    setRenewingChallengeId(challenge.id);
    setFeedback(null);
    try {
      let renewed: Challenge | null = null;
      try {
        const res = await api.renewChallenge(challenge.id);
        if (res && res.challenge) {
          renewed = res.challenge;
        }
      } catch {
        // Fallback directly to Firestore
      }
      if (renewed) {
        await saveChallengeToFirestore(renewed);
      } else {
        await renewChallengeInFirestore(challenge.id, user);
      }
      setFeedback({
        type: 'success',
        text: `"${challenge.title}" renewed for another 7 days!`,
      });
      await refreshAdminChallenges();
      onChallengesUpdated?.();
    } catch (err: any) {
      setFeedback({ type: 'error', text: err.message || 'Failed to renew challenge.' });
    } finally {
      setRenewingChallengeId(null);
    }
  };

  const handleOpenEditStandardChallenge = (c: Challenge) => {
    if (isAnyMasterScopeChallenge(c)) return;
    if (editingChallengeId === c.id) {
      setEditingChallengeId(null);
      return;
    }
    setEditingChallengeId(c.id);
    setEditChallengeForm({
      title: c.title || '',
      description: c.description || '',
      pointsReward: Number(c.pointsReward) || 15,
      startDate: formatLocalDateInputValue(c.startAtMs || c.startDate),
      eligibleCategories:
        Array.isArray(c.eligibleCategories) && c.eligibleCategories.length > 0
          ? c.eligibleCategories
          : [...MEMBERSHIP_CATEGORIES],
      requiredActionsText: (c.requiredActions || []).join('\n'),
      rulesText: (c.rules || []).join('\n'),
      status: c.status || 'ACTIVE',
    });
  };

  const handleSaveStandardChallengeEdit = async (challengeId: string) => {
    if (!editChallengeForm.title.trim() || !editChallengeForm.description.trim()) {
      setFeedback({ type: 'error', text: 'Challenge title and description are required.' });
      return;
    }
    if (editChallengeForm.eligibleCategories.length === 0) {
      setFeedback({ type: 'error', text: 'Select at least one eligible participant category.' });
      return;
    }
    const pts = Math.round(Number(editChallengeForm.pointsReward));
    if (!Number.isFinite(pts) || pts < 1 || pts > 5000) {
      setFeedback({ type: 'error', text: 'Points per qualifying action must be between 1 and 5000.' });
      return;
    }

    setIsSavingChallengeEdit(true);
    setFeedback(null);
    try {
      const startIso = resolveStandardChallengeSchedule(editChallengeForm.startDate).startDate;
      const parsedActions = editChallengeForm.requiredActionsText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const parsedRules = editChallengeForm.rulesText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

      await api
        .updateChallenge(challengeId, {
          title: editChallengeForm.title.trim(),
          description: editChallengeForm.description,
          pointsReward: pts,
          startDate: startIso,
          eligibleCategories: editChallengeForm.eligibleCategories,
          eligibilityRequirements: editChallengeForm.eligibleCategories.join(', '),
          requiredActions: parsedActions,
          rules: parsedRules,
          status: editChallengeForm.status,
        })
        .catch(() => null);

      await updateChallengeDetailsInFirestore(
        challengeId,
        {
          title: editChallengeForm.title.trim(),
          description: editChallengeForm.description,
          pointsReward: pts,
          startDate: startIso,
          eligibleCategories: editChallengeForm.eligibleCategories,
          eligibilityRequirements: editChallengeForm.eligibleCategories.join(', '),
          requiredActions: parsedActions,
          rules: parsedRules,
          status: editChallengeForm.status,
        },
        user,
        { isTopAdmin: user?.role === 'TOP_ADMIN' }
      );

      setFeedback({
        type: 'success',
        text: `Updated "${editChallengeForm.title.trim()}" (+${pts} pts). Applies to future submissions only; prior approved points stay preserved.`,
      });
      setEditingChallengeId(null);
      await refreshAdminChallenges();
      onChallengesUpdated?.();
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Failed to update challenge.' });
    } finally {
      setIsSavingChallengeEdit(false);
    }
  };

  if (!isAdmin) {
    return (
      <div className="py-12">
        <EmptyState
          icon={ShieldCheck}
          title="Administrative Access Restricted"
          description="You do not hold active ADMIN or TOP_ADMIN permissions to review member evidence. If you are the system owner, use the Owner Setup key to elevate your credentials."
        />
      </div>
    );
  }

  const activeChallenges = challengesList.filter((c) => !isChallengeExpired(c));
  const expiredChallenges = challengesList.filter((c) => isChallengeExpired(c));

  return (
    <div className="space-y-6 animate-fadeIn">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-[#2C1810]/10 pb-5">
        <div>
          <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-[#D4AF37] mb-1">
            <ShieldCheck className="w-4 h-4" />
            <span>Authorized Administrator Workspace</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-black text-[#2C1810] tracking-tight font-sans">
            {adminTab === 'reviews'
              ? 'Action Proof Reviews'
              : adminTab === 'health'
              ? 'System Health Summary'
              : 'Challenge Administration'}
          </h1>
          <p className="text-xs sm:text-sm text-[#795548] mt-1 max-w-2xl">
            {adminTab === 'reviews'
              ? 'Verify member submissions, inspect peer review consensus, and override outcomes when necessary. Challenge points remain locked to their configured reward.'
              : adminTab === 'health'
              ? 'High-level platform availability and sync readiness overview for active administrators.'
              : 'Create 7-day movement challenges, specify eligible membership categories, and renew past challenges.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start">
          {/* Sub-tab switcher */}
          <div className="flex items-center gap-1 p-1 rounded-xl bg-white border border-[#2C1810]/15">
            <button
              type="button"
              onClick={() => setAdminTab('reviews')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                adminTab === 'reviews'
                  ? 'bg-[#2C1810] text-[#D4AF37]'
                  : 'text-[#795548] hover:text-[#2C1810]'
              }`}
            >
              Proof Reviews
            </button>
            <button
              type="button"
              onClick={() => setAdminTab('challenges')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                adminTab === 'challenges'
                  ? 'bg-[#2C1810] text-[#D4AF37]'
                  : 'text-[#795548] hover:text-[#2C1810]'
              }`}
            >
              Challenges ({challengesList.length})
            </button>
            <button
              type="button"
              onClick={() => setAdminTab('health')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1 ${
                adminTab === 'health'
                  ? 'bg-[#2C1810] text-[#D4AF37]'
                  : 'text-[#795548] hover:text-[#2C1810]'
              }`}
            >
              <Activity className="w-3.5 h-3.5" />
              <span>System Health</span>
            </button>
          </div>
        </div>
      </div>

      {feedback && (
        <div
          className={`p-4 rounded-xl text-xs flex items-center gap-2.5 ${
            feedback.type === 'success'
              ? 'bg-emerald-50 border border-emerald-200 text-emerald-800'
              : 'bg-red-50 border border-red-200 text-red-700'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Admin Statistics Snapshot Bar (role-isolated userCache) */}
      {adminStatsSnapshot && (
        <div className="p-3.5 rounded-2xl bg-white border border-[#2C1810]/10 shadow-2xs flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <span className="font-extrabold text-[#2C1810]">
              Admin Snapshot:
            </span>
            <span className="text-[#5D4037]">
              <strong className="text-[#2C1810]">{adminStatsSnapshot.stats.pendingSubmissionsCount}</strong> Pending
            </span>
            <span className="text-[#5D4037]">
              <strong className="text-emerald-700">{adminStatsSnapshot.stats.approvedSubmissionsCount}</strong> Approved
            </span>
            <span className="text-[#5D4037]">
              <strong className="text-[#2C1810]">{adminStatsSnapshot.stats.totalVerifiedBagsAvoided}</strong> Bags Avoided
            </span>
            <span className="text-[#5D4037]">
              <strong className="text-[#2C1810]">{adminStatsSnapshot.stats.activeChallengesCount}</strong> Active Challenges
            </span>
          </div>
          <div className="flex items-center gap-2 text-[11px]">
            <span
              className={`px-2 py-0.5 rounded-full font-bold border ${
                adminStatsSnapshot.source === 'live' && adminStatsSnapshot.availability === 'fresh'
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-amber-50 text-amber-800 border-amber-200'
              }`}
            >
              {adminStatsSnapshot.source === 'live' ? 'Live' : `Cached (${adminStatsSnapshot.availability})`}
            </span>
            {adminStatsSnapshot.lastUpdatedAt && Date.parse(adminStatsSnapshot.lastUpdatedAt) > 0 && (
              <span className="text-[#8D6E63]">
                Updated {new Date(adminStatsSnapshot.lastUpdatedAt).toLocaleTimeString()}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Peer Review Reminder Card on Admin Dashboard (Strictly only when a challenge is in Peer Review mode) */}
      {challengesList.some((c) => c.peerReviewEnabled === true) &&
        (peerPendingSubmissionsCount > 0 ||
          peerHeldObligationCount > 0 ||
          pendingPeerReviewsCount > 0) && (
        <div className="p-4 rounded-2xl bg-[#FDFBF7] border border-[#D4AF37]/60 shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-[#D4AF37]/20 text-[#8b6508] flex items-center justify-center shrink-0">
              <Scale className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-xs sm:text-sm font-extrabold text-[#2C1810]">
                  Peer Review Reminder
                </h2>
                {pendingPeerReviewsCount > 0 && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-[#D4AF37] text-[#2C1810]">
                    {pendingPeerReviewsCount} waiting in queue
                  </span>
                )}
                {peerPendingSubmissionsCount > 0 && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-200">
                    {peerPendingSubmissionsCount} need peer votes (&lt;5)
                  </span>
                )}
                {peerHeldObligationCount > 0 && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-50 text-sky-800 border border-sky-200">
                    {peerHeldObligationCount} awaiting 5-review obligation
                  </span>
                )}
              </div>
              <p className="text-[11px] text-[#795548] mt-0.5">
                Peer-review challenge submissions need fellow participant reviews or administrative inspection/override to finalize points.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                setAdminTab('reviews');
                setFilter('PEER_REVIEW');
              }}
              className="px-3 py-1.5 rounded-xl bg-white border border-[#2C1810]/15 hover:border-[#D4AF37] text-xs font-bold text-[#2C1810] cursor-pointer transition-colors"
            >
              Inspect Peer Submissions
            </button>
            {onNavigateToPeerReview && (
              <button
                type="button"
                onClick={onNavigateToPeerReview}
                className="px-3.5 py-1.5 rounded-xl bg-[#2C1810] text-[#D4AF37] hover:bg-[#3E2723] text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <span>Open Peer Queue</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {adminTab === 'health' ? (
        <div className="space-y-4 rounded-2xl bg-white border border-[#2C1810]/10 p-6 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2C1810]/10 pb-4">
            <div>
              <h2 className="text-base font-extrabold text-[#2C1810]">
                Platform Service Readiness (Admin View)
              </h2>
              <p className="text-xs text-[#795548]">
                High-level availability summary. Detailed runtime diagnostics are restricted to Top Admin.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadSanitizedSystemHealth()}
              disabled={isLoadingHealth}
              className="px-3.5 py-1.5 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingHealth ? 'animate-spin' : ''}`} />
              <span>Check Health</span>
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="p-4 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/10">
              <span className="text-[11px] font-bold uppercase text-[#8D6E63] block">Overall Status</span>
              <span className="text-lg font-black text-[#2C1810] mt-1 block">
                {serverHealth?.overallStatus || sanitizedHealth?.overallStatus || 'HEALTHY'}
              </span>
            </div>
            <div className="p-4 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/10">
              <span className="text-[11px] font-bold uppercase text-[#8D6E63] block">Database Service</span>
              <span className="text-lg font-black text-[#2C1810] mt-1 block capitalize">
                {serverHealth?.services?.database ||
                  (sanitizedHealth?.quotaCircuitOpen ? 'degraded' : 'operational')}
              </span>
            </div>
            <div className="p-4 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/10">
              <span className="text-[11px] font-bold uppercase text-[#8D6E63] block">Connectivity</span>
              <span className="text-lg font-black text-[#2C1810] mt-1 block">
                {sanitizedHealth?.isOnline ?? true ? 'Online' : 'Offline Mode'}
              </span>
            </div>
            <div className="p-4 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/10">
              <span className="text-[11px] font-bold uppercase text-[#8D6E63] block">Queued Sync Ops</span>
              <span className="text-lg font-black text-[#2C1810] mt-1 block">
                {sanitizedHealth?.pendingQueueCount ?? 0}
              </span>
            </div>
          </div>

          {serverHealth?.services && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div className="p-3 rounded-xl bg-[#F7F4EE] border border-[#2C1810]/10">
                <span className="text-[#795548] font-semibold">API Gateway:</span>{' '}
                <strong className="text-[#2C1810] capitalize">{serverHealth.services.api}</strong>
              </div>
              <div className="p-3 rounded-xl bg-[#F7F4EE] border border-[#2C1810]/10">
                <span className="text-[#795548] font-semibold">Media Storage:</span>{' '}
                <strong className="text-[#2C1810] capitalize">{serverHealth.services.mediaStorage}</strong>
              </div>
              <div className="p-3 rounded-xl bg-[#F7F4EE] border border-[#2C1810]/10">
                <span className="text-[#795548] font-semibold">Push Delivery:</span>{' '}
                <strong className="text-[#2C1810] capitalize">{serverHealth.services.pushDelivery}</strong>
              </div>
            </div>
          )}

          {serverHealth?.notices && serverHealth.notices.length > 0 && (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-1">
              {serverHealth.notices.map((n, idx) => (
                <p key={idx}>• {n}</p>
              ))}
            </div>
          )}

          <p className="text-[11px] text-[#8D6E63]">
            Evaluated: {new Date(serverHealth?.checkedAt || sanitizedHealth?.lastEvaluatedAt || Date.now()).toLocaleString()}
            {sanitizedHealth?.lastSuccessfulSyncAt && (
              <span className="ml-2">
                • Last client sync: {new Date(sanitizedHealth.lastSuccessfulSyncAt).toLocaleString()}
              </span>
            )}
          </p>
        </div>
      ) : adminTab === 'reviews' ? (
        <div className="space-y-5">
          {/* Separated Submitter (6h/12h) & Reviewer (5-review / 6h wait) Monitoring */}
          <PeerReviewMonitoringPanel
            summary={monitoringSummary}
            activeFilter={filter}
            onSelectFilter={(fId) => setFilter(fId)}
            onInspectSubmission={(sub) =>
              handleOpenReview(sub, 'APPROVED', isChallengePeerReviewActive(sub))
            }
          />

          {/* Status & Monitoring Filter Controls */}
          <div className="space-y-2">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div className="flex flex-wrap items-center gap-1.5 p-1 rounded-xl bg-white border border-[#2C1810]/15">
                {(['PENDING', 'PEER_REVIEW', 'APPROVED', 'REJECTED', 'ALL'] as const).map((status) => (
                  <button
                    key={status}
                    onClick={() => setFilter(status)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                      filter === status
                        ? 'bg-[#2C1810] text-[#FDFBF7]'
                        : 'text-[#795548] hover:text-[#2C1810]'
                    }`}
                  >
                    {status === 'PEER_REVIEW' ? 'PEER REVIEW' : status}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void fetchSubmissions(true)}
                className="px-3 py-1.5 rounded-xl bg-white border border-[#2C1810]/15 text-xs font-bold text-[#2C1810] flex items-center gap-1.5 cursor-pointer hover:bg-[#FDFBF7]"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                <span>Refresh Queue</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'UNREVIEWED', label: 'Unreviewed' },
                  { id: 'PARTIAL', label: 'Partially Reviewed' },
                  { id: 'FULLY_REVIEWED', label: 'Fully Reviewed' },
                  { id: '6H_NO_REVIEW', label: SIX_HOUR_NO_REVIEW_LABEL },
                  { id: '12H_INSUFFICIENT', label: TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL },
                  { id: 'AWAITING_RELEASE', label: 'Points Awaiting Release' },
                  { id: 'ESCALATION', label: 'All Escalations' },
                  { id: 'INTEGRITY', label: 'Integrity Alerts' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setFilter(m.id)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-all cursor-pointer ${
                    filter === m.id
                      ? 'bg-[#40281d] text-[#e2a72e] border-[#40281d]'
                      : 'bg-white text-[#5D4037] border-[#2C1810]/15 hover:border-[#D4AF37]'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          {/* Review / Override Drawer */}
          {selectedSubmission && (
            <div className="rounded-2xl p-6 bg-[#FDFBF7] border-2 border-[#D4AF37] shadow-lg space-y-4">
              <div className="flex items-center justify-between border-b border-[#2C1810]/10 pb-3">
                <div>
                  <span className="text-xs font-bold text-[#8D6E63] uppercase flex items-center gap-2">
                    <span>
                      {isOverrideMode ? 'Administrative Override' : 'Reviewing Submission'} #
                      {selectedSubmission.id.substring(0, 8)}
                    </span>
                    {selectedSubmission.submissionCategory === 'CHALLENGE' ||
                    selectedSubmission.challengeId ? (
                      <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px] font-bold">
                        Challenge: {selectedSubmission.challengeTitle || 'Campaign'}
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full bg-stone-100 text-stone-700 text-[10px] font-bold">
                        Personal Action
                      </span>
                    )}
                  </span>
                  <h3 className="text-base font-bold text-[#2C1810] mt-0.5">
                    Submitter: {selectedSubmission.userName} ({selectedSubmission.userEmail})
                  </h3>
                </div>
                <button
                  onClick={() => setSelectedSubmission(null)}
                  className="text-xs font-bold text-[#795548] hover:text-[#2C1810] cursor-pointer"
                >
                  Cancel
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="space-y-3">
                  <div>
                    <p className="text-xs font-bold text-[#2C1810] uppercase mb-1">
                      Description Provided:
                    </p>
                    <p className="text-xs text-[#5D4037] bg-white p-3 rounded-xl border border-[#2C1810]/10 leading-relaxed">
                      {selectedSubmission.description}
                    </p>
                  </div>

                  {/* Peer Review Breakdown, Integrity Notice & Edit History Inspector */}
                  {selectedSubmission.integrityFlag?.matchFound && (
                    <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-1">
                      <strong className="flex items-center gap-1.5">
                        <AlertCircle className="w-3.5 h-3.5 text-amber-700" />
                        <span>Evidence Integrity Alert ({selectedSubmission.integrityFlag.similarityPercent || 95}% match)</span>
                      </strong>
                      <p className="text-[11px]">{selectedSubmission.integrityFlag.message}</p>
                    </div>
                  )}

                  {selectedSubmission.peerReviewEnabled && (
                    <div className="p-3.5 rounded-xl bg-white border border-[#2C1810]/15 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-[#2C1810] flex items-center gap-1.5">
                          <Scale className="w-3.5 h-3.5 text-[#D4AF37]" />
                          <span>Peer Review Record</span>
                        </span>
                        <span className="text-[11px] font-bold text-[#795548]">
                          {selectedSubmission.peerReviewCompletedCount || 0} vote(s)
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-2 text-center text-[11px]">
                        <div className="p-1.5 rounded-lg bg-emerald-50 text-emerald-800 font-bold">
                          {selectedSubmission.peerReviewApprovalCount || 0} Approve
                        </div>
                        <div className="p-1.5 rounded-lg bg-rose-50 text-rose-800 font-bold">
                          {selectedSubmission.peerReviewRejectionCount || 0} Reject
                        </div>
                        <div className="p-1.5 rounded-lg bg-amber-50 text-amber-900 font-bold">
                          {selectedSubmission.calculatedPeerPoints ?? 'Pending'} pts
                        </div>
                      </div>
                      {(selectedSubmission.peerReviewVotes || []).length > 0 && (
                        <div className="space-y-1 max-h-32 overflow-y-auto pt-1 border-t border-[#2C1810]/10">
                          {(selectedSubmission.peerReviewVotes || []).map((v) => (
                            <div
                              key={v.id}
                              className="text-[11px] flex items-center justify-between gap-2 text-[#5D4037]"
                            >
                              <span className="truncate font-medium">
                                {v.reviewerName || v.reviewerId}
                                {v.comment ? ` — "${v.comment}"` : ''}
                              </span>
                              <span
                                className={`font-bold shrink-0 ${
                                  v.decision === 'APPROVE' ? 'text-emerald-700' : 'text-rose-700'
                                }`}
                              >
                                {v.decision}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {selectedSubmission.editHistory && selectedSubmission.editHistory.length > 0 && (
                    <div className="p-3 rounded-xl bg-white border border-[#2C1810]/15 space-y-1.5">
                      <span className="text-[11px] font-bold uppercase text-[#5D4037] block">
                        Submission Edit History ({selectedSubmission.editHistory.length})
                      </span>
                      <div className="space-y-1 max-h-28 overflow-y-auto">
                        {selectedSubmission.editHistory.map((eh, idx) => (
                          <div key={idx} className="text-[11px] text-[#5D4037] p-1.5 rounded-lg bg-[#FDFBF7] border border-[#2C1810]/10">
                            <strong>{new Date(eh.editedAt).toLocaleString()}</strong> — Prior status: {eh.previousStatus} ({eh.previousPoints || 0} pts, {eh.resetReviewsCount || 0} reviews reset)
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {(selectedSubmission.proofImageUrl ||
                    selectedSubmission.evidenceUrl ||
                    selectedSubmission.videoUrl) &&
                    (() => {
                      const isSelectedSubVideo =
                        selectedSubmission.mediaType === 'video' ||
                        !!selectedSubmission.videoUrl ||
                        (selectedSubmission.evidenceUrl &&
                          selectedSubmission.evidenceUrl.startsWith('data:video/')) ||
                        /\.(mp4|webm|mov)($|\?)/i.test(selectedSubmission.evidenceUrl || '');

                      return (
                        <div>
                          <div className="flex items-center justify-between mb-1">
                            <p className="text-xs font-bold text-[#2C1810] uppercase">
                              Evidence {isSelectedSubVideo ? 'Video Clip:' : 'Photo:'}
                            </p>
                          </div>

                          {isSelectedSubVideo ? (
                            <div className="relative group rounded-xl overflow-hidden border border-[#2C1810]/15 max-h-60 bg-black">
                              <video
                                src={selectedSubmission.videoUrl || selectedSubmission.evidenceUrl}
                                controls
                                playsInline
                                className="w-full h-60 object-contain"
                              />
                              <button
                                type="button"
                                onClick={() => setModalImageSubmission(selectedSubmission)}
                                className="absolute bottom-2 right-2 px-2.5 py-1 rounded-lg bg-black/75 hover:bg-black text-white text-[11px] font-bold flex items-center gap-1 backdrop-blur-xs cursor-pointer shadow-md"
                              >
                                <ExternalLink className="w-3 h-3" />
                                <span>Pop Up Video</span>
                              </button>
                            </div>
                          ) : (
                            <div className="relative group rounded-xl overflow-hidden border border-[#2C1810]/15 max-h-60 bg-black/5">
                              {imageLoadError ? (
                                <div className="p-6 text-center space-y-2 bg-rose-50/70 border border-rose-200 rounded-xl">
                                  <AlertCircle className="w-6 h-6 text-rose-600 mx-auto" />
                                  <p className="text-xs font-bold text-rose-800">
                                    Unable to load proof image
                                  </p>
                                  <button
                                    type="button"
                                    onClick={() => setModalImageSubmission(selectedSubmission)}
                                    className="inline-flex items-center gap-1 text-xs text-rose-700 underline font-semibold mt-1 hover:text-rose-900 cursor-pointer"
                                  >
                                    <ExternalLink className="w-3.5 h-3.5" />
                                    <span>Try Opening In Viewer</span>
                                  </button>
                                </div>
                              ) : (
                                <>
                                  <img
                                    src={
                                      selectedSubmission.proofImageUrl ||
                                      selectedSubmission.evidenceUrl
                                    }
                                    alt="Submitted Proof"
                                    loading="lazy"
                                    decoding="async"
                                    onError={() => setImageLoadError(true)}
                                    onClick={() => setModalImageSubmission(selectedSubmission)}
                                    className="w-full h-60 object-cover cursor-zoom-in transition-transform duration-200 hover:scale-102"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => setModalImageSubmission(selectedSubmission)}
                                    className="absolute bottom-2 right-2 px-2.5 py-1 rounded-lg bg-black/75 hover:bg-black text-white text-[11px] font-bold flex items-center gap-1 backdrop-blur-xs cursor-pointer shadow-md"
                                  >
                                    <ExternalLink className="w-3 h-3" />
                                    <span>Pop Up Photo</span>
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                </div>

                <form onSubmit={handleProcessReview} className="space-y-3">
                  <div>
                    <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                      {isOverrideMode ? 'Administrative Override Decision' : 'Review Decision'}
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setReviewStatus('APPROVED')}
                        className={`py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 border transition-all cursor-pointer ${
                          reviewStatus === 'APPROVED'
                            ? 'bg-emerald-700 text-white border-emerald-800 shadow-xs'
                            : 'bg-white text-emerald-800 border-emerald-200'
                        }`}
                      >
                        <CheckCircle className="w-4 h-4" />
                        <span>Approve Proof</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setReviewStatus('REJECTED')}
                        className={`py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 border transition-all cursor-pointer ${
                          reviewStatus === 'REJECTED'
                            ? 'bg-rose-700 text-white border-rose-800 shadow-xs'
                            : 'bg-white text-rose-800 border-rose-200'
                        }`}
                      >
                        <XCircle className="w-4 h-4" />
                        <span>Reject Proof</span>
                      </button>
                    </div>
                  </div>

                  {/* Feature 4: Fixed Points Integrity — Points locked (never manually editable in review UI) */}
                  <div className="p-3 rounded-xl bg-white border border-[#2C1810]/15 text-xs space-y-1">
                    <div className="flex items-center justify-between font-bold text-[#2C1810]">
                      <span>
                        {selectedSubmission.submissionCategory === 'CHALLENGE' ||
                        selectedSubmission.challengeId
                          ? 'Fixed Challenge Points Allocation:'
                          : 'Standard Personal Post Allocation:'}
                      </span>
                      <span className="text-[#8b6508]">
                        {reviewStatus === 'APPROVED'
                          ? `+${getFixedSubmissionPoints(selectedSubmission)} pts (Locked)`
                          : '0 pts (Reverses credited points if previously approved)'}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#795548]">
                      Points integrity is enforced automatically. Rejecting a previously approved submission reverses its exact credited points without duplication.
                    </p>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                      {isOverrideMode ? 'Override Justification Note (Required)' : 'Review Note / Feedback to Submitter'}
                    </label>
                    <textarea
                      rows={3}
                      required={reviewStatus === 'REJECTED' || isOverrideMode}
                      value={reviewNote}
                      onChange={(e) => setReviewNote(e.target.value)}
                      placeholder={
                        isOverrideMode
                          ? 'Required explanation for overriding peer consensus...'
                          : reviewStatus === 'REJECTED'
                          ? 'Explain why this submission was rejected...'
                          : 'Optional verification note...'
                      }
                      className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810] focus:ring-2 focus:ring-[#D4AF37] resize-none"
                    />
                  </div>

                  <div className="pt-2 flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedSubmission(null)}
                      className="px-4 py-2 rounded-xl text-xs font-bold text-[#795548] hover:bg-[#2C1810]/5 cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={isSubmitting}
                      className="px-5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] disabled:opacity-50 transition-all cursor-pointer flex items-center gap-1.5"
                    >
                      <ShieldCheck className="w-4 h-4" />
                      <span>
                        {isSubmitting
                          ? 'Recording Decision...'
                          : isOverrideMode
                          ? 'Commit Admin Override'
                          : 'Commit Review Decision'}
                      </span>
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}

          {/* Submissions List */}
          {isLoading ? (
            <div className="py-12 text-center text-xs text-[#8D6E63]">Loading submissions...</div>
          ) : submissions.length === 0 ? (
            <EmptyState
              icon={Clock}
              title={
                filter === 'PENDING'
                  ? 'No Proof Submissions Awaiting Review'
                  : `No ${filter.toLowerCase()} submissions in records`
              }
              description="When movement participants log their reusable bag actions with photo evidence, they appear in this authorized queue for review."
            />
          ) : (
            <div className="space-y-4">
              {submissions.map((sub) => {
                const fixedPts = getFixedSubmissionPoints(sub);
                const isChallengeSub =
                  sub.submissionCategory === 'CHALLENGE' || Boolean(sub.challengeId);
                const mon = classifySubmissionMonitoringState(sub, serverNowTick);
                return (
                  <div
                    key={sub.id}
                    className="p-5 rounded-2xl bg-white border border-[#2C1810]/10 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4"
                  >
                    <div className="space-y-1.5 flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-black text-[#2C1810]">
                          {sub.userName || 'Movement Member'}
                        </span>
                        <span className="text-[11px] text-[#8D6E63]">({sub.userEmail})</span>
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                            sub.status === 'APPROVED'
                              ? 'bg-emerald-100 text-emerald-800'
                              : sub.status === 'REJECTED'
                              ? 'bg-rose-100 text-rose-800'
                              : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {sub.status}
                        </span>
                        {isChallengeSub ? (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-900 border border-amber-200">
                            Challenge • {fixedPts} pts fixed
                          </span>
                        ) : (
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-stone-100 text-stone-700">
                            Personal • {fixedPts} pts
                          </span>
                        )}
                        {isChallengePeerReviewActive(sub) ? (
                          <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-50 text-sky-800 border border-sky-200">
                            <Scale className="w-2.5 h-2.5" />
                            <span>
                              Peer Review ({sub.peerReviewCompletedCount || 0}/5
                              {sub.peerReviewStatus === 'OVERRIDDEN' ? ' • Overridden' : ''})
                            </span>
                          </span>
                        ) : !isChallengeSub && (sub.peerReviewCompletedCount || 0) > 0 ? (
                          <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-50 text-sky-800 border border-sky-200">
                            <Scale className="w-2.5 h-2.5" />
                            <span>Peer Reviewed ({sub.peerReviewCompletedCount || 0}/1)</span>
                          </span>
                        ) : null}
                        {mon.isTwelveHourInsufficientReviews && (
                          <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border bg-rose-100 text-rose-800 border-rose-300">
                            <Clock className="w-2.5 h-2.5" />
                            <span>{TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL} ({mon.elapsedLabel})</span>
                          </span>
                        )}
                        {mon.isSixHourNoReview && (
                          <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border bg-amber-100 text-amber-900 border-amber-300">
                            <Clock className="w-2.5 h-2.5" />
                            <span>{SIX_HOUR_NO_REVIEW_LABEL} ({mon.elapsedLabel})</span>
                          </span>
                        )}
                        {!mon.isSixHourNoReview &&
                          !mon.isTwelveHourInsufficientReviews &&
                          mon.escalation !== 'NONE' && (
                            <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border bg-amber-50 text-amber-900 border-amber-300">
                              <Clock className="w-2.5 h-2.5" />
                              <span>{mon.escalationLabel || `Late 6h`} ({mon.elapsedLabel})</span>
                            </span>
                          )}
                        {mon.pointsAwardingStatus === 'POINTS_AWAITING_RELEASE' && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-50 text-sky-800 border border-sky-200">
                            Points Awaiting Release
                          </span>
                        )}
                        {mon.hasIntegrityFlag && (
                          <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-50 text-rose-800 border border-rose-200">
                            <AlertCircle className="w-2.5 h-2.5" />
                            <span>Integrity Match ({sub.integrityFlag?.similarityPercent || 95}%)</span>
                          </span>
                        )}
                        {(sub.editCount || 0) > 0 && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-stone-100 text-stone-700 border border-stone-200">
                            Edited {sub.editCount}x
                          </span>
                        )}
                        {sub.status === 'REJECTED' && (sub.deductedPoints || 0) > 0 && (
                          <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200">
                            <RotateCcw className="w-2.5 h-2.5" />
                            <span>Reversed (-{sub.deductedPoints} pts)</span>
                          </span>
                        )}
                      </div>

                      <p className="text-xs text-[#5D4037] leading-relaxed">
                        <strong className="text-[#2C1810]">
                          {sub.actionType.replace(/_/g, ' ')}:{' '}
                        </strong>
                        {sub.description}
                      </p>

                      <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#8D6E63] pt-1">
                        <span>Submitted: {new Date(sub.submittedAt).toLocaleDateString()}</span>
                        {(sub.proofImageUrl || sub.evidenceUrl || sub.videoUrl) &&
                          (() => {
                            const isSubVideo =
                              sub.mediaType === 'video' ||
                              !!sub.videoUrl ||
                              (sub.evidenceUrl && sub.evidenceUrl.startsWith('data:video/')) ||
                              /\.(mp4|webm|mov)($|\?)/i.test(sub.evidenceUrl || '');

                            return (
                              <button
                                type="button"
                                onClick={() => setModalImageSubmission(sub)}
                                className="inline-flex items-center gap-1 font-semibold text-[#2C1810] underline hover:text-[#8D6E63] cursor-pointer"
                              >
                                {isSubVideo ? (
                                  <Film className="w-3.5 h-3.5 text-[#D4AF37]" />
                                ) : (
                                  <ExternalLink className="w-3 h-3 text-[#D4AF37]" />
                                )}
                                <span>Inspect Evidence {isSubVideo ? 'Video' : 'Image'}</span>
                              </button>
                            );
                          })()}
                        {sub.pointsAwarded !== undefined && (
                          <span className="font-bold text-[#D4AF37]">
                            Awarded: +{sub.pointsAwarded} pts
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Action Buttons */}
                    <div className="flex items-center gap-2 flex-shrink-0 flex-wrap">
                      {isOwnSubmission(sub) ? (
                        <span className="px-3 py-1.5 rounded-xl bg-stone-100 border border-stone-200 text-[11px] font-bold text-[#795548]">
                          Your Submission — Requires another Admin or Peer Review
                        </span>
                      ) : isChallengePeerReviewActive(sub) ? (
                        <button
                          onClick={() =>
                            handleOpenReview(
                              sub,
                              sub.status === 'REJECTED' ? 'APPROVED' : 'APPROVED',
                              true
                            )
                          }
                          className="px-3.5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] transition-all flex items-center gap-1.5 cursor-pointer shadow-xs"
                        >
                          <Scale className="w-3.5 h-3.5" />
                          <span>Inspect / Override</span>
                        </button>
                      ) : sub.status === 'PENDING' ? (
                        <>
                          <button
                            onClick={() => handleOpenReview(sub, 'APPROVED', false)}
                            className="px-3.5 py-2 rounded-xl bg-emerald-700 text-white text-xs font-bold hover:bg-emerald-800 transition-all flex items-center gap-1.5 cursor-pointer shadow-xs"
                          >
                            <CheckCircle className="w-3.5 h-3.5" />
                            <span>Approve (+{fixedPts})</span>
                          </button>
                          <button
                            onClick={() => handleOpenReview(sub, 'REJECTED', false)}
                            className="px-3.5 py-2 rounded-xl bg-rose-700 text-white text-xs font-bold hover:bg-rose-800 transition-all flex items-center gap-1.5 cursor-pointer shadow-xs"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            <span>Reject</span>
                          </button>
                        </>
                      ) : (
                        <button
                          onClick={() =>
                            handleOpenReview(
                              sub,
                              sub.status === 'APPROVED' ? 'REJECTED' : 'APPROVED',
                              false
                            )
                          }
                          className="px-3 py-1.5 rounded-lg border border-[#2C1810]/20 text-xs font-medium text-[#5D4037] hover:bg-[#2C1810]/5 cursor-pointer"
                        >
                          Re-evaluate
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        /* Challenges Management Tab for Regular Admins (Strictly NO Peer Review Activation Toggle!) */
        <div className="space-y-6">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div>
              <h2 className="text-lg font-bold text-[#2C1810]">
                7-Day Movement Challenges ({challengesList.length})
              </h2>
              <p className="text-xs text-[#795548]">
                Every challenge runs automatically for 7 days from its start date. Expired challenges remain preserved below and can be renewed anytime.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowChallengeForm(!showChallengeForm)}
              className="px-4 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] transition-all border border-[#D4AF37]/50 flex items-center gap-1.5 cursor-pointer"
            >
              <PlusCircle className="w-4 h-4" />
              <span>{showChallengeForm ? 'Cancel Form' : 'Create 7-Day Challenge'}</span>
            </button>
          </div>

          {showChallengeForm && (
            <form
              onSubmit={handleCreateChallenge}
              className="p-6 rounded-2xl bg-[#FDFBF7] border border-[#D4AF37]/50 space-y-4"
            >
              <h3 className="text-sm font-bold text-[#2C1810] uppercase">
                Launch New 7-Day Challenge
              </h3>

              <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <div className="md:col-span-2">
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">
                    Challenge Title
                  </label>
                  <input
                    type="text"
                    required
                    value={challengeTitle}
                    onChange={(e) => setChallengeTitle(e.target.value)}
                    placeholder="e.g. Campus Plastic-Free Week"
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">
                    Fixed Points Reward
                  </label>
                  <input
                    type="number"
                    required
                    min={1}
                    value={challengePoints}
                    onChange={(e) => setChallengePoints(parseInt(e.target.value, 10) || 15)}
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">
                    Start Date (7-Day Auto Window)
                  </label>
                  <input
                    type="date"
                    required
                    value={challengeStartDate}
                    onChange={(e) => setChallengeStartDate(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
              </div>

              {/* Feature 1: Challenge Eligibility Multi-Select */}
              <div className="p-3.5 rounded-xl bg-white border border-[#2C1810]/15 space-y-2">
                <label className="block text-xs font-bold text-[#2C1810] uppercase">
                  Challenge Eligibility (Who Can Participate)
                </label>
                <div className="flex flex-wrap gap-2">
                  {MEMBERSHIP_CATEGORIES.map((category) => {
                    const selected = eligibleCategories.includes(category);
                    return (
                      <button
                        key={category}
                        type="button"
                        onClick={() => toggleCategorySelection(category)}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                          selected
                            ? 'bg-[#2C1810] text-[#D4AF37] border-[#2C1810]'
                            : 'bg-[#FDFBF7] text-[#5D4037] border-[#2C1810]/15'
                        }`}
                      >
                        {selected ? '✓ ' : ''}
                        {category}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Feature 6: Formatted Description */}
              <div>
                <label className="block text-xs font-bold text-[#2C1810] mb-1">
                  Description (Paragraphs, Headings, Bullets &amp; Numbered Lists Preserved)
                </label>
                <textarea
                  rows={5}
                  required
                  value={challengeDescription}
                  onChange={(e) => setChallengeDescription(e.target.value)}
                  placeholder={'# Challenge Overview\n\nExplain goals, steps:\n1. Carry reusable bags\n2. Capture clear photo proof'}
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">
                    Required Actions (One per line)
                  </label>
                  <textarea
                    rows={3}
                    value={requiredActionsText}
                    onChange={(e) => setRequiredActionsText(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-[#2C1810] mb-1">
                    Challenge Rules (One per line)
                  </label>
                  <textarea
                    rows={3}
                    value={rulesText}
                    onChange={(e) => setRulesText(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowChallengeForm(false)}
                  className="px-4 py-2 rounded-xl text-xs font-bold text-[#795548] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingChallenge}
                  className="px-5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold border border-[#D4AF37]/50 cursor-pointer disabled:opacity-50"
                >
                  {isSavingChallenge ? 'Publishing...' : 'Publish 7-Day Challenge'}
                </button>
              </div>
            </form>
          )}

          {/* Active & Upcoming Challenges */}
          <div className="space-y-3">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[#2C1810]">
              Active &amp; Upcoming Challenges ({activeChallenges.length})
            </h3>
            {activeChallenges.length === 0 ? (
              <EmptyState
                icon={Award}
                title="No Active Challenges"
                description="Publish a 7-day challenge or renew an expired challenge from your preserved history below."
              />
            ) : (
              activeChallenges.map((c) => {
                const isMasterScope = isAnyMasterScopeChallenge(c);
                const isHostedChild = isMasterHostedChildChallenge(c);
                const isEditing = editingChallengeId === c.id;
                return (
                  <div
                    key={c.id}
                    className="p-4 rounded-xl bg-white border border-[#2C1810]/10 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-bold text-[#2C1810]">{c.title}</span>
                        {isMasterScope && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#2C1810] text-[#D4AF37]">
                            {isHostedChild ? `MASTER EVENT • ${c.masterChallengeTitle || 'HOSTED'}` : 'MASTER CHALLENGE'}
                          </span>
                        )}
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                          {getChallengeRemainingLabel(c)}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-[#8b6508]">
                          +{c.pointsReward} pts / trip
                        </span>
                        {!isMasterScope ? (
                          <button
                            type="button"
                            onClick={() => handleOpenEditStandardChallenge(c)}
                            className="px-2.5 py-1 rounded-lg bg-[#FDFBF7] border border-[#2C1810]/15 text-[11px] font-bold text-[#2C1810] hover:bg-stone-100 flex items-center gap-1 cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                            <span>{isEditing ? 'Close' : 'Edit'}</span>
                          </button>
                        ) : (
                          <span className="text-[10px] font-semibold text-[#8D6E63]">
                            Top Admin Managed
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="text-[11px] text-[#795548]">
                      Eligible:{' '}
                      <strong>
                        {formatEligibleCategoriesLabel(c.eligibleCategories, c.eligibilityRequirements)}
                      </strong>
                    </div>
                    <FormattedDescription text={c.description} />

                    {isEditing && !isMasterScope && (
                      <div className="mt-3 p-4 rounded-xl bg-[#FDFBF7] border border-[#D4AF37]/50 space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-bold text-[#2C1810]">
                            Edit Standard Challenge
                          </span>
                          <span className="text-[10px] text-[#795548]">
                            Point changes apply to future submissions only; prior approved awards remain unchanged.
                          </span>
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                          <div>
                            <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                              Challenge Title
                            </label>
                            <input
                              type="text"
                              value={editChallengeForm.title}
                              onChange={(e) =>
                                setEditChallengeForm((f) => ({ ...f, title: e.target.value }))
                              }
                              className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                              Points per Qualifying Trip
                            </label>
                            <input
                              type="number"
                              min={1}
                              max={5000}
                              value={editChallengeForm.pointsReward}
                              onChange={(e) =>
                                setEditChallengeForm((f) => ({
                                  ...f,
                                  pointsReward: parseInt(e.target.value, 10) || 1,
                                }))
                              }
                              className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                              Start Date (7-Day Window)
                            </label>
                            <input
                              type="date"
                              value={editChallengeForm.startDate}
                              onChange={(e) =>
                                setEditChallengeForm((f) => ({ ...f, startDate: e.target.value }))
                              }
                              className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                            />
                          </div>
                        </div>

                        <div>
                          <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                            Eligible Categories
                          </label>
                          <div className="flex flex-wrap gap-2">
                            {MEMBERSHIP_CATEGORIES.map((category) => {
                              const selected = editChallengeForm.eligibleCategories.includes(category);
                              return (
                                <button
                                  key={category}
                                  type="button"
                                  onClick={() => {
                                    setEditChallengeForm((f) => {
                                      const exists = f.eligibleCategories.includes(category);
                                      const next = exists
                                        ? f.eligibleCategories.filter((c2) => c2 !== category)
                                        : [...f.eligibleCategories, category];
                                      return {
                                        ...f,
                                        eligibleCategories: next.length > 0 ? next : [category],
                                      };
                                    });
                                  }}
                                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border cursor-pointer ${
                                    selected
                                      ? 'bg-[#2C1810] text-[#D4AF37] border-[#2C1810]'
                                      : 'bg-white text-[#5D4037] border-[#2C1810]/15'
                                  }`}
                                >
                                  {selected ? '✓ ' : ''}
                                  {category}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <div>
                          <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                            Description (Paragraphs, Headings &amp; Lists Preserved)
                          </label>
                          <textarea
                            rows={4}
                            value={editChallengeForm.description}
                            onChange={(e) =>
                              setEditChallengeForm((f) => ({ ...f, description: e.target.value }))
                            }
                            className="w-full px-3 py-2 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                          />
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          <div>
                            <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                              Required Actions (One per line)
                            </label>
                            <textarea
                              rows={2}
                              value={editChallengeForm.requiredActionsText}
                              onChange={(e) =>
                                setEditChallengeForm((f) => ({
                                  ...f,
                                  requiredActionsText: e.target.value,
                                }))
                              }
                              className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-bold text-[#2C1810] mb-1">
                              Challenge Rules (One per line)
                            </label>
                            <textarea
                              rows={2}
                              value={editChallengeForm.rulesText}
                              onChange={(e) =>
                                setEditChallengeForm((f) => ({ ...f, rulesText: e.target.value }))
                              }
                              className="w-full px-3 py-1.5 rounded-lg bg-white border border-[#2C1810]/20 text-xs text-[#2C1810]"
                            />
                          </div>
                        </div>

                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setEditingChallengeId(null)}
                            className="px-3 py-1.5 rounded-lg text-xs font-bold text-[#795548] cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={isSavingChallengeEdit}
                            onClick={() => handleSaveStandardChallengeEdit(c.id)}
                            className="px-4 py-1.5 rounded-lg bg-[#2C1810] text-[#D4AF37] text-xs font-bold cursor-pointer disabled:opacity-50"
                          >
                            {isSavingChallengeEdit ? 'Saving...' : 'Save Changes'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Feature 5: Preserved Expired Challenges History + Renew Button */}
          <div className="space-y-3 pt-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[#795548]">
              Expired Challenges History — Preserved ({expiredChallenges.length})
            </h3>
            {expiredChallenges.length === 0 ? (
              <p className="text-xs text-[#8D6E63] p-4 rounded-xl bg-white border border-[#2C1810]/10">
                No expired challenges in history yet. Challenges move here automatically after 7 days without losing submission records.
              </p>
            ) : (
              expiredChallenges.map((c) => (
                <div
                  key={c.id}
                  className="p-4 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-bold text-[#2C1810]">{c.title}</span>
                      {isAnyMasterScopeChallenge(c) && (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#2C1810] text-[#D4AF37]">
                          {isMasterHostedChildChallenge(c) ? 'MASTER EVENT' : 'MASTER CHALLENGE'}
                        </span>
                      )}
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-stone-200 text-stone-700">
                        EXPIRED
                      </span>
                      <span className="text-[10px] font-bold text-[#8b6508]">
                        +{c.pointsReward} pts
                      </span>
                    </div>
                    <p className="text-[11px] text-[#795548]">
                      Eligible: {formatEligibleCategoriesLabel(c.eligibleCategories, c.eligibilityRequirements)} • Ended {new Date(c.endDate).toLocaleDateString()}
                    </p>
                  </div>
                  {isAnyMasterScopeChallenge(c) ? (
                    <span className="px-3 py-1.5 rounded-xl bg-stone-100 border border-[#2C1810]/10 text-[11px] font-bold text-[#5D4037] shrink-0">
                      Top Admin Schedule
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={renewingChallengeId === c.id}
                      onClick={() => handleRenewChallenge(c)}
                      className="px-3.5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold hover:bg-[#3E2723] flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shrink-0"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${renewingChallengeId === c.id ? 'animate-spin' : ''}`}
                      />
                      <span>{renewingChallengeId === c.id ? 'Renewing...' : 'Renew (7 Days)'}</span>
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* Media Modal Lightbox Popup */}
      {modalImageSubmission && (
        <ImageModal
          isOpen={!!modalImageSubmission}
          onClose={() => setModalImageSubmission(null)}
          imageUrl={modalImageSubmission.proofImageUrl || modalImageSubmission.evidenceUrl || ''}
          videoUrl={modalImageSubmission.videoUrl}
          mediaType={modalImageSubmission.mediaType}
          title={`Review Evidence - ${modalImageSubmission.actionType.replace(/_/g, ' ')}`}
          submitterName={modalImageSubmission.userName}
          submitterEmail={modalImageSubmission.userEmail}
          submittedAt={modalImageSubmission.submittedAt}
          actionType={modalImageSubmission.actionType}
          cloudinaryPublicId={modalImageSubmission.cloudinaryPublicId}
          status={modalImageSubmission.status}
        />
      )}
    </div>
  );
};
