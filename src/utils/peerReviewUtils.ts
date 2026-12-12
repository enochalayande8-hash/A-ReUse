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
  const nowMs = params.nowMs ?? Date.now();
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
    nowMs = Date.now(),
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
      return new Date(a.submittedAt || 0).getTime() - new Date(b.submittedAt || 0).getTime();
    });

  return { eligibleToReview, obligations, eligibleChallengeIds };
}
