import {
  Challenge,
  MasterChallengeRegistration,
  PeerReviewVote,
  ProofSubmission,
} from '../types';
import {
  getMasterContainerId,
  isAnyMasterScopeChallenge,
  isChallengeActive,
} from './challengeUtils';

export function getSubmissionMasterContainerId(
  sub: Partial<ProofSubmission>,
  challengeMap?: Map<string, Challenge>
): string {
  if (sub.masterContainerId) return sub.masterContainerId;
  if (sub.parentMasterChallengeId) return sub.parentMasterChallengeId;
  if (sub.challengeId && challengeMap) {
    const ch = challengeMap.get(sub.challengeId);
    if (ch) return getMasterContainerId(ch);
  }
  return '';
}

export const STANDARD_PEER_REVIEWS = 5;
export const AVAILABILITY_WAIT_HOURS = 6;
export const MIN_VALID_PEER_REVIEWS = 2;
export const ESCALATION_LATE_HOURS = 6;
export const ESCALATION_CRITICAL_HOURS = 12;

export const SIX_HOURS_MS = AVAILABILITY_WAIT_HOURS * 60 * 60 * 1000;
export const TWELVE_HOURS_MS = ESCALATION_CRITICAL_HOURS * 60 * 60 * 1000;

export const SIX_HOUR_NO_REVIEW_LABEL = '6-HOUR LATE — NO PEER REVIEW';
export const TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL = '12-HOUR LATE — INSUFFICIENT REVIEWS';

let serverClockOffsetMs = 0;

export function syncServerClockOffset(serverNowMs?: number): void {
  if (typeof serverNowMs === 'number' && Number.isFinite(serverNowMs) && serverNowMs > 0) {
    serverClockOffsetMs = serverNowMs - Date.now();
  }
}

export function getTrustedNowMs(explicitNowMs?: number): number {
  if (typeof explicitNowMs === 'number' && Number.isFinite(explicitNowMs) && explicitNowMs > 0) {
    return explicitNowMs;
  }
  return Date.now() + serverClockOffsetMs;
}

export function parseTimestampValueMs(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : parsed;
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, any>;
    if (typeof obj.toMillis === 'function') {
      const ms = obj.toMillis();
      return typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
    }
    if (typeof obj.seconds === 'number') {
      const nano = typeof obj.nanoseconds === 'number' ? obj.nanoseconds : 0;
      return obj.seconds * 1000 + Math.floor(nano / 1_000_000);
    }
    if (typeof obj._seconds === 'number') {
      const nano = typeof obj._nanoseconds === 'number' ? obj._nanoseconds : 0;
      return obj._seconds * 1000 + Math.floor(nano / 1_000_000);
    }
  }
  return null;
}

export type SubmissionReviewBucket =
  | 'UNREVIEWED'
  | 'PARTIALLY_REVIEWED'
  | 'FULLY_REVIEWED'
  | 'OVERRIDDEN';

export type EscalationTier =
  | 'NONE'
  | 'LATE_6H'
  | 'ESCALATION_6_PLUS'
  | 'ESCALATION_12H';

export type SubmitterPointsAwardingStatus =
  | 'POINTS_AWARDED'
  | 'POINTS_AWAITING_RELEASE'
  | 'AWAITING_ADMIN_INTERVENTION'
  | 'PENDING_REVIEWS'
  | 'REJECTED_OR_ZERO'
  | 'OVERRIDDEN';

export interface SubmissionMonitoringStatus {
  bucket: SubmissionReviewBucket;
  escalation: EscalationTier;
  completedReviews: number;
  approvalCount: number;
  rejectionCount: number;
  elapsedHours: number;
  elapsedLabel: string;
  isPeerEligible: boolean;
  isPersonal: boolean;
  fallbackEligible: boolean;
  hasIntegrityFlag: boolean;
  // Separate 6-hour & 12-hour Submitter Rules
  submittedAtMs: number;
  sixHourDeadlineAt: string;
  twelveHourDeadlineAt: string;
  isSixHourNoReview: boolean;
  isTwelveHourInsufficientReviews: boolean;
  requiresAdminIntervention: boolean;
  escalationLabel: string | null;
  secondaryEscalationLabel: string | null;
  pointsAwardingStatus: SubmitterPointsAwardingStatus;
}

/**
 * Proportional points formula for peer-reviewed environmental challenge submissions.
 * Minimum denominator is STRICTLY TWO (never 1).
 * Supports both standard (>= 5 reviews) and low-traffic fallback (>= 2 reviews):
 *   (approvals / validReviewCount) * originalChallengePoints
 */
