import { ProofSubmission } from '../types';

export const STANDARD_PEER_REVIEWS = 5;
export const AVAILABILITY_WAIT_HOURS = 6;
export const MIN_VALID_PEER_REVIEWS = 2;
export const ESCALATION_LATE_HOURS = 6;
export const ESCALATION_CRITICAL_HOURS = 12;

export const SIX_HOURS_MS = AVAILABILITY_WAIT_HOURS * 60 * 60 * 1000;
export const TWELVE_HOURS_MS = ESCALATION_CRITICAL_HOURS * 60 * 60 * 1000;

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
}

/**
 * Proportional points formula for peer-reviewed environmental challenge submissions.
 * Supports both full (>= 5 reviews) and verified low-traffic fallback (>= 2 reviews):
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

export function getSubmissionAnchorTimestampMs(sub: Partial<ProofSubmission>): number {
  const raw = sub.editedAt || sub.lastSubmittedAt || sub.submittedAt;
  const parsed = raw ? Date.parse(raw) : NaN;
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

export function classifySubmissionMonitoringState(
  sub: ProofSubmission,
  nowMs: number = Date.now()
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

  const anchorMs = getSubmissionAnchorTimestampMs(sub);
  const elapsedMs = Math.max(0, nowMs - anchorMs);
  const elapsedHours = Math.round((elapsedMs / (60 * 60 * 1000)) * 10) / 10;
  const elapsedLabel = formatDurationCompact(elapsedMs);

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

  let escalation: EscalationTier = 'NONE';
  const targetMin = isPersonal ? 1 : STANDARD_PEER_REVIEWS;

  if (
    sub.peerReviewStatus !== 'OVERRIDDEN' &&
    completedReviews < targetMin &&
    (isPersonal ? sub.status === 'PENDING' : Boolean(sub.peerReviewEnabled))
  ) {
    if (elapsedMs >= TWELVE_HOURS_MS) {
      escalation = 'ESCALATION_12H';
    } else if (elapsedMs >= SIX_HOURS_MS) {
      escalation = completedReviews < MIN_VALID_PEER_REVIEWS ? 'ESCALATION_6_PLUS' : 'LATE_6H';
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

  const hasIntegrityFlag = Boolean(
    sub.integrityFlag?.matchFound && sub.integrityFlag?.severity !== 'INFO'
  ) || Boolean(sub.integrityFlag?.matchFound);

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
  };
}

export interface ReviewerAvailabilityWaitInfo {
  challengeId: string;
  challengeTitle: string;
  completedReviews: number;
  requiredReviews: number;
  availableSubmissionsCount: number;
  hasHeldSubmissions: boolean;
  isConstrained: boolean;
  waitStartedAt?: string;
  waitElapsedMs: number;
  waitRemainingMs: number;
  waitRemainingLabel: string;
  eligibleForRelease: boolean;
  alreadyReleased: boolean;
}

export function computeReviewerAvailabilityWaitInfo(
  challengeId: string,
  challengeTitle: string,
  completedReviews: number,
  availableSubmissionsCount: number,
  userHeldChallengeSubs: ProofSubmission[],
  nowMs: number = Date.now()
): ReviewerAvailabilityWaitInfo {
  const requiredReviews = STANDARD_PEER_REVIEWS;
  const remainingNeeded = Math.max(0, requiredReviews - completedReviews);
  const alreadyReleased = userHeldChallengeSubs.some((s) =>
    Boolean(s.peerReviewAvailabilityReleasedAt)
  );
  const activeHeld = userHeldChallengeSubs.filter(
    (s) => s.pointsEntitlementStatus === 'PENDING_OBLIGATION'
  );
  const hasHeldSubmissions = activeHeld.length > 0;
  const isConstrained =
    remainingNeeded > 0 && availableSubmissionsCount < remainingNeeded;

  const startTimes = userHeldChallengeSubs
    .map((s) => s.peerReviewAvailabilityWaitStartedAt)
    .filter((v): v is string => Boolean(v))
    .map((v) => Date.parse(v))
    .filter((ms) => !Number.isNaN(ms))
    .sort((a, b) => a - b);

  const earliestWaitStartMs = startTimes.length > 0 ? startTimes[0] : null;
  const waitElapsedMs =
    earliestWaitStartMs !== null ? Math.max(0, nowMs - earliestWaitStartMs) : 0;
  const waitRemainingMs = Math.max(0, SIX_HOURS_MS - waitElapsedMs);
  const eligibleForRelease =
    hasHeldSubmissions &&
    !alreadyReleased &&
    earliestWaitStartMs !== null &&
    waitElapsedMs >= SIX_HOURS_MS &&
    availableSubmissionsCount === 0;

  return {
    challengeId,
    challengeTitle,
    completedReviews,
    requiredReviews,
    availableSubmissionsCount,
    hasHeldSubmissions,
    isConstrained,
    ...(earliestWaitStartMs !== null
      ? { waitStartedAt: new Date(earliestWaitStartMs).toISOString() }
      : {}),
    waitElapsedMs,
    waitRemainingMs,
    waitRemainingLabel: formatDurationCompact(waitRemainingMs),
    eligibleForRelease,
    alreadyReleased,
  };
}
