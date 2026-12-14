import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Challenge,
  MasterChallengeRegistration,
  MasterGroupScoreboardEntry,
  PeerReviewDecision,
  PeerReviewQueueItem,
  ProofSubmission,
} from '../types';
import { useAuth } from '../services/auth/AuthContext';
import { api } from '../services/api';
import {
  fetchMyMasterChallengeRegistrationsFromFirestore,
  fetchPeerReviewQueueFromFirestore,
  submitPeerReviewInFirestore,
} from '../services/firebase/firestoreService';
import { EmptyState } from '../components/EmptyState';
import { FormattedDescription } from '../components/FormattedDescription';
import { ImageModal } from '../components/ImageModal';
import { StartChallengeNoticeModal } from '../components/StartChallengeNoticeModal';
import { AchievementCardModal } from '../components/AchievementCardModal';
import { UserAvatar } from '../components/UserAvatar';
import {
  INELIGIBLE_CHALLENGE_MESSAGE,
  isChallengeActive,
  isChallengeUpcoming,
  isChallengeExpiringSoon,
  getChallengeRemainingLabel,
  getChallengeStartMs,
  getChallengeExpirationMs,
  isMasterChallenge,
  isMasterHostedChildChallenge,
  isAnyMasterScopeChallenge,
  getMasterContainerId,
  canParticipateOrSubmitChallenge,
  isUserEligibleForChallenge,
  formatEligibleCategoriesLabel,
  getChallengeButtonState,
} from '../utils/challengeUtils';
import { sortAndRankMasterGroupScoreboard } from '../utils/rankingUtils';
import { getDailyEnvironmentalFact } from '../utils/environmentalEducation';
import {
  computeReviewerAvailabilityWaitInfo,
  getSubmissionAnchorTimestampMs,
  getTrustedNowMs,
  ReviewerAvailabilityWaitInfo,
  syncServerClockOffset,
} from '../utils/peerReviewUtils';
import {
  Award,
  CheckCircle,
  HelpCircle,
  Clock,
  ArrowRight,
  PlusCircle,
  AlertCircle,
  Scale,
  ThumbsUp,
  ThumbsDown,
  Image as ImageIcon,
  Film,
  CheckCircle2,
  Lock,
  Leaf,
  Share2,
  KeyRound,
  ShieldCheck,
  WifiOff,
  Users,
} from 'lucide-react';
import { readSafeJson, writeSafeJson } from '../services/firebase/safeStorage';
import {
  getCachedCategory,
  isDeviceOnline,
  markCategoryStale,
  setCachedCategory,
  shouldFetchCategory,
  subscribeSyncStatus,
} from '../services/localFirst';

interface ChallengePageProps {
  challenges?: Challenge[];
  userSubmissions?: ProofSubmission[];
  masterRegistrations?: MasterChallengeRegistration[];
  masterGroupScoreboards?: Record<string, MasterGroupScoreboardEntry[]>;
  isDataUnavailable?: boolean;
  isActive?: boolean;
  focusedChallengeId?: string | null;
  onClearFocusedChallenge?: () => void;
  onNavigateToProof: () => void;
  onSelectChallengeForProof?: (challengeId: string) => void;
  onNavigateToTopAdmin?: () => void;
  onChallengeDataUpdated?: () => void;
  onMasterRegistrationAdded?: (reg: MasterChallengeRegistration) => void;
  focusPeerReview?: boolean;
  onClearFocusPeerReview?: () => void;
}

const FALLBACK_CHECK_COOLDOWN_MS = 15 * 60 * 1000;
const lastFallbackCheckByUid = new Map<string, number>();

function getLastFallbackCheckMs(uid: string): number {
  const mem = lastFallbackCheckByUid.get(uid) || 0;
  const saved = readSafeJson<{ checkedAt?: number }>(`areuse_fallback_check_v1_${uid}`);
  const disk = typeof saved?.checkedAt === 'number' ? saved.checkedAt : 0;
  return Math.max(mem, disk);
}

function recordLastFallbackCheckMs(uid: string, ts: number): void {
  lastFallbackCheckByUid.set(uid, ts);
  writeSafeJson(`areuse_fallback_check_v1_${uid}`, { checkedAt: ts });
}