export function calculateProportionalPeerPoints(
  approvals: number,
  validReviewCount: number,
  originalChallengePoints: number
): number {
  const safeApprovals = Math.max(0, Number(approvals) || 0);
  const safeCount = Math.max(0, Number(validReviewCount) || 0);
  const safeOriginal = Math.max(0, Number(originalChallengePoints) || 0);
  if (safeCount < MIN_VALID_PEER_REVIEWS || safeOriginal <= 0) {
    return 0;
  }
  const boundedApprovals = Math.min(safeApprovals, safeCount);
  return Math.round((boundedApprovals / safeCount) * safeOriginal * 100) / 100;
}

export function formatDurationCompact(ms: number): string {
  const safeMs = Math.max(0, ms);
  const totalMinutes = Math.floor(safeMs / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return `${days}d ${remHours}h`;
  }
  if (hours >= 1) {
    return `${hours}h ${mins}m`;
  }
  return `${Math.max(1, mins)}m`;
}

export function getSubmissionAnchorTimestampMs(
  sub: Partial<ProofSubmission>,
  fallbackNowMs: number = getTrustedNowMs()
): number {
  const editCount = Number(sub.editCount || 0);
  if (editCount > 0) {
    const editedMs = parseTimestampValueMs(sub.editedAt);
    if (editedMs !== null) return editedMs;
  }
  const candidates = [
    parseTimestampValueMs(sub.editedAt),
    parseTimestampValueMs(sub.submittedAtServer),
    parseTimestampValueMs(sub.lastSubmittedAt),
    parseTimestampValueMs(sub.submittedAt),
  ];
  for (const ms of candidates) {
    if (ms !== null) return ms;
  }
  return fallbackNowMs;
}

export function classifySubmissionMonitoringState(
  sub: ProofSubmission,
  nowMs: number = getTrustedNowMs()
): SubmissionMonitoringStatus {
  const isPersonal =
    sub.submissionCategory === 'PERSONAL' ||
    (!sub.challengeId && sub.submissionCategory !== 'CHALLENGE');
  const isPeerEligible = isPersonal || sub.peerReviewEnabled === true;

  const completedReviews = Number(
    sub.peerReviewCompletedCount ?? (sub.peerReviewVotes?.length || 0)
  );
  const approvalCount = Number(
    sub.peerReviewApprovalCount ??
      (sub.peerReviewVotes || []).filter((v) => v.decision === 'APPROVE').length
  );
  const rejectionCount = Number(
    sub.peerReviewRejectionCount ??
      (sub.peerReviewVotes || []).filter((v) => v.decision === 'REJECT').length
  );

  const anchorMs = getSubmissionAnchorTimestampMs(sub, nowMs);
  const elapsedMs = Math.max(0, nowMs - anchorMs);
  const elapsedHours = Math.round((elapsedMs / (60 * 60 * 1000)) * 10) / 10;
  const elapsedLabel = formatDurationCompact(elapsedMs);
  const sixHourDeadlineAt = new Date(anchorMs + SIX_HOURS_MS).toISOString();
  const twelveHourDeadlineAt = new Date(anchorMs + TWELVE_HOURS_MS).toISOString();

  let bucket: SubmissionReviewBucket = 'UNREVIEWED';
  if (sub.peerReviewStatus === 'OVERRIDDEN') {
    bucket = 'OVERRIDDEN';
  } else if (isPersonal) {
    bucket = completedReviews >= 1 || sub.status !== 'PENDING' ? 'FULLY_REVIEWED' : 'UNREVIEWED';
  } else if (completedReviews >= STANDARD_PEER_REVIEWS) {
    bucket = 'FULLY_REVIEWED';
  } else if (completedReviews >= 1) {
    bucket = 'PARTIALLY_REVIEWED';
  } else {
    bucket = 'UNREVIEWED';
  }

  const isPendingPeer =
    sub.peerReviewStatus !== 'OVERRIDDEN' &&
    sub.status === 'PENDING' &&
    (isPersonal ? completedReviews < 1 : Boolean(sub.peerReviewEnabled));

  // Submitter 6-hour rule: 0 reviews after 6 hours -> "6-HOUR LATE — NO PEER REVIEW"
  const isSixHourNoReview =
    isPendingPeer && completedReviews === 0 && elapsedMs >= SIX_HOURS_MS;

  // Submitter 12-hour rule: fewer than TWO reviews after 12 hours -> "12-HOUR LATE — INSUFFICIENT REVIEWS"
  // (For Personal actions that require 1 review, 0 < 2 after 12h is also flagged)
  const isTwelveHourInsufficientReviews =
    isPendingPeer &&
    completedReviews < MIN_VALID_PEER_REVIEWS &&
    elapsedMs >= TWELVE_HOURS_MS;

  let escalation: EscalationTier = 'NONE';
  let escalationLabel: string | null = null;
  let secondaryEscalationLabel: string | null = null;

  if (isPendingPeer) {
    if (isTwelveHourInsufficientReviews) {
      escalation = 'ESCALATION_12H';
      escalationLabel = TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL;
      if (isSixHourNoReview) {
        secondaryEscalationLabel = SIX_HOUR_NO_REVIEW_LABEL;
      }
    } else if (isSixHourNoReview) {
      escalation = 'ESCALATION_6_PLUS';
      escalationLabel = SIX_HOUR_NO_REVIEW_LABEL;
    } else if (
      !isPersonal &&
      completedReviews < MIN_VALID_PEER_REVIEWS &&
      elapsedMs >= SIX_HOURS_MS
    ) {
      escalation = 'ESCALATION_6_PLUS';
      escalationLabel = '6h+ Insufficient Reviews (1/2 min)';
    } else if (
      !isPersonal &&
      completedReviews >= MIN_VALID_PEER_REVIEWS &&
      completedReviews < STANDARD_PEER_REVIEWS &&
      elapsedMs >= SIX_HOURS_MS
    ) {
      escalation = 'LATE_6H';
      escalationLabel = '6h+ Eligible for 2+ Review Fallback';
    }
  }

  const fallbackEligible =
    !isPersonal &&
    Boolean(sub.peerReviewEnabled) &&
    sub.peerReviewStatus !== 'OVERRIDDEN' &&
    sub.status === 'PENDING' &&
    elapsedMs >= SIX_HOURS_MS &&
    completedReviews >= MIN_VALID_PEER_REVIEWS &&
    completedReviews < STANDARD_PEER_REVIEWS;

  const requiresAdminIntervention =
    isSixHourNoReview || isTwelveHourInsufficientReviews;

  let pointsAwardingStatus: SubmitterPointsAwardingStatus = 'PENDING_REVIEWS';
  if (sub.peerReviewStatus === 'OVERRIDDEN') {
    pointsAwardingStatus = 'OVERRIDDEN';
  } else if (
    sub.pointsEntitlementStatus === 'CREDITED' ||
    (sub.status === 'APPROVED' && Number(sub.creditedPoints ?? sub.pointsAwarded ?? 0) > 0)
  ) {
    pointsAwardingStatus = 'POINTS_AWARDED';
  } else if (
    sub.pointsEntitlementStatus === 'PENDING_OBLIGATION' ||
    sub.peerReviewStatus === 'AWAITING_OBLIGATION'
  ) {
    pointsAwardingStatus = 'POINTS_AWAITING_RELEASE';
  } else if (requiresAdminIntervention) {
    pointsAwardingStatus = 'AWAITING_ADMIN_INTERVENTION';
  } else if (sub.status === 'REJECTED') {
    pointsAwardingStatus = 'REJECTED_OR_ZERO';
  }

  const hasIntegrityFlag = Boolean(sub.integrityFlag?.matchFound);

  return {
    bucket,
    escalation,
    completedReviews,
    approvalCount,
    rejectionCount,
    elapsedHours,
    elapsedLabel,
    isPeerEligible,
    isPersonal,
    fallbackEligible,
    hasIntegrityFlag,
    submittedAtMs: anchorMs,
    sixHourDeadlineAt,
    twelveHourDeadlineAt,
    isSixHourNoReview,
    isTwelveHourInsufficientReviews,
    requiresAdminIntervention,
    escalationLabel,
    secondaryEscalationLabel,
    pointsAwardingStatus,
  };
}

export type ReviewerAvailabilityStatusCode =
  | 'COMPLETED_REQUIRED'
  | 'RELEASED_AFTER_WAIT'
  | 'WAIT_DEADLINE_REACHED'
  | 'AWAITING_ADDITIONAL_WORK'
  | 'COMPLETE_AVAILABLE_FIRST'
  | 'IN_PROGRESS';

export interface ReviewerAvailabilityWaitInfo {
  challengeId: string;
  challengeTitle: string;
  completedReviews: number;
  requiredReviews: number;
  availableSubmissionsCount: number;
  availableDuringWindowCount: number;
  availableAfterWindowCount: number;
  hasHeldSubmissions: boolean;
  isConstrained: boolean;
  completedAllAvailable: boolean;
  hasNewWorkAfterDeadline: boolean;
  waitStartedAt?: string;
  waitDeadlineAt?: string;
  releasedAt?: string;
  waitElapsedMs: number;
  waitRemainingMs: number;
  waitRemainingLabel: string;
  eligibleForRelease: boolean;
  alreadyReleased: boolean;
  statusCode: ReviewerAvailabilityStatusCode;
}

export function computeReviewerAvailabilityWaitInfo(
  challengeId: string,
  challengeTitle: string,
  completedReviews: number,
  availableSubmissionsCount: number,
  userHeldChallengeSubs: ProofSubmission[],
  nowMs: number = getTrustedNowMs(),
  availableSubmissionAnchorsMs?: number[]
): ReviewerAvailabilityWaitInfo {
  const requiredReviews = STANDARD_PEER_REVIEWS;
  const remainingNeeded = Math.max(0, requiredReviews - completedReviews);
  const releasedTimes = userHeldChallengeSubs
    .map((s) => parseTimestampValueMs(s.peerReviewAvailabilityReleasedAt))
    .filter((ms): ms is number => ms !== null)
    .sort((a, b) => a - b);
  const alreadyReleased = releasedTimes.length > 0;
  const activeHeld = userHeldChallengeSubs.filter(
    (s) =>
      s.pointsEntitlementStatus === 'PENDING_OBLIGATION' ||
      (s.status === 'PENDING' && s.peerReviewEnabled === true && !s.peerReviewAvailabilityReleasedAt)
  );
  const hasHeldSubmissions = userHeldChallengeSubs.some(
    (s) => s.pointsEntitlementStatus === 'PENDING_OBLIGATION'
  );
  const completedAllAvailable = availableSubmissionsCount === 0;
  const isConstrained =
    remainingNeeded > 0 && availableSubmissionsCount < remainingNeeded;

  const startTimes = userHeldChallengeSubs
    .map(
      (s) =>
        parseTimestampValueMs(s.peerReviewAvailabilityWaitStartedAtServer) ??
        parseTimestampValueMs(s.peerReviewAvailabilityWaitStartedAt)
    )
    .filter((ms): ms is number => ms !== null)
    .sort((a, b) => a - b);

  const earliestWaitStartMs = startTimes.length > 0 ? startTimes[0] : null;
  const waitDeadlineMs =
    earliestWaitStartMs !== null ? earliestWaitStartMs + SIX_HOURS_MS : null;

  let availableDuringWindowCount = availableSubmissionsCount;
  let availableAfterWindowCount = 0;
  if (waitDeadlineMs !== null && Array.isArray(availableSubmissionAnchorsMs)) {
    availableDuringWindowCount = availableSubmissionAnchorsMs.filter(
      (ms) => ms <= waitDeadlineMs
    ).length;
    availableAfterWindowCount = availableSubmissionAnchorsMs.filter(
      (ms) => ms > waitDeadlineMs
    ).length;
  }

  const waitElapsedMs =
    earliestWaitStartMs !== null ? Math.max(0, nowMs - earliestWaitStartMs) : 0;
  const waitRemainingMs =
    earliestWaitStartMs !== null ? Math.max(0, SIX_HOURS_MS - waitElapsedMs) : SIX_HOURS_MS;

  const hasNewWorkAfterDeadline =
    waitDeadlineMs !== null &&
    nowMs >= waitDeadlineMs &&
    availableDuringWindowCount === 0 &&
    availableAfterWindowCount > 0;

  // Reviewer eligibility for 6-hour wait release:
  // If reviewer completed all available work and 6 hours elapsed with NO work arriving BEFORE the 6h deadline,
  // they qualify even if new work arrives AFTER the 6h deadline!
  const eligibleForRelease =
    (hasHeldSubmissions || activeHeld.length > 0) &&
    !alreadyReleased &&
    completedReviews < requiredReviews &&
    earliestWaitStartMs !== null &&
    waitElapsedMs >= SIX_HOURS_MS &&
    availableDuringWindowCount === 0;

  let statusCode: ReviewerAvailabilityStatusCode = 'IN_PROGRESS';
  if (completedReviews >= requiredReviews) {
    statusCode = 'COMPLETED_REQUIRED';
  } else if (alreadyReleased) {
    statusCode = 'RELEASED_AFTER_WAIT';
  } else if (eligibleForRelease) {
    statusCode = 'WAIT_DEADLINE_REACHED';
  } else if (availableDuringWindowCount > 0 && isConstrained) {
    statusCode = 'COMPLETE_AVAILABLE_FIRST';
  } else if (earliestWaitStartMs !== null || availableSubmissionsCount === 0) {
    statusCode = 'AWAITING_ADDITIONAL_WORK';
  }

  return {
    challengeId,
    challengeTitle,
    completedReviews,
    requiredReviews,
    availableSubmissionsCount,
    availableDuringWindowCount,
    availableAfterWindowCount,
    hasHeldSubmissions,
    isConstrained,
    completedAllAvailable,
    hasNewWorkAfterDeadline,
    ...(earliestWaitStartMs !== null
      ? { waitStartedAt: new Date(earliestWaitStartMs).toISOString() }
      : {}),
    ...(waitDeadlineMs !== null
      ? { waitDeadlineAt: new Date(waitDeadlineMs).toISOString() }
      : {}),
    ...(releasedTimes.length > 0
      ? { releasedAt: new Date(releasedTimes[0]).toISOString() }
      : {}),
    waitElapsedMs,
    waitRemainingMs,
    waitRemainingLabel: formatDurationCompact(waitRemainingMs),
    eligibleForRelease,
    alreadyReleased,
    statusCode,
  };
}