export const ChallengePage: React.FC<ChallengePageProps> = ({
  challenges = [],
  userSubmissions = [],
  masterRegistrations: propMasterRegistrations,
  masterGroupScoreboards = {},
  isDataUnavailable = false,
  isActive = true,
  focusedChallengeId = null,
  onClearFocusedChallenge,
  onNavigateToProof,
  onSelectChallengeForProof,
  onNavigateToTopAdmin,
  onChallengeDataUpdated,
  onMasterRegistrationAdded,
  focusPeerReview = false,
  onClearFocusPeerReview,
}) => {
  const { user, isAuthenticated, isAdmin, isTopAdmin, refreshUser } = useAuth();
  const safeChallenges = useMemo(() => (Array.isArray(challenges) ? challenges : []), [challenges]);
  const challengesRef = useRef<Challenge[]>(safeChallenges);
  challengesRef.current = safeChallenges;
  const userSubmissionsRef = useRef<ProofSubmission[]>(
    Array.isArray(userSubmissions) ? userSubmissions : []
  );
  userSubmissionsRef.current = Array.isArray(userSubmissions) ? userSubmissions : [];
  const queueLoadInFlightRef = useRef<Promise<void> | null>(null);
  const lastQueueLoadAtRef = useRef<number>(0);
  const activeUserIdRef = useRef<string>(user?.id || '');
  activeUserIdRef.current = isAuthenticated ? user?.id || '' : '';
  const refreshUserRef = useRef(refreshUser);
  refreshUserRef.current = refreshUser;
  const onChallengeDataUpdatedRef = useRef(onChallengeDataUpdated);
  onChallengeDataUpdatedRef.current = onChallengeDataUpdated;
  // Feature 5: Expired challenges automatically disappear from active challenges view; hosted children require an active parent Master Container
  const activeChallenges = useMemo(
    () =>
      safeChallenges.filter((c) => {
        if (!isChallengeActive(c)) return false;
        if (isMasterHostedChildChallenge(c)) {
          const parent = safeChallenges.find((p) => p.id === getMasterContainerId(c));
          return canParticipateOrSubmitChallenge(c, parent).allowed;
        }
        return true;
      }),
    [safeChallenges]
  );
  const topLevelActiveChallenges = useMemo(
    () => activeChallenges.filter((c) => !isMasterHostedChildChallenge(c)),
    [activeChallenges]
  );
  const upcomingMasterChallenges = useMemo(
    () => safeChallenges.filter((c) => isMasterChallenge(c) && isChallengeUpcoming(c)),
    [safeChallenges]
  );

  const [selectedChallengeId, setSelectedChallengeId] = useState<string | null>(
    topLevelActiveChallenges[0]?.id || activeChallenges[0]?.id || null
  );
  const [eligibilityError, setEligibilityError] = useState<string | null>(null);
  const [pendingNoticeChallenge, setPendingNoticeChallenge] = useState<Challenge | null>(null);
  const peerReviewSectionRef = useRef<HTMLElement | null>(null);

  // Peer Review Queue & Mandatory 5-Review Obligation State (Features 8 & 9)
  const [queueItems, setQueueItems] = useState<PeerReviewQueueItem[]>([]);
  const [obligations, setObligations] = useState<
    Record<string, { completed: number; required: number; challengeTitle: string }>
  >({});
  const [availabilityWaits, setAvailabilityWaits] = useState<
    Record<string, ReviewerAvailabilityWaitInfo>
  >({});
  const [isLoadingQueue, setIsLoadingQueue] = useState(false);
  const [submittingVoteId, setSubmittingVoteId] = useState<string | null>(null);
  const [peerComments, setPeerComments] = useState<Record<string, string>>({});
  const [peerFeedback, setPeerFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [previewSubmission, setPreviewSubmission] = useState<ProofSubmission | null>(null);
  const [achievementModalChallenge, setAchievementModalChallenge] = useState<Challenge | null>(null);

  // Master Challenge group registration state
  const [masterRegs, setMasterRegs] = useState<MasterChallengeRegistration[]>(
    Array.isArray(propMasterRegistrations) ? propMasterRegistrations : []
  );
  const [groupCodeInput, setGroupCodeInput] = useState('');
  const [isJoiningGroup, setIsJoiningGroup] = useState(false);
  const [groupJoinError, setGroupJoinError] = useState<string | null>(null);
  const [groupJoinSuccess, setGroupJoinSuccess] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() => isDeviceOnline());
  const groupCodeInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => subscribeSyncStatus((snap) => setIsOnline(snap.isOnline)), []);

  const propMasterRegsRef = useRef(propMasterRegistrations);
  propMasterRegsRef.current = propMasterRegistrations;

  useEffect(() => {
    if (Array.isArray(propMasterRegistrations)) {
      setMasterRegs(propMasterRegistrations);
    }
  }, [propMasterRegistrations]);

  useEffect(() => {
    lastQueueLoadAtRef.current = 0;
    queueLoadInFlightRef.current = null;
    setQueueItems([]);
    setObligations({});
    setAvailabilityWaits({});
    setPeerComments({});
    setPeerFeedback(null);
    setEligibilityError(null);
    setGroupCodeInput('');
    setGroupJoinError(null);
    setGroupJoinSuccess(null);
    if (!Array.isArray(propMasterRegsRef.current)) {
      setMasterRegs([]);
    }
  }, [user?.id, isAuthenticated]);

  const selectedChallenge =
    activeChallenges.find((c) => c.id === selectedChallengeId) ||
    topLevelActiveChallenges[0] ||
    activeChallenges[0] ||
    null;
  const isSelectedMasterContainer = isMasterChallenge(selectedChallenge);
  const isSelectedMasterChild = isMasterHostedChildChallenge(selectedChallenge);
  const isSelectedMasterScope = isAnyMasterScopeChallenge(selectedChallenge);
  const selectedMasterContainerId = getMasterContainerId(selectedChallenge);
  const parentMasterForSelected =
    isSelectedMasterChild && selectedMasterContainerId
      ? safeChallenges.find((c) => c.id === selectedMasterContainerId) || null
      : null;
  const selectedMasterReg =
    isSelectedMasterScope && selectedMasterContainerId
      ? masterRegs.find((r) => r.challengeId === selectedMasterContainerId) || null
      : null;
  const hostedChildChallenges = isSelectedMasterContainer && selectedChallenge
    ? safeChallenges
        .filter((c) => c.parentMasterChallengeId === selectedChallenge.id)
        .sort((a, b) => {
          const rank = (ch: Challenge) =>
            isChallengeActive(ch) ? 0 : isChallengeUpcoming(ch) ? 1 : 2;
          const rDiff = rank(a) - rank(b);
          if (rDiff !== 0) return rDiff;
          return getChallengeStartMs(a) - getChallengeStartMs(b);
        })
    : [];
  const selectedMasterGroupScoreboard = useMemo(() => {
    if (!isSelectedMasterContainer || !selectedChallenge) return [];
    return sortAndRankMasterGroupScoreboard(
      masterGroupScoreboards[selectedChallenge.id] || []
    );
  }, [isSelectedMasterContainer, selectedChallenge, masterGroupScoreboards]);
  const selectedChallengeCta = getChallengeButtonState(
    selectedChallenge,
    user,
    userSubmissions,
    obligations,
    parentMasterForSelected
  );
  const hasApprovedForSelectedChallenge = Boolean(
    selectedChallenge &&
      userSubmissions.some(
        (s) => s.challengeId === selectedChallenge.id && s.status === 'APPROVED'
      )
  );
  const dailyFact = getDailyEnvironmentalFact(2);

  const loadMasterRegistrations = useCallback(async () => {
    if (!isAuthenticated || !user?.id) {
      setMasterRegs([]);
      return;
    }
    if (Array.isArray(propMasterRegistrations)) {
      setMasterRegs(propMasterRegistrations);
      return;
    }
    const [apiRes, fsRegs] = await Promise.all([
      api.getMyMasterChallengeRegistrations().catch(() => null),
      fetchMyMasterChallengeRegistrationsFromFirestore(user.id).catch(() => [] as MasterChallengeRegistration[]),
    ]);
    const merged = new Map<string, MasterChallengeRegistration>();
    (apiRes?.registrations || []).forEach((r) => r?.challengeId && merged.set(r.challengeId, r));
    (fsRegs || []).forEach((r) => r?.challengeId && merged.set(r.challengeId, r));
    setMasterRegs(Array.from(merged.values()));
  }, [isAuthenticated, user?.id, propMasterRegistrations]);

  const loadPeerReviewQueue = useCallback(
    async (force = false) => {
      if (!isAuthenticated || !user?.id) {
        setQueueItems([]);
        setObligations({});
        return;
      }
      const now = Date.now();
      if (!force) {
        if (queueLoadInFlightRef.current) {
          return queueLoadInFlightRef.current;
        }
        if (lastQueueLoadAtRef.current > 0 && now - lastQueueLoadAtRef.current < 10_000) {
          return;
        }
        const shouldFetchQueue = await shouldFetchCategory('peerQueueItems', { uid: user.id });
        if (!shouldFetchQueue) {
          if (lastQueueLoadAtRef.current === 0) {
            const [cachedPeer, cachedObligations] = await Promise.all([
              getCachedCategory<PeerReviewQueueItem[]>('peerQueueItems', {
                uid: user.id,
                allowExpired: true,
              }).catch(() => null),
              getCachedCategory<Record<string, { completed: number; required: number; challengeTitle: string }>>(
                'peerObligations',
                {
                  uid: user.id,
                  allowExpired: true,
                }
              ).catch(() => null),
            ]);
            if (Array.isArray(cachedPeer?.data)) {
              setQueueItems(cachedPeer.data);
            }
            if (cachedObligations?.data) {
              setObligations(cachedObligations.data);
            }
            lastQueueLoadAtRef.current = Date.now();
          }
          return;
        }
      }

      if (!isDeviceOnline()) {
        const [cachedPeer, cachedObligations] = await Promise.all([
          getCachedCategory<PeerReviewQueueItem[] | { assignments?: PeerReviewQueueItem[]; obligations?: Record<string, { completed: number; required: number; challengeTitle: string }> }>('peerQueueItems', {
            uid: user.id,
            allowExpired: true,
          }).catch(() => null),
          getCachedCategory<Record<string, { completed: number; required: number; challengeTitle: string }>>(
            'peerObligations',
            {
              uid: user.id,
              allowExpired: true,
            }
          ).catch(() => null),
        ]);
        if (cachedPeer?.data && Array.isArray((cachedPeer.data as any).assignments)) {
          setQueueItems((cachedPeer.data as any).assignments);
          setObligations(
            (cachedPeer.data as any).obligations || cachedObligations?.data || {}
          );
        } else if (Array.isArray(cachedPeer?.data)) {
          setQueueItems(cachedPeer.data);
          if (cachedObligations?.data) {
            setObligations(cachedObligations.data);
          }
        }
        return;
      }

      const requestUid = user.id;
      const run = async () => {
        setIsLoadingQueue(true);
        try {
          const [apiRes, fsRes] = await Promise.all([
            api.getPeerReviewQueue().catch(() => null),
            fetchPeerReviewQueueFromFirestore(
              requestUid,
              undefined,
              user.email,
              challengesRef.current,
              force
            ).catch(() => null),
          ]);
          if (activeUserIdRef.current !== requestUid) {
            return;
          }
          const mySubs = userSubmissionsRef.current;

          const challengeById = new Map<string, Challenge>();
          challengesRef.current.forEach((c) => c?.id && challengeById.set(c.id, c));
          const isItemEligibleForPeerQueue = (item: PeerReviewQueueItem) => {
            const sub = item?.submission;
            if (!sub?.id) return false;
            const isPersonal =
              sub.submissionCategory === 'PERSONAL' ||
              (!sub.challengeId && sub.submissionCategory !== 'CHALLENGE');
            if (isPersonal) return sub.status === 'PENDING';
            const ch = sub.challengeId ? challengeById.get(sub.challengeId) : undefined;
            return Boolean(ch ? ch.peerReviewEnabled === true : sub.peerReviewEnabled === true);
          };

          const mergedBySubId = new Map<string, PeerReviewQueueItem>();
          if (apiRes && Array.isArray(apiRes.assignments)) {
            for (const item of apiRes.assignments) {
              if (isItemEligibleForPeerQueue(item)) {
                mergedBySubId.set(item.submission.id, item);
              }
            }
          }
          if (fsRes && Array.isArray(fsRes.assignments)) {
            for (const item of fsRes.assignments) {
              if (isItemEligibleForPeerQueue(item)) {
                // Firestore holds authoritative persistent vote counts
                mergedBySubId.set(item.submission.id, item);
              }
            }
          }

          const mergedObligations: Record<string, { completed: number; required: number; challengeTitle: string }> = {};
          if (apiRes?.obligations) {
            for (const [cId, ob] of Object.entries(apiRes.obligations)) {
              const ch = challengeById.get(cId);
              if (!ch || ch.peerReviewEnabled === true) {
                mergedObligations[cId] = ob;
              }
            }
          }
          if (fsRes?.obligations) {
            for (const [cId, ob] of Object.entries(fsRes.obligations)) {
              const ch = challengeById.get(cId);
              if (ch && ch.peerReviewEnabled !== true) continue;
              const prev = mergedObligations[cId];
              mergedObligations[cId] = prev
                ? {
                    completed: Math.max(prev.completed, ob.completed),
                    required: ob.required || prev.required,
                    challengeTitle: ob.challengeTitle || prev.challengeTitle,
                  }
                : ob;
            }
          }

          const sortedMerged = Array.from(mergedBySubId.values()).sort((a, b) => {
            const under5A = a.completedReviews < 5 ? 0 : 1;
            const under5B = b.completedReviews < 5 ? 0 : 1;
            if (under5A !== under5B) return under5A - under5B;
            if (a.completedReviews !== b.completedReviews) {
              return a.completedReviews - b.completedReviews;
            }
            return (
              new Date(a.submission.submittedAt || 0).getTime() -
              new Date(b.submission.submittedAt || 0).getTime()
            );
          });

          const trustedNowMs = getTrustedNowMs();
          const waitMap: Record<string, ReviewerAvailabilityWaitInfo> = {};
          for (const [cId, ob] of Object.entries(mergedObligations)) {
            const availableForChallengeItems = sortedMerged.filter(
              (item) => item.submission.challengeId === cId
            );
            const availableAnchorsMs = availableForChallengeItems.map((item) =>
              getSubmissionAnchorTimestampMs(item.submission, trustedNowMs)
            );
            const heldForChallenge = mySubs.filter((s) => s.challengeId === cId);
            waitMap[cId] = computeReviewerAvailabilityWaitInfo(
              cId,
              ob.challengeTitle,
              ob.completed,
              availableForChallengeItems.length,
              heldForChallenge,
              trustedNowMs,
              availableAnchorsMs
            );
          }

          // Trigger background 6-hour wait start / release / fallback evaluation with persisted cooldown
          if (Object.keys(mergedObligations).length > 0 || mySubs.some((s) => s.peerReviewEnabled)) {
            const lastCheck = getLastFallbackCheckMs(user.id);
            if (Date.now() - lastCheck >= FALLBACK_CHECK_COOLDOWN_MS) {
              recordLastFallbackCheckMs(user.id, Date.now());
              api
                .checkPeerReviewFallback()
                .then((fbRes) => {
                  syncServerClockOffset(fbRes?.serverNowMs);
                  if (
                    (fbRes?.releasedSubmissionIds?.length || 0) > 0 ||
                    (fbRes?.fallbackFinalizedIds?.length || 0) > 0
                  ) {
                    void refreshUserRef.current();
                    onChallengeDataUpdatedRef.current?.();
                  }
                })
                .catch(() => {});
            }
          }

          if (!fsRes?.degraded || sortedMerged.length > 0) {
            setQueueItems(sortedMerged);
            setObligations(mergedObligations);
            setAvailabilityWaits(waitMap);
            void Promise.all([
              setCachedCategory('peerQueueItems', sortedMerged, { uid: user.id }),
              setCachedCategory('peerObligations', mergedObligations, { uid: user.id }),
            ]).catch(() => {});
          }
          lastQueueLoadAtRef.current = Date.now();
        } catch (err) {
          console.warn('[ChallengePage] Unable to load peer review queue:', err);
        } finally {
          setIsLoadingQueue(false);
          queueLoadInFlightRef.current = null;
        }
      };

      const promise = run();
      queueLoadInFlightRef.current = promise;
      return promise;
    },
    [isAuthenticated, user?.id, user?.email]
  );

  useEffect(() => {
    if (!isActive || !isOnline) return;
    loadPeerReviewQueue();
    if (!Array.isArray(propMasterRegistrations)) {
      loadMasterRegistrations();
    }
  }, [isActive, isOnline, isAuthenticated, user?.id, loadPeerReviewQueue, loadMasterRegistrations, propMasterRegistrations]);

  useEffect(() => {
    if (focusedChallengeId && activeChallenges.some((c) => c.id === focusedChallengeId)) {
      setSelectedChallengeId(focusedChallengeId);
      setEligibilityError(null);
      setGroupJoinError(null);
      setGroupJoinSuccess(null);
      onClearFocusedChallenge?.();
      if (typeof window !== 'undefined') {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } else if (
      selectedChallengeId &&
      activeChallenges.length > 0 &&
      !activeChallenges.some((c) => c.id === selectedChallengeId)
    ) {
      setSelectedChallengeId(topLevelActiveChallenges[0]?.id || activeChallenges[0].id);
    }
  }, [focusedChallengeId, activeChallenges, topLevelActiveChallenges, selectedChallengeId, onClearFocusedChallenge]);

  const scrollToPeerReview = useCallback(() => {
    peerReviewSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  useEffect(() => {
    if (focusPeerReview) {
      loadPeerReviewQueue();
      const timer = setTimeout(() => {
        scrollToPeerReview();
        onClearFocusPeerReview?.();
      }, 90);
      return () => clearTimeout(timer);
    }
  }, [focusPeerReview, loadPeerReviewQueue, scrollToPeerReview, onClearFocusPeerReview]);

  const handleSelectChallenge = (id: string) => {
    setSelectedChallengeId(id);
    setEligibilityError(null);
    setGroupJoinError(null);
    setGroupJoinSuccess(null);
    setGroupCodeInput('');
  };

  const handleJoinMasterChallenge = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const containerId = getMasterContainerId(selectedChallenge);
    if (!selectedChallenge || !isAnyMasterScopeChallenge(selectedChallenge) || !containerId) return;
    setEligibilityError(null);
    setGroupJoinError(null);
    setGroupJoinSuccess(null);

    if (!isAuthenticated || !user) {
      setGroupJoinError('Please sign in to register with a Secret Group ID.');
      return;
    }
    const eligibilityTarget = parentMasterForSelected || selectedChallenge;
    if (!isUserEligibleForChallenge(user, eligibilityTarget)) {
      setEligibilityError(INELIGIBLE_CHALLENGE_MESSAGE);
      return;
    }
    const trimmedCode = groupCodeInput.trim();
    if (!trimmedCode) {
      setGroupJoinError('Please enter your group or institution Secret Group ID.');
      return;
    }

    setIsJoiningGroup(true);
    try {
      const res = await api.registerForMasterChallenge(containerId, trimmedCode);
      if (res?.registration) {
        setMasterRegs((prev) => [
          ...prev.filter((r) => r.challengeId !== res.registration.challengeId),
          res.registration,
        ]);
        onMasterRegistrationAdded?.(res.registration);
        setGroupCodeInput('');
        setGroupJoinSuccess(
          `Registered to "${res.registration.groupName}". Your group membership is locked and unlocked for all hosted challenges inside this Master Challenge.`
        );
        await markCategoryStale('peerQueueItems', { uid: user.id });
        await loadPeerReviewQueue(true);
        onChallengeDataUpdated?.();
      }
    } catch (err: any) {
      setGroupJoinError(err?.message || 'Unable to verify Secret Group ID.');
    } finally {
      setIsJoiningGroup(false);
    }
  };

  const handleStartChallenge = (challenge: Challenge) => {
    setEligibilityError(null);
    setGroupJoinError(null);
    const parentMaster = isMasterHostedChildChallenge(challenge)
      ? safeChallenges.find((c) => c.id === getMasterContainerId(challenge)) || null
      : null;
    const challengeCta =
      challenge.id === selectedChallenge?.id
        ? selectedChallengeCta
        : getChallengeButtonState(challenge, user, userSubmissions, obligations, parentMaster);

    if (challengeCta.action === 'VIEW_STATUS') {
      onNavigateToProof();
      return;
    }
    if (challengeCta.action === 'COMPLETE_REVIEWS') {
      scrollToPeerReview();
      return;
    }
    const participationCheck = canParticipateOrSubmitChallenge(challenge, parentMaster);
    if (!participationCheck.allowed) {
      setEligibilityError(participationCheck.reason || 'This challenge is not open for submissions.');
      return;
    }
    if (isAuthenticated && user && !isUserEligibleForChallenge(user, challenge)) {
      setEligibilityError(INELIGIBLE_CHALLENGE_MESSAGE);
      return;
    }
    if (isAnyMasterScopeChallenge(challenge) && isAuthenticated && user) {
      const containerId = getMasterContainerId(challenge);
      const existingReg = masterRegs.find((r) => r.challengeId === containerId);
      if (!existingReg) {
        setGroupJoinError(
          'Enter and verify your Secret Group ID above before joining or submitting to this Master Challenge.'
        );
        groupCodeInputRef.current?.focus();
        return;
      }
    }
    if (challenge.peerReviewEnabled === true) {
      setPendingNoticeChallenge(challenge);
    } else {
      handleConfirmChallengeNotice(challenge);
    }
  };

  const handleConfirmChallengeNotice = (challenge: Challenge) => {
    setPendingNoticeChallenge(null);
    if (!isAuthenticated || !user) {
      onNavigateToProof();
      return;
    }
    if (onSelectChallengeForProof) {
      onSelectChallengeForProof(challenge.id);
    } else {
      onNavigateToProof();
    }
  };

  const handleCastPeerVote = async (submissionId: string, decision: PeerReviewDecision) => {
    if (!user) return;
    setSubmittingVoteId(submissionId);
    setPeerFeedback(null);
    const comment = (peerComments[submissionId] || '').trim() || undefined;

    try {
      let message = 'Peer review recorded.';
      let succeeded = false;

      // Primary: Firestore atomic transaction (authoritative cloud persistence)
      try {
        const fsRes = await submitPeerReviewInFirestore(submissionId, decision, user, comment);
        message = fsRes.message || message;
        succeeded = true;
        // Best-effort sync to server JSON store if it also tracks this submission
        api.submitPeerReview(submissionId, { decision, comment }).catch(() => {});
      } catch (fsErr: any) {
        const fsMsg = String(fsErr?.message || '');
        // Only fall back to local server API when submission isn't stored in Firestore
        if (
          fsMsg.includes('Submission not found') ||
          fsMsg.includes('Database') ||
          fsMsg.includes('offline')
        ) {
          const apiRes = await api.submitPeerReview(submissionId, { decision, comment });
          if (apiRes && apiRes.submission) {
            message = apiRes.message || message;
            succeeded = true;
          }
        } else {
          throw fsErr;
        }
      }

      if (succeeded) {
        setPeerFeedback({ type: 'success', text: message });
        setPeerComments((prev) => {
          const next = { ...prev };
          delete next[submissionId];
          return next;
        });
        await loadPeerReviewQueue(true);
        await refreshUser();
        if (user?.id) {
          void markCategoryStale('badgeStats', { uid: user.id }).catch(() => {});
        }
        void api.syncBadges({ force: false }).catch(() => {});
        onChallengeDataUpdated?.();
      }
    } catch (err: any) {
      setPeerFeedback({
        type: 'error',
        text: err?.message || 'Unable to submit peer review decision.',
      });
    } finally {
      setSubmittingVoteId(null);
    }
  };

  const obligationEntries = Object.entries(obligations);
  const showPeerReviewSection = true;

  return (
    <div className="space-y-6 animate-fadeIn pb-8">
      {/* Header */}
      <div className="border-b border-[#eadfce] pb-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#8b6508] mb-1">
              <Award className="w-3.5 h-3.5 text-[#e2a72e]" />
              <span>Environmental Campaigns</span>
            </div>
            <h1 className="font-serif-heading text-2xl sm:text-3xl font-bold text-[#40281d] tracking-tight">
              Movement Challenges
            </h1>
            <p className="text-xs sm:text-sm text-[#78675e] mt-1 max-w-xl leading-relaxed">
              Structured 7-day collective initiatives and group-based Master Challenges focused on replacing single-use plastic bags. Complete actions, submit evidence, and earn verified points.
            </p>
          </div>

          <div className="flex items-center gap-2 self-start sm:self-auto">
            <button
              type="button"
              onClick={scrollToPeerReview}
              className="px-4 py-2 rounded-xl bg-[#fbf7ed] text-[#40281d] text-xs font-bold hover:bg-[#f4df9e]/60 transition-all border border-[#e8ce82] flex items-center gap-2 shadow-2xs cursor-pointer"
            >
              <Scale className="w-3.5 h-3.5 text-[#8b6508]" />
              <span>Review</span>
              {queueItems.length > 0 && (
                <span className="px-1.5 py-0.2 rounded-full text-[10px] font-extrabold bg-[#e2a72e] text-[#40281d]">
                  {queueItems.length}
                </span>
              )}
            </button>

            {isTopAdmin && onNavigateToTopAdmin && (
              <button
                onClick={onNavigateToTopAdmin}
                className="px-4 py-2 rounded-xl bg-[#40281d] text-[#e2a72e] text-xs font-bold hover:bg-[#523325] transition-all border border-[#e2a72e]/40 flex items-center gap-2 shadow-xs cursor-pointer"
              >
                <PlusCircle className="w-3.5 h-3.5" />
                <span>Manage Challenges</span>
              </button>
            )}
          </div>
        </div>
        {!isOnline && (
          <div className="mt-3 p-2.5 rounded-xl bg-[#fbf7ed] border border-[#e8ce82] text-xs text-[#5c463b] flex items-center gap-2">
            <WifiOff className="w-4 h-4 text-[#8b6508] shrink-0" />
            <span>Offline — showing saved challenges and submissions.</span>
          </div>
        )}
      </div>

      {activeChallenges.length === 0 ? (
        <EmptyState
          icon={Award}
          title={isDataUnavailable ? 'Challenges Temporarily Unavailable' : 'No Active Challenges Right Now'}
          description={
            isDataUnavailable
              ? 'Active challenges could not be loaded right now because database capacity was temporarily reached. Your saved registration and verified points are safe.'
              : 'There are currently no active movement challenges running. New campaigns are launched regularly by authorized administrators.'
          }
          actionLabel="Submit Personal Reusable Bag Proof"
          onAction={onNavigateToProof}
          secondaryLabel={isTopAdmin ? 'Create Challenge in Admin Panel' : undefined}
          onSecondaryAction={isTopAdmin ? onNavigateToTopAdmin : undefined}
        />
      ) : (
        <div className="space-y-4">
          {/* Challenge Selector List (Top-level campaigns: Master Containers + Standard Challenges) */}
          <div className="space-y-2">
            <h3 className="text-xs font-bold text-[#40281d] uppercase tracking-wider">
              Active Campaigns ({topLevelActiveChallenges.length})
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {topLevelActiveChallenges.map((c) => {
                const isMaster = isMasterChallenge(c);
                const isSelected =
                  selectedChallenge?.id === c.id ||
                  (isMaster && isSelectedMasterChild && selectedMasterContainerId === c.id);
                const expiringSoon = isChallengeExpiringSoon(c);
                const cardReg = isMaster ? masterRegs.find((r) => r.challengeId === c.id) : null;
                const hostedChildrenCount = isMaster
                  ? safeChallenges.filter((child) => child.parentMasterChallengeId === c.id).length
                  : 0;
                return (
                  <div
                    key={c.id || Math.random().toString()}
                    onClick={() => handleSelectChallenge(c.id)}
                    className={`p-3.5 rounded-2xl border transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-[#40281d] text-[#fffdf8] border-[#40281d] shadow-xs'
                        : 'bg-[#fffdf8] text-[#40281d] border-[#eadfce] hover:border-[#e2a72e]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {isMaster && (
                          <span
                            className={`text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-full ${
                              isSelected
                                ? 'bg-[#e2a72e] text-[#40281d]'
                                : 'bg-[#40281d] text-[#e2a72e]'
                            }`}
                          >
                            Master Challenge
                          </span>
                        )}
                        {hostedChildrenCount > 0 && (
                          <span
                            className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                              isSelected
                                ? 'bg-white/15 text-[#f4df9e]'
                                : 'bg-[#f4df9e]/70 text-[#5c463b]'
                            }`}
                          >
                            {hostedChildrenCount} Hosted
                          </span>
                        )}
                        <span
                          className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full ${
                            isSelected
                              ? 'bg-white/20 text-[#e2a72e]'
                              : expiringSoon
                              ? 'bg-amber-50 text-amber-800 border border-amber-200'
                              : 'bg-[#dce8d8] text-[#365646]'
                          }`}
                        >
                          {getChallengeRemainingLabel(c)}
                        </span>
                        {c.peerReviewEnabled === true && (
                          <span
                            className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                              isSelected
                                ? 'bg-[#e2a72e]/20 text-[#f4df9e]'
                                : 'bg-[#f4df9e]/70 text-[#694c03]'
                            }`}
                          >
                            Peer Review
                          </span>
                        )}
                        {cardReg && (
                          <span
                            className={`text-[10px] font-bold px-2 py-0.5 rounded-full inline-flex items-center gap-1 ${
                              isSelected
                                ? 'bg-[#46705b] text-white'
                                : 'bg-[#dce8d8] text-[#365646] border border-[#c4d9bf]'
                            }`}
                          >
                            <Lock className="w-2.5 h-2.5" />
                            <span>{cardReg.groupName}</span>
                          </span>
                        )}
                      </div>
                      <span
                        className={`text-xs font-bold shrink-0 ${
                          isSelected ? 'text-[#e2a72e]' : 'text-[#8b6508]'
                        }`}
                      >
                        +{c.pointsReward || 0} Pts
                      </span>
                    </div>
                    <h4 className="font-bold text-sm leading-snug line-clamp-2">{c.title}</h4>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Selected Challenge Detail View */}
          {selectedChallenge && (
            <div className="app-card p-5 sm:p-7 border border-[#eadfce] space-y-5">
              <div>
                {isSelectedMasterChild && (
                  <div className="mb-3 p-2.5 rounded-xl bg-[#fbf7ed] border border-[#e8ce82] flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[11px] font-semibold text-[#5c463b]">
                      Hosted Challenge inside{' '}
                      <strong className="text-[#40281d]">
                        {parentMasterForSelected?.title || selectedChallenge.masterChallengeTitle || 'Master Challenge'}
                      </strong>
                    </span>
                    {parentMasterForSelected && (
                      <button
                        type="button"
                        onClick={() => handleSelectChallenge(parentMasterForSelected.id)}
                        className="text-[11px] font-bold text-[#8b6508] hover:text-[#40281d] underline cursor-pointer"
                      >
                        Back to Master Container
                      </button>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {isSelectedMasterContainer && (
                      <span className="px-2.5 py-0.5 rounded-full text-xs font-extrabold uppercase tracking-wider bg-[#40281d] text-[#e2a72e]">
                        Master Challenge
                      </span>
                    )}
                    {isSelectedMasterChild && (
                      <span className="px-2.5 py-0.5 rounded-full text-xs font-extrabold uppercase tracking-wider bg-[#40281d] text-[#e2a72e]">
                        Hosted Master Event
                      </span>
                    )}
                    <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-[#f4df9e]/70 text-[#5c463b] border border-[#e8ce82]">
                      {isSelectedMasterScope
                        ? `${getChallengeRemainingLabel(selectedChallenge)} • Closes ${new Date(
                            getChallengeExpirationMs(selectedChallenge)
                          ).toLocaleString([], {
                            month: 'short',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}`
                        : `${getChallengeRemainingLabel(selectedChallenge)} (7-Day Window)`}
                    </span>
                    {selectedChallenge.peerReviewEnabled === true && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-[#dce8d8] text-[#365646] border border-[#c4d9bf]">
                        <Scale className="w-3 h-3" />
                        <span>Peer Review Enabled</span>
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-xs text-[#78675e]">
                    <Clock className="w-3.5 h-3.5 text-[#e2a72e]" />
                    <span>Fixed Reward: +{selectedChallenge.pointsReward || 0} Verified Points</span>
                  </div>
                </div>

                {selectedChallenge.coverImageUrl && (
                  <div className="mb-3 rounded-2xl overflow-hidden border border-[#eadfce] max-h-52">
                    <img
                      src={selectedChallenge.coverImageUrl}
                      alt={selectedChallenge.title}
                      className="w-full h-44 sm:h-52 object-cover"
                    />
                  </div>
                )}

                <h2 className="font-serif-heading text-xl sm:text-2xl font-bold text-[#40281d] tracking-tight mb-3">
                  {selectedChallenge.title}
                </h2>
                <FormattedDescription text={selectedChallenge.description} />

                {Array.isArray(selectedChallenge.objectives) &&
                  selectedChallenge.objectives.length > 0 && (
                    <div className="mt-3 p-3 rounded-xl bg-[#fbf7ed] border border-[#eadfce] space-y-1.5">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-[#40281d]">
                        Competition Objectives
                      </div>
                      <ul className="space-y-1 text-xs text-[#5c463b]">
                        {selectedChallenge.objectives.map((obj, idx) => (
                          <li key={idx} className="flex items-start gap-2">
                            <span className="w-1.5 h-1.5 rounded-full bg-[#e2a72e] mt-1.5 shrink-0" />
                            <span>{obj}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
              </div>

              {/* Rules & Actions */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-4 border-t border-[#eadfce]">
                {/* Required Actions */}
                <div className="space-y-2.5">
                  <h4 className="text-xs font-bold text-[#40281d] uppercase tracking-wider flex items-center gap-1.5">
                    <CheckCircle className="w-4 h-4 text-[#46705b]" />
                    <span>Required Actions</span>
                  </h4>
                  {selectedChallenge.requiredActions && selectedChallenge.requiredActions.length > 0 ? (
                    <ul className="space-y-2">
                      {selectedChallenge.requiredActions.map((action, i) => (
                        <li
                          key={i}
                          className="text-xs text-[#5c463b] flex items-start gap-2 bg-[#fbf7ed] p-2.5 rounded-xl border border-[#eadfce]"
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-[#46705b] mt-1.5 flex-shrink-0" />
                          <span>{action}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-[#78675e]">Standard reusable bag verification rules apply.</p>
                  )}
                </div>

                {/* Rules & Eligibility */}
                <div className="space-y-2.5">
                  <h4 className="text-xs font-bold text-[#40281d] uppercase tracking-wider flex items-center gap-1.5">
                    <HelpCircle className="w-4 h-4 text-[#e2a72e]" />
                    <span>Eligibility &amp; Rules</span>
                  </h4>
                  <div className="space-y-2 text-xs text-[#5c463b]">
                    <div className="bg-[#fbf7ed] p-2.5 rounded-xl border border-[#eadfce]">
                      <span className="font-bold text-[#40281d] block mb-0.5">Eligible Categories:</span>
                      <span>
                        {formatEligibleCategoriesLabel(
                          selectedChallenge.eligibleCategories,
                          selectedChallenge.eligibilityRequirements
                        )}
                      </span>
                    </div>

                    {selectedChallenge.peerReviewEnabled === true && (
                      <div className="bg-[#f4df9e]/30 p-2.5 rounded-xl border border-[#e8ce82] text-[11px] text-[#5c463b]">
                        <strong className="text-[#40281d]">Peer Review Participation:</strong> Participants must complete at least <strong>5 peer reviews</strong> of fellow members&apos; submissions in this challenge before receiving their own challenge points.
                      </div>
                    )}

                    {selectedChallenge.rules && selectedChallenge.rules.length > 0 && (
                      <ul className="space-y-1.5 pt-1">
                        {selectedChallenge.rules.map((rule, i) => (
                          <li key={i} className="flex items-start gap-2 text-[11px] text-[#78675e]">
                            <span className="text-[#e2a72e]">•</span>
                            <span>{rule}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>

              {/* Master Challenge Schedule & Secret Group ID Registration */}
              {isSelectedMasterScope && (
                <div className="space-y-3 pt-2 border-t border-[#eadfce]">
                  <div className="text-[11px] text-[#5c463b] flex flex-wrap items-center gap-x-4 gap-y-1">
                    <span>
                      <strong className="text-[#40281d]">Schedule:</strong>{' '}
                      {new Date(getChallengeStartMs(selectedChallenge)).toLocaleString([], {
                        month: 'short',
                        day: 'numeric',
                        year: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}{' '}
                      →{' '}
                      {new Date(getChallengeExpirationMs(selectedChallenge)).toLocaleString([], {
                        month: 'short',
                        day: 'numeric',
                        year: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                    {typeof (parentMasterForSelected?.masterGroupsCount ?? selectedChallenge.masterGroupsCount) ===
                      'number' &&
                      (parentMasterForSelected?.masterGroupsCount ?? selectedChallenge.masterGroupsCount ?? 0) >
                        0 && (
                        <span>
                          <strong className="text-[#40281d]">Participating Groups:</strong>{' '}
                          {parentMasterForSelected?.masterGroupsCount ?? selectedChallenge.masterGroupsCount}
                        </span>
                      )}
                  </div>

                  {selectedMasterReg ? (
                    <div className="p-3.5 rounded-2xl bg-[#dce8d8]/50 border border-[#c4d9bf] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <ShieldCheck className="w-4 h-4 text-[#365646] shrink-0" />
                        <div className="text-xs text-[#365646]">
                          <div className="font-bold">
                            Registered Group: {selectedMasterReg.groupName}
                          </div>
                          <div className="text-[11px] text-[#46705b]">
                            Locked for this Master Challenge &amp; all hosted challenges inside it — cross-group peer reviews apply automatically.
                          </div>
                        </div>
                      </div>
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[#46705b] text-white text-[10px] font-bold uppercase tracking-wider self-start sm:self-center">
                        <Lock className="w-3 h-3" />
                        <span>Locked</span>
                      </span>
                    </div>
                  ) : !isAuthenticated || !user ? (
                    <div className="p-3.5 rounded-2xl bg-[#fbf7ed] border border-[#e8ce82] text-xs text-[#5c463b] flex items-center gap-2.5">
                      <KeyRound className="w-4 h-4 text-[#8b6508] shrink-0" />
                      <span>
                        Sign in first, then enter your school, institution, or group{' '}
                        <strong className="text-[#40281d]">Secret Group ID</strong> to unlock this Master Challenge and its hosted challenges.
                      </span>
                    </div>
                  ) : (
                    <form
                      onSubmit={handleJoinMasterChallenge}
                      className="p-4 rounded-2xl bg-[#fbf7ed] border border-[#e8ce82] space-y-2.5"
                    >
                      <div className="flex items-start gap-2">
                        <KeyRound className="w-4 h-4 text-[#8b6508] shrink-0 mt-0.5" />
                        <div>
                          <div className="text-xs font-bold text-[#40281d]">
                            Secret Group ID Required to Join
                          </div>
                          <p className="text-[11px] text-[#5c463b] mt-0.5 leading-relaxed">
                            Enter the Secret Group ID assigned to your school, organization, or group. Once verified, your group is locked and unlocks all hosted challenges inside this Master Challenge.
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          ref={groupCodeInputRef}
                          type="text"
                          value={groupCodeInput}
                          onChange={(e) => setGroupCodeInput(e.target.value.toUpperCase())}
                          placeholder="Enter Secret Group ID (e.g. GRP-UNI-4921)"
                          disabled={isJoiningGroup}
                          className="flex-1 px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs font-mono font-bold uppercase tracking-wider text-[#40281d] placeholder-[#a69888] focus:border-[#e2a72e] focus:outline-hidden"
                        />
                        <button
                          type="submit"
                          disabled={isJoiningGroup || !groupCodeInput.trim()}
                          className="px-4 py-2 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] disabled:opacity-50 transition-all cursor-pointer shrink-0"
                        >
                          {isJoiningGroup ? 'Verifying...' : 'Join with Group ID'}
                        </button>
                      </div>
                      {groupJoinError && (
                        <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-[11px] font-semibold flex items-center gap-1.5">
                          <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                          <span>{groupJoinError}</span>
                        </div>
                      )}
                    </form>
                  )}

                  {groupJoinSuccess && (
                    <div className="p-2.5 rounded-xl bg-[#dce8d8] border border-[#c4d9bf] text-[#365646] text-[11px] font-semibold flex items-center gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 text-[#46705b] shrink-0" />
                      <span>{groupJoinSuccess}</span>
                    </div>
                  )}

                  {/* Hosted Challenges inside Selected Master Container */}
                  {isSelectedMasterContainer && (
                    <div className="pt-2 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="text-xs font-bold text-[#40281d] uppercase tracking-wider flex items-center gap-1.5">
                          <Award className="w-3.5 h-3.5 text-[#e2a72e]" />
                          <span>Hosted Challenges Inside ({hostedChildChallenges.length})</span>
                        </h4>
                        {selectedMasterReg && (
                          <span className="text-[11px] font-semibold text-[#365646]">
                            Unlocked via {selectedMasterReg.groupName}
                          </span>
                        )}
                      </div>

                      {hostedChildChallenges.length === 0 ? (
                        <div className="p-3 rounded-xl bg-[#fbf7ed] border border-[#eadfce] text-xs text-[#78675e]">
                          Top Admin has not added separate hosted event sub-challenges yet — you can participate directly in the main Master Challenge below.
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                          {hostedChildChallenges.map((child) => {
                            const childEligibleCheck = canParticipateOrSubmitChallenge(
                              child,
                              selectedChallenge
                            );
                            const childCta = getChallengeButtonState(
                              child,
                              user,
                              userSubmissions,
                              obligations,
                              selectedChallenge
                            );
                            const childActive = isChallengeActive(child) && childEligibleCheck.allowed;
                            const childUpcoming = isChallengeUpcoming(child);
                            return (
                              <div
                                key={child.id}
                                className="p-3.5 rounded-2xl bg-[#fbf7ed] border border-[#eadfce] flex flex-col justify-between gap-2.5"
                              >
                                <div className="space-y-1.5">
                                  <div className="flex items-center justify-between gap-2 flex-wrap">
                                    <span
                                      className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full ${
                                        childActive
                                          ? 'bg-[#dce8d8] text-[#365646]'
                                          : childUpcoming
                                          ? 'bg-[#f4df9e]/80 text-[#694c03]'
                                          : 'bg-gray-200 text-gray-700'
                                      }`}
                                    >
                                      {getChallengeRemainingLabel(child)}
                                    </span>
                                    <span className="text-xs font-bold text-[#8b6508]">
                                      +{child.pointsReward || 0} Pts
                                    </span>
                                  </div>
                                  <div className="font-bold text-sm text-[#40281d] leading-snug">
                                    {child.title}
                                  </div>
                                  <p className="text-[11px] text-[#5c463b] line-clamp-2">
                                    {child.description}
                                  </p>
                                  <div className="flex items-center gap-1.5 flex-wrap text-[10px] text-[#78675e]">
                                    <span>
                                      {new Date(getChallengeStartMs(child)).toLocaleDateString()} →{' '}
                                      {new Date(getChallengeExpirationMs(child)).toLocaleDateString()}
                                    </span>
                                    {child.peerReviewEnabled === true && (
                                      <span className="px-1.5 py-0.5 rounded-full bg-[#f4df9e]/70 text-[#694c03] font-bold">
                                        Peer Review
                                      </span>
                                    )}
                                  </div>
                                </div>
                                <div className="flex items-center justify-between gap-2 pt-2 border-t border-[#eadfce]">
                                  <button
                                    type="button"
                                    onClick={() => childActive && handleSelectChallenge(child.id)}
                                    disabled={!childActive}
                                    className="text-[11px] font-bold text-[#8b6508] hover:text-[#40281d] disabled:opacity-40 cursor-pointer"
                                  >
                                    {childActive ? 'View Rules' : 'Schedule Locked'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={!childActive || childCta.disabled}
                                    onClick={() => handleStartChallenge(child)}
                                    className="px-3 py-1.5 rounded-xl bg-[#40281d] text-[#fffdf8] text-[11px] font-bold hover:bg-[#523325] disabled:opacity-50 cursor-pointer"
                                  >
                                    {isAuthenticated && !selectedMasterReg && childCta.action === 'START'
                                      ? 'Join Group First'
                                      : childCta.label}
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Group Competition Scoreboard Summary */}
                  {isSelectedMasterContainer && selectedMasterGroupScoreboard.length > 0 && (
                    <div className="pt-2 space-y-2">
                      <h4 className="text-xs font-bold text-[#40281d] uppercase tracking-wider flex items-center gap-1.5">
                        <Users className="w-3.5 h-3.5 text-[#46705b]" />
                        <span>Live Group Competition Scoreboard</span>
                      </h4>
                      <div className="rounded-2xl border border-[#eadfce] overflow-hidden bg-[#fffdf8]">
                        <div className="divide-y divide-[#eadfce]">
                          {selectedMasterGroupScoreboard.slice(0, 6).map((grp) => (
                            <div
                              key={grp.groupRecordId || grp.groupName}
                              className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span
                                  className={`w-6 h-6 rounded-lg inline-flex items-center justify-center font-bold text-[11px] shrink-0 ${
                                    grp.rank === 1
                                      ? 'bg-[#e2a72e] text-[#40281d]'
                                      : 'bg-[#fbf7ed] text-[#5c463b] border border-[#eadfce]'
                                  }`}
                                >
                                  {grp.rank}
                                </span>
                                <span className="font-bold text-[#40281d] truncate">
                                  {grp.groupName}
                                </span>
                                <span className="text-[10px] text-[#78675e] shrink-0">
                                  ({grp.participatingMembersCount || 0} members • {grp.approvedSubmissionsCount || 0} approved)
                                </span>
                              </div>
                              <span className="font-bold text-[#8b6508] shrink-0">
                                {grp.totalPoints || 0} pts
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {eligibilityError && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-semibold flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 flex-shrink-0 text-red-600" />
                  <span>{eligibilityError}</span>
                </div>
              )}

              {/* Action Call to action */}
              <div className="pt-4 border-t border-[#eadfce] flex flex-col sm:flex-row items-center justify-between gap-3">
                <div className="text-xs text-[#78675e]">
                  {isSelectedMasterScope && isAuthenticated && !selectedMasterReg && selectedChallengeCta.action === 'START' ? (
                    <span className="font-semibold text-[#8b6508]">
                      Enter and verify your Secret Group ID above to unlock this Master Challenge.
                    </span>
                  ) : selectedChallengeCta.helperText ? (
                    <span className="font-semibold text-[#8b6508]">
                      {selectedChallengeCta.helperText}
                    </span>
                  ) : (
                    <span>
                      Submissions require photo or video evidence showing your reusable bag in use.
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto justify-end">
                  {hasApprovedForSelectedChallenge && user && (
                    <button
                      type="button"
                      onClick={() => setAchievementModalChallenge(selectedChallenge)}
                      className="px-3.5 py-2.5 rounded-xl border border-[#e8ce82] bg-[#f4df9e]/50 hover:bg-[#f4df9e]/80 text-xs font-bold text-[#40281d] flex items-center gap-1.5 cursor-pointer"
                    >
                      <Share2 className="w-3.5 h-3.5 text-[#8b6508]" />
                      <span>Achievement Card</span>
                    </button>
                  )}
                  <button
                    disabled={selectedChallengeCta.disabled}
                    onClick={() => handleStartChallenge(selectedChallenge)}
                    className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] disabled:opacity-50 transition-all flex items-center justify-center gap-2 shadow-xs cursor-pointer active:scale-98"
                  >
                    <span>
                      {isSelectedMasterScope &&
                      isAuthenticated &&
                      !selectedMasterReg &&
                      selectedChallengeCta.action === 'START'
                        ? 'Enter Group ID Above'
                        : selectedChallengeCta.label}
                    </span>
                    <ArrowRight className="w-3.5 h-3.5 text-[#e2a72e]" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Cited Environmental Insight */}
          <div className="p-3.5 rounded-2xl bg-[#fbf7ed] border border-[#eadfce] flex items-start gap-2.5 text-xs text-[#5c463b]">
            <Leaf className="w-4 h-4 text-[#46705b] shrink-0 mt-0.5" />
            <div>
              <strong className="text-[#40281d]">Stay Aware ({dailyFact.source}):</strong>{' '}
              <span>{dailyFact.fact}</span>
            </div>
          </div>
        </div>
      )}

      {/* Scheduled Upcoming Master Challenges (Read-Only Until Start Time) */}
      {upcomingMasterChallenges.length > 0 && (
        <div className="space-y-2.5">
          <h3 className="text-xs font-bold text-[#40281d] uppercase tracking-wider flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-[#8b6508]" />
            <span>Scheduled Master Challenges ({upcomingMasterChallenges.length})</span>
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {upcomingMasterChallenges.map((c) => (
              <div
                key={c.id}
                className="p-4 rounded-2xl bg-[#fffdf8] border border-[#e8ce82] space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-full bg-[#40281d] text-[#e2a72e]">
                      Master Challenge
                    </span>
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#f4df9e]/70 text-[#694c03] border border-[#e8ce82]">
                      {getChallengeRemainingLabel(c)}
                    </span>
                  </div>
                  <span className="text-xs font-bold text-[#8b6508]">
                    +{c.pointsReward || 0} Pts
                  </span>
                </div>
                <h4 className="font-bold text-sm text-[#40281d]">{c.title}</h4>
                <p className="text-[11px] text-[#5c463b]">
                  Opens{' '}
                  <strong>
                    {new Date(getChallengeStartMs(c)).toLocaleString([], {
                      month: 'short',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </strong>{' '}
                  • Closes{' '}
                  {new Date(getChallengeExpirationMs(c)).toLocaleString([], {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </p>
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#78675e]">
                  <Lock className="w-3 h-3 text-[#8b6508]" />
                  <span>Secret Group ID registration and submissions open automatically at start time.</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Peer Review Participation Queue & Obligation Progress (Features 8 & 9) */}
      {showPeerReviewSection && (
        <section
          id="peer-review-section"
          ref={peerReviewSectionRef}
          className="app-card p-5 sm:p-6 border border-[#eadfce] space-y-4"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#eadfce] pb-3">
            <div>
              <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#8b6508]">
                <Scale className="w-3.5 h-3.5 text-[#e2a72e]" />
                <span>Peer Review Verification</span>
              </div>
              <h2 className="font-serif-heading text-lg font-bold text-[#40281d]">
                Community Peer Review Queue
              </h2>
              <p className="text-xs text-[#78675e]">
                Review fellow participants&apos; submissions fairly. Decisions are final once submitted and cannot be edited. In Master Challenges, submissions from your own group are excluded.
              </p>
            </div>
          </div>

          {peerFeedback && (
            <div
              className={`p-3 rounded-xl text-xs flex items-center gap-2 ${
                peerFeedback.type === 'success'
                  ? 'bg-[#dce8d8] border border-[#c4d9bf] text-[#365646]'
                  : 'bg-red-50 border border-red-200 text-red-700'
              }`}
            >
              {peerFeedback.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-[#46705b] flex-shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0" />
              )}
              <span>{peerFeedback.text}</span>
            </div>
          )}

          {/* Mandatory 5-Review Obligation Progress Bars */}
          {obligationEntries.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {obligationEntries.map(([cId, ob]) => {
                const completed = Math.min(ob.completed, ob.required);
                const pct = Math.min(100, Math.round((completed / ob.required) * 100));
                const fulfilled = ob.completed >= ob.required;
                const waitInfo = availabilityWaits[cId];
                return (
                  <div
                    key={cId}
                    className={`p-3.5 rounded-2xl border ${
                      fulfilled || waitInfo?.alreadyReleased
                        ? 'bg-[#dce8d8]/60 border-[#c4d9bf]'
                        : 'bg-[#fbf7ed] border-[#e8ce82]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <span className="text-xs font-bold text-[#40281d] truncate">
                        {ob.challengeTitle}
                      </span>
                      <span
                        className={`text-[10px] font-extrabold px-2 py-0.5 rounded-full shrink-0 ${
                          fulfilled || waitInfo?.alreadyReleased
                            ? 'bg-[#46705b] text-white'
                            : 'bg-[#f4df9e] text-[#694c03]'
                        }`}
                      >
                        {ob.completed} / {ob.required} Reviews
                        {ob.completed > ob.required ? ' (+Extra!)' : ''}
                      </span>
                    </div>
                    <div className="w-full h-2 rounded-full bg-white border border-[#eadfce] overflow-hidden">
                      <div
                        className={`h-full transition-all ${
                          fulfilled || waitInfo?.alreadyReleased ? 'bg-[#46705b]' : 'bg-[#e2a72e]'
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <p className="text-[11px] text-[#5c463b] mt-1.5 flex items-center gap-1">
                      {fulfilled ? (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5 text-[#46705b]" />
                          <span>Requirement met! Earned challenge points unlock automatically, and extra peer reviews earn Community Reviewer badges.</span>
                        </>
                      ) : waitInfo?.alreadyReleased ? (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5 text-[#46705b]" />
                          <span>6-hour availability wait elapsed with no remaining submissions — held points have been released!</span>
                        </>
                      ) : (
                        <>
                          <Lock className="w-3.5 h-3.5 text-[#8b6508]" />
                          <span>
                            Complete {ob.required - ob.completed} more peer review(s) to unlock your challenge points.
                          </span>
                        </>
                      )}
                    </p>
                    {!fulfilled && !waitInfo?.alreadyReleased && waitInfo?.isConstrained && (
                      <div className="mt-2 p-2 rounded-xl bg-white/80 border border-[#e8ce82] text-[10px] text-[#694c03] flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5 text-[#8b6508] shrink-0" />
                        <span>
                          {waitInfo.eligibleForRelease
                            ? '6-hour availability window completed with no additional eligible work during the window — your completed-review points are queued for release.'
                            : waitInfo.availableDuringWindowCount > 0
                            ? `Complete the ${waitInfo.availableDuringWindowCount} available peer submission(s) below first; your 6-hour wait applies once all available work is completed.`
                            : waitInfo.waitStartedAt
                            ? `All currently available reviews completed. Waiting ${waitInfo.waitRemainingLabel} (6-hour window) for additional submissions before releasing completed-review points.`
                            : 'All currently available reviews completed — 6-hour availability wait starts automatically.'}
                        </span>
                      </div>
                    )}
                    {waitInfo?.hasNewWorkAfterDeadline && (
                      <div className="mt-1.5 text-[10px] text-[#365646] font-medium">
                        New submissions arrived after your 6-hour wait expired — your earned points remain qualified for release, and you can review the new work normally.
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Assigned Submissions to Review */}
          {!isAuthenticated ? (
            <div className="p-4 rounded-2xl bg-[#fbf7ed] border border-[#eadfce] text-xs text-[#5c463b] flex flex-col sm:flex-row items-center justify-between gap-3">
              <span>Sign in to inspect fellow members&apos; submissions and complete your 5 peer reviews.</span>
              <button
                type="button"
                onClick={onNavigateToProof}
                className="px-4 py-2 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] cursor-pointer shrink-0"
              >
                Sign In to Review
              </button>
            </div>
          ) : isLoadingQueue ? (
            <div className="py-6 text-center text-xs text-[#78675e]">
              Loading peer review assignments...
            </div>
          ) : queueItems.length === 0 ? (
            <div className="p-4 rounded-2xl bg-[#fbf7ed] border border-[#eadfce] text-xs text-[#78675e] text-center">
              No pending peer submissions need your review right now. Check back soon as new members submit evidence.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {queueItems.map(({ submission: sub, challengeTitle, completedReviews, maxReviews }) => {
                const isVideo =
                  sub.mediaType === 'video' ||
                  Boolean(sub.videoUrl) ||
                  (sub.evidenceUrl && sub.evidenceUrl.startsWith('data:video/'));
                const isBusy = submittingVoteId === sub.id;
                const isPersonal =
                  sub.submissionCategory === 'PERSONAL' ||
                  (!sub.challengeId && sub.submissionCategory !== 'CHALLENGE');
                const ownerName = sub.userName || 'Movement Member';

                return (
                  <div
                    key={sub.id}
                    className="p-4 rounded-2xl bg-[#fffdf8] border border-[#eadfce] shadow-2xs flex flex-col justify-between gap-3"
                  >
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                          <span
                            className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border truncate ${
                              isPersonal
                                ? 'bg-[#dce8d8]/80 text-[#365646] border-[#c4d9bf]'
                                : 'bg-[#f4df9e]/70 text-[#694c03] border-[#e8ce82]'
                            }`}
                          >
                            {isPersonal ? 'Personal Activity (1 Peer Review)' : challengeTitle}
                          </span>
                          {(sub.isMasterChallenge || sub.masterContainerId || sub.parentMasterChallengeId) &&
                            sub.masterGroupName && (
                              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#40281d] text-[#e2a72e] truncate">
                                Cross-Group Review • {sub.masterGroupName}
                              </span>
                            )}
                        </div>
                        <span className="text-[10px] font-bold text-[#78675e] shrink-0">
                          {completedReviews} / {maxReviews} review{maxReviews === 1 ? '' : 's'}
                          {!isPersonal && completedReviews >= maxReviews ? ' • Extra Review' : ''}
                        </span>
                      </div>

                      <div className="flex items-center gap-2 py-1 px-2.5 rounded-xl bg-[#fbf7ed] border border-[#eadfce]">
                        <UserAvatar
                          src={sub.userProfileImageUrl}
                          alt={ownerName}
                          fallbackText={ownerName}
                          imgClassName="w-6 h-6 rounded-full object-cover border border-[#e2a72e]/50 shrink-0"
                          fallbackClassName="w-6 h-6 rounded-full bg-[#40281d] text-[#e2a72e] text-[10px] font-bold flex items-center justify-center shrink-0"
                        />
                        <span className="text-[11px] font-semibold text-[#5c463b] truncate">
                          Submitted by <strong className="text-[#40281d]">{ownerName}</strong>
                        </span>
                      </div>

                      <div className="text-xs font-bold text-[#40281d]">
                        {sub.actionType.replace(/_/g, ' ')}
                      </div>

                      <p className="text-xs text-[#5c463b] leading-relaxed">
                        {sub.description}
                      </p>

                      {sub.integrityFlag?.matchFound && (
                        <div className="p-2 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-900 flex items-start gap-1.5">
                          <AlertCircle className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
                          <span>
                            {sub.integrityFlag.message ||
                              `Similarity notice (${sub.integrityFlag.similarityPercent || 95}% match with an earlier submission). Inspect evidence carefully.`}
                          </span>
                        </div>
                      )}

                      {(sub.proofImageUrl || sub.evidenceUrl || sub.videoUrl) && (
                        <button
                          type="button"
                          onClick={() => setPreviewSubmission(sub)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#fbf7ed] border border-[#eadfce] hover:border-[#e2a72e] text-[11px] font-bold text-[#40281d] cursor-pointer"
                        >
                          {isVideo ? (
                            <Film className="w-3.5 h-3.5 text-[#46705b]" />
                          ) : (
                            <ImageIcon className="w-3.5 h-3.5 text-[#e2a72e]" />
                          )}
                          <span>Inspect Submitted {isVideo ? 'Video' : 'Photo'} Evidence</span>
                        </button>
                      )}
                    </div>

                    <div className="space-y-2 pt-2 border-t border-[#eadfce]">
                      <input
                        type="text"
                        value={peerComments[sub.id] || ''}
                        onChange={(e) =>
                          setPeerComments((prev) => ({ ...prev, [sub.id]: e.target.value }))
                        }
                        placeholder="Optional brief note..."
                        disabled={isBusy}
                        className="w-full px-3 py-1.5 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] placeholder-[#a69888] focus:border-[#e2a72e] focus:outline-hidden"
                      />
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleCastPeerVote(sub.id, 'APPROVE')}
                          className="py-2 px-3 rounded-xl bg-[#46705b] hover:bg-[#365646] disabled:opacity-50 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                        >
                          <ThumbsUp className="w-3.5 h-3.5" />
                          <span>APPROVE</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleCastPeerVote(sub.id, 'REJECT')}
                          className="py-2 px-3 rounded-xl bg-rose-700 hover:bg-rose-800 disabled:opacity-50 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                        >
                          <ThumbsDown className="w-3.5 h-3.5" />
                          <span>REJECT</span>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {previewSubmission && (
        <ImageModal
          isOpen={!!previewSubmission}
          onClose={() => setPreviewSubmission(null)}
          imageUrl={previewSubmission.proofImageUrl || previewSubmission.evidenceUrl || ''}
          videoUrl={previewSubmission.videoUrl}
          mediaType={previewSubmission.mediaType}
          title={`Peer Review Evidence - ${previewSubmission.actionType.replace(/_/g, ' ')}`}
          submitterName={previewSubmission.userName || 'Movement Participant'}
          submittedAt={previewSubmission.submittedAt}
          actionType={previewSubmission.actionType}
          cloudinaryPublicId={previewSubmission.cloudinaryPublicId}
          status={previewSubmission.status}
        />
      )}
      <StartChallengeNoticeModal
        challenge={pendingNoticeChallenge}
        onConfirm={handleConfirmChallengeNotice}
        onCancel={() => setPendingNoticeChallenge(null)}
      />

      {achievementModalChallenge && user && (
        <AchievementCardModal
          isOpen={!!achievementModalChallenge}
          onClose={() => setAchievementModalChallenge(null)}
          user={user}
          headline={`Challenge Verified: ${achievementModalChallenge.title}`}
          subtitle={`Participated in A-ReUse's ${
            isMasterChallenge(achievementModalChallenge)
              ? 'Master Challenge'
              : '7-day movement challenge'
          } (+${achievementModalChallenge.pointsReward} pts reward pool).`}
          achievementKey={`challenge_${achievementModalChallenge.id}`}
          challengeTitle={achievementModalChallenge.title}
          streakCount={user.streakCount || user.verifiedActionsCount}
          onSharedToConnect={() => onChallengeDataUpdated?.()}
        />
      )}
    </div>
  );
};