export interface SubmitterMonitoringItem {
  submission: ProofSubmission;
  monitoring: SubmissionMonitoringStatus;
  challengeTitle: string;
}

export interface ReviewerAdminMonitoringItem {
  userId: string;
  userName: string;
  userEmail: string;
  challengeId: string;
  challengeTitle: string;
  completedReviews: number;
  requiredReviews: number;
  availableEligibleCount: number;
  heldSubmissionsCount: number;
  pointsAwaitingRelease: number;
  pointsAlreadyAwarded: number;
  waitInfo: ReviewerAvailabilityWaitInfo;
}

export interface AdminPeerReviewMonitoringSummary {
  // Strictly separate Submitter Workflow vs Reviewer Workflow
  submitters: {
    sixHourNoReview: SubmitterMonitoringItem[];
    twelveHourInsufficient: SubmitterMonitoringItem[];
    awaitingIntervention: SubmitterMonitoringItem[];
    pointsAwaitingRelease: SubmitterMonitoringItem[];
    pointsAwarded: SubmitterMonitoringItem[];
    counts: {
      sixHourNoReview: number;
      twelveHourInsufficient: number;
      awaitingIntervention: number;
      pointsAwaitingRelease: number;
      pointsAwarded: number;
    };
  };
  reviewers: {
    items: ReviewerAdminMonitoringItem[];
    awaitingAdditionalWork: ReviewerAdminMonitoringItem[];
    reachedSixHourDeadline: ReviewerAdminMonitoringItem[];
    releasedAfterWait: ReviewerAdminMonitoringItem[];
    completedRequired: ReviewerAdminMonitoringItem[];
    counts: {
      awaitingAdditionalWork: number;
      reachedSixHourDeadline: number;
      releasedAfterWait: number;
      completedRequired: number;
    };
  };
}

/**
 * Pure client-side aggregation over already-fetched submissions + challenges (0 extra Firestore reads).
 * Keeps Submitter 6h/12h rules strictly separate from Reviewer 5-review / 6h wait rules.
 */
export function buildAdminPeerReviewMonitoringSummary(
  submissions: ProofSubmission[],
  challenges: Challenge[],
  nowMs: number = getTrustedNowMs()
): AdminPeerReviewMonitoringSummary {
  const challengeMap = new Map<string, Challenge>();
  challenges.forEach((c) => {
    if (c?.id) challengeMap.set(c.id, c);
  });

  const isPeerChallengeSub = (s: ProofSubmission): boolean => {
    const isChallengeSub = s.submissionCategory === 'CHALLENGE' || Boolean(s.challengeId);
    if (!isChallengeSub) return false;
    const ch = s.challengeId ? challengeMap.get(s.challengeId) : undefined;
    return ch ? ch.peerReviewEnabled === true : s.peerReviewEnabled === true;
  };

  const sixHourNoReview: SubmitterMonitoringItem[] = [];
  const twelveHourInsufficient: SubmitterMonitoringItem[] = [];
  const awaitingIntervention: SubmitterMonitoringItem[] = [];
  const pointsAwaitingRelease: SubmitterMonitoringItem[] = [];
  const pointsAwarded: SubmitterMonitoringItem[] = [];

  for (const s of submissions) {
    const monitoring = classifySubmissionMonitoringState(s, nowMs);
    if (!monitoring.isPeerEligible) continue;
    const isChallengeSub = !monitoring.isPersonal && Boolean(s.challengeId);
    if (isChallengeSub && !isPeerChallengeSub(s) && s.peerReviewEnabled !== true) continue;

    const item: SubmitterMonitoringItem = {
      submission: s,
      monitoring,
      challengeTitle: monitoring.isPersonal
        ? 'Personal Activity'
        : s.challengeTitle || challengeMap.get(s.challengeId || '')?.title || 'Challenge',
    };

    if (monitoring.isSixHourNoReview) {
      sixHourNoReview.push(item);
    }
    if (monitoring.isTwelveHourInsufficientReviews) {
      twelveHourInsufficient.push(item);
    }
    if (monitoring.requiresAdminIntervention) {
      awaitingIntervention.push(item);
    }
    if (monitoring.pointsAwardingStatus === 'POINTS_AWAITING_RELEASE') {
      pointsAwaitingRelease.push(item);
    }
    if (monitoring.pointsAwardingStatus === 'POINTS_AWARDED') {
      pointsAwarded.push(item);
    }
  }

  // Reviewer Workflow grouped by (userId, challengeId) for peer-review challenges
  const peerSubsByChallenge = new Map<string, ProofSubmission[]>();
  const userIdentityMap = new Map<string, { name: string; email: string }>();
  const votesByReviewerChallenge = new Map<string, Set<string>>();
  const participantKeys = new Set<string>();

  for (const s of submissions) {
    if (s.userId) {
      userIdentityMap.set(s.userId, {
        name: s.userName || userIdentityMap.get(s.userId)?.name || 'Participant',
        email: s.userEmail || userIdentityMap.get(s.userId)?.email || '',
      });
    }
    if (!isPeerChallengeSub(s) || !s.challengeId) continue;

    const arr = peerSubsByChallenge.get(s.challengeId) || [];
    arr.push(s);
    peerSubsByChallenge.set(s.challengeId, arr);

    if (s.userId) {
      participantKeys.add(`${s.userId}::${s.challengeId}`);
    }

    for (const v of s.peerReviewVotes || []) {
      if (!v?.reviewerId) continue;
      if (v.reviewerName && !userIdentityMap.has(v.reviewerId)) {
        userIdentityMap.set(v.reviewerId, {
          name: v.reviewerName,
          email: '',
        });
      }
      const key = `${v.reviewerId}::${s.challengeId}`;
      participantKeys.add(key);
      const set = votesByReviewerChallenge.get(key) || new Set<string>();
      set.add(s.id);
      votesByReviewerChallenge.set(key, set);
    }
  }

  const reviewerItems: ReviewerAdminMonitoringItem[] = [];
  for (const key of participantKeys) {
    const [reviewerUid, cId] = key.split('::');
    const chSubs = peerSubsByChallenge.get(cId) || [];
    const ch = challengeMap.get(cId);
    const chTitle = ch?.title || chSubs[0]?.challengeTitle || 'Challenge';
    const votedSet = votesByReviewerChallenge.get(key) || new Set<string>();
    const completedReviews = votedSet.size;

    const userOwnChallengeSubs = chSubs.filter((s) => s.userId === reviewerUid);
    if (userOwnChallengeSubs.length === 0 && completedReviews === 0) continue;

    // Infer reviewer's Master group if they submitted inside a Master Challenge
    const reviewerMasterGroup =
      userOwnChallengeSubs.find((s) => Boolean(s.masterGroupId))?.masterGroupId || '';

    const availableForReviewer = chSubs.filter((s) => {
      if (s.userId === reviewerUid) return false;
      if (s.peerReviewStatus === 'OVERRIDDEN' || s.peerReviewEnabled !== true) return false;
      if (votedSet.has(s.id)) return false;
      const isMasterSub =
        s.isMasterChallenge === true ||
        Boolean(s.masterContainerId || s.parentMasterChallengeId) ||
        isAnyMasterScopeChallenge(ch);
      if (isMasterSub && reviewerMasterGroup && s.masterGroupId === reviewerMasterGroup) {
        return false;
      }
      return true;
    });

    const availableAnchors = availableForReviewer.map((s) =>
      getSubmissionAnchorTimestampMs(s, nowMs)
    );
    const waitInfo = computeReviewerAvailabilityWaitInfo(
      cId,
      chTitle,
      completedReviews,
      availableForReviewer.length,
      userOwnChallengeSubs,
      nowMs,
      availableAnchors
    );

    const heldSubs = userOwnChallengeSubs.filter(
      (s) =>
        s.pointsEntitlementStatus === 'PENDING_OBLIGATION' ||
        s.peerReviewStatus === 'AWAITING_OBLIGATION'
    );
    const pointsAwaitingReleaseVal = heldSubs.reduce(
      (sum, s) => sum + Number(s.calculatedPeerPoints || 0),
      0
    );
    const pointsAlreadyAwardedVal = userOwnChallengeSubs
      .filter((s) => s.pointsEntitlementStatus === 'CREDITED')
      .reduce((sum, s) => sum + Number(s.creditedPoints ?? s.pointsAwarded ?? 0), 0);

    const idInfo = userIdentityMap.get(reviewerUid) || { name: 'Participant', email: '' };
    reviewerItems.push({
      userId: reviewerUid,
      userName: idInfo.name,
      userEmail: idInfo.email,
      challengeId: cId,
      challengeTitle: chTitle,
      completedReviews,
      requiredReviews: STANDARD_PEER_REVIEWS,
      availableEligibleCount: availableForReviewer.length,
      heldSubmissionsCount: heldSubs.length,
      pointsAwaitingRelease: Math.round(pointsAwaitingReleaseVal * 100) / 100,
      pointsAlreadyAwarded: Math.round(pointsAlreadyAwardedVal * 100) / 100,
      waitInfo,
    });
  }

  reviewerItems.sort((a, b) => {
    const rank = (item: ReviewerAdminMonitoringItem) => {
      if (item.waitInfo.statusCode === 'WAIT_DEADLINE_REACHED') return 0;
      if (item.waitInfo.statusCode === 'AWAITING_ADDITIONAL_WORK') return 1;
      if (item.waitInfo.statusCode === 'COMPLETE_AVAILABLE_FIRST') return 2;
      if (item.waitInfo.statusCode === 'RELEASED_AFTER_WAIT') return 3;
      if (item.waitInfo.statusCode === 'IN_PROGRESS') return 4;
      return 5;
    };
    const rDiff = rank(a) - rank(b);
    if (rDiff !== 0) return rDiff;
    return b.heldSubmissionsCount - a.heldSubmissionsCount;
  });

  const awaitingAdditionalWork = reviewerItems.filter(
    (r) =>
      r.waitInfo.statusCode === 'AWAITING_ADDITIONAL_WORK' ||
      r.waitInfo.statusCode === 'COMPLETE_AVAILABLE_FIRST'
  );
  const reachedSixHourDeadline = reviewerItems.filter(
    (r) => r.waitInfo.statusCode === 'WAIT_DEADLINE_REACHED'
  );
  const releasedAfterWait = reviewerItems.filter(
    (r) => r.waitInfo.statusCode === 'RELEASED_AFTER_WAIT'
  );
  const completedRequired = reviewerItems.filter(
    (r) => r.waitInfo.statusCode === 'COMPLETED_REQUIRED'
  );

  return {
    submitters: {
      sixHourNoReview,
      twelveHourInsufficient,
      awaitingIntervention,
      pointsAwaitingRelease,
      pointsAwarded,
      counts: {
        sixHourNoReview: sixHourNoReview.length,
        twelveHourInsufficient: twelveHourInsufficient.length,
        awaitingIntervention: awaitingIntervention.length,
        pointsAwaitingRelease: pointsAwaitingRelease.length,
        pointsAwarded: pointsAwarded.length,
      },
    },
    reviewers: {
      items: reviewerItems,
      awaitingAdditionalWork,
      reachedSixHourDeadline,
      releasedAfterWait,
      completedRequired,
      counts: {
        awaitingAdditionalWork: awaitingAdditionalWork.length,
        reachedSixHourDeadline: reachedSixHourDeadline.length,
        releasedAfterWait: releasedAfterWait.length,
        completedRequired: completedRequired.length,
      },
    },
  };
}

export interface PeerReviewFilterParams {
  submissions: ProofSubmission[];
  ownSubmissions: ProofSubmission[];
  ownVotes: Array<PeerReviewVote & { submissionId: string; challengeId: string }>;
  challenges: Challenge[];
  myMasterRegs: MasterChallengeRegistration[];
  selfIds: Set<string>;
  selfEmails: Set<string>;
  challengeIdFilter?: string;
  nowMs?: number;
}

export function selectEligiblePeerReviewChallengeIds(params: {
  challenges: Challenge[];
  ownSubmissions: ProofSubmission[];
  ownVotes: Array<PeerReviewVote & { submissionId: string; challengeId: string }>;
  selfIds: Set<string>;
  challengeIdFilter?: string;
  nowMs?: number;
}): {
  eligibleChallengeIds: string[];
  heldObligationChallengeIds: Set<string>;
} {
  const nowMs = params.nowMs ?? getTrustedNowMs();
  const challengeMap = new Map<string, Challenge>();
  params.challenges.forEach((c) => {
    if (c?.id) challengeMap.set(c.id, c);
  });

  const voteCountByChallenge = new Map<string, number>();
  for (const v of params.ownVotes) {
    if (!v?.challengeId || !params.selfIds.has(v.reviewerId)) continue;
    voteCountByChallenge.set(v.challengeId, (voteCountByChallenge.get(v.challengeId) || 0) + 1);
  }

  const heldObligationChallengeIds = new Set<string>();
  for (const s of params.ownSubmissions) {
    if (!s?.challengeId || s.peerReviewEnabled !== true) continue;
    const ch = challengeMap.get(s.challengeId);
    if (!ch || ch.peerReviewEnabled !== true) continue;
    const isHeldOrPending =
      s.pointsEntitlementStatus === 'PENDING_OBLIGATION' ||
      s.peerReviewStatus === 'AWAITING_OBLIGATION' ||
      s.status === 'PENDING';
    if (isHeldOrPending && (voteCountByChallenge.get(s.challengeId) || 0) < STANDARD_PEER_REVIEWS) {
      heldObligationChallengeIds.add(s.challengeId);
    }
  }

  const eligibleSet = new Set<string>();
  for (const ch of params.challenges) {
    if (!ch?.id || ch.peerReviewEnabled !== true) continue;
    if (params.challengeIdFilter) {
      if (ch.id === params.challengeIdFilter) {
        eligibleSet.add(ch.id);
      }
      continue;
    }
    const parentMaster = ch.parentMasterChallengeId
      ? challengeMap.get(ch.parentMasterChallengeId)
      : null;
    const isParentActive = !parentMaster || isChallengeActive(parentMaster, nowMs);
    if ((isChallengeActive(ch, nowMs) && isParentActive) || heldObligationChallengeIds.has(ch.id)) {
      eligibleSet.add(ch.id);
    }
  }

  return {
    eligibleChallengeIds: Array.from(eligibleSet),
    heldObligationChallengeIds,
  };
}

export function filterAndSortPeerReviewCandidates(params: PeerReviewFilterParams): {
  eligibleToReview: ProofSubmission[];
  obligations: Record<string, { completed: number; required: number; challengeTitle: string }>;
  eligibleChallengeIds: string[];
} {
  const {
    submissions,
    ownSubmissions,
    ownVotes,
    challenges,
    myMasterRegs,
    selfIds,
    selfEmails,
    challengeIdFilter,
    nowMs = getTrustedNowMs(),
  } = params;

  const isOwnSub = (s: ProofSubmission) =>
    selfIds.has(s.userId) ||
    (Boolean(s.userEmail) && selfEmails.has(s.userEmail.toLowerCase().trim()));

  const challengeMap = new Map<string, Challenge>();
  challenges.forEach((c) => {
    if (c?.id) challengeMap.set(c.id, c);
  });

  const myMasterRegByChallenge = new Map<string, MasterChallengeRegistration>();
  myMasterRegs.forEach((reg) => {
    if (reg?.challengeId) {
      myMasterRegByChallenge.set(reg.challengeId, reg);
    }
  });

  const { eligibleChallengeIds } = selectEligiblePeerReviewChallengeIds({
    challenges,
    ownSubmissions,
    ownVotes,
    selfIds,
    challengeIdFilter,
    nowMs,
  });
  const eligibleChallengeSet = new Set<string>(eligibleChallengeIds);

  const obligations: Record<string, { completed: number; required: number; challengeTitle: string }> = {};
  const myParticipatedChallengeIds = new Set<string>();
  [...ownSubmissions, ...submissions].forEach((s) => {
    if (isOwnSub(s) && s.challengeId) {
      const ch = challengeMap.get(s.challengeId);
      if (s.peerReviewEnabled === true && ch?.peerReviewEnabled === true) {
        myParticipatedChallengeIds.add(s.challengeId);
      }
    }
  });

  for (const cId of myParticipatedChallengeIds) {
    const ch = challengeMap.get(cId);
    const completed = ownVotes.filter(
      (v) => selfIds.has(v.reviewerId) && v.challengeId === cId
    ).length;
    obligations[cId] = {
      completed,
      required: STANDARD_PEER_REVIEWS,
      challengeTitle: ch?.title || 'Challenge',
    };
  }

  const votedSubIds = new Set<string>();
  ownVotes.forEach((v) => {
    if (v?.submissionId && selfIds.has(v.reviewerId)) {
      votedSubIds.add(v.submissionId);
    }
  });

  const eligibleToReview = submissions
    .filter((s) => {
      if (!s?.id || isOwnSub(s)) return false;
      if (s.peerReviewStatus === 'OVERRIDDEN') return false;

      const isPersonal =
        s.submissionCategory === 'PERSONAL' || (!s.challengeId && s.submissionCategory !== 'CHALLENGE');
      const completed = s.peerReviewCompletedCount ?? (s.peerReviewVotes?.length || 0);

      if (isPersonal) {
        if (challengeIdFilter) return false;
        if (s.status !== 'PENDING') return false;
        if (completed >= 1) return false;
      } else {
        const ch = challengeMap.get(s.challengeId || '');
        if (!s.peerReviewEnabled || !s.challengeId || ch?.peerReviewEnabled !== true) return false;
        if (challengeIdFilter && s.challengeId !== challengeIdFilter) return false;
        if (!eligibleChallengeSet.has(s.challengeId)) return false;

        const containerId = getSubmissionMasterContainerId(s, challengeMap);
        const isMasterScope =
          Boolean(containerId) || isAnyMasterScopeChallenge(ch) || s.isMasterChallenge === true;
        if (isMasterScope) {
          const regKey = containerId || s.challengeId;
          const myReg = myMasterRegByChallenge.get(regKey);
          if (!myReg || !s.masterGroupId || myReg.groupRecordId === s.masterGroupId) {
            return false;
          }
        }
      }

      const alreadyVoted =
        votedSubIds.has(s.id) ||
        (s.peerReviewVotes || []).some((v) => selfIds.has(v.reviewerId));
      return !alreadyVoted;
    })
    .sort((a, b) => {
      const countA = a.peerReviewCompletedCount ?? (a.peerReviewVotes?.length || 0);
      const countB = b.peerReviewCompletedCount ?? (b.peerReviewVotes?.length || 0);
      const under5A = countA < STANDARD_PEER_REVIEWS ? 0 : 1;
      const under5B = countB < STANDARD_PEER_REVIEWS ? 0 : 1;
      if (under5A !== under5B) return under5A - under5B;
      if (countA !== countB) return countA - countB;
      return getSubmissionAnchorTimestampMs(a, nowMs) - getSubmissionAnchorTimestampMs(b, nowMs);
    });

  return { eligibleToReview, obligations, eligibleChallengeIds };
}
