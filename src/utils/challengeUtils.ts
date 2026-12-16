import { Challenge, MembershipCategory, ProofSubmission, User } from '../types';

export const CHALLENGE_DURATION_DAYS = 7;
export const SEVEN_DAYS_MS = CHALLENGE_DURATION_DAYS * 24 * 60 * 60 * 1000;
export const EXPIRING_SOON_WINDOW_MS = 24 * 60 * 60 * 1000;
export const INELIGIBLE_CHALLENGE_MESSAGE = 'You are not eligible to participate in this challenge.';

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function formatLocalDateInputValue(value?: string | number | Date): string {
  if (typeof value === 'string' && DATE_ONLY_PATTERN.test(value.trim())) {
    return value.trim();
  }
  const d =
    value instanceof Date
      ? value
      : value !== undefined && value !== null && value !== ''
      ? new Date(value)
      : new Date();
  if (Number.isNaN(d.getTime())) {
    const fallback = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${fallback.getFullYear()}-${pad(fallback.getMonth() + 1)}-${pad(fallback.getDate())}`;
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function parseStartTimestamp(startDate?: string): number {
  if (!startDate || typeof startDate !== 'string') return Number.NaN;
  const trimmed = startDate.trim();
  if (!trimmed) return Number.NaN;
  const dateOnlyMatch = DATE_ONLY_PATTERN.exec(trimmed);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    return new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? Number.NaN : parsed;
}

export function resolveStandardChallengeSchedule(
  startInput?: string,
  nowMs: number = Date.now()
): {
  startDate: string;
  endDate: string;
  startAtMs: number;
  endAtMs: number;
  status: 'ACTIVE' | 'UPCOMING';
} {
  const trimmed = typeof startInput === 'string' ? startInput.trim() : '';
  const todayLocal = formatLocalDateInputValue(nowMs);
  let startAtMs: number;

  if (!trimmed) {
    startAtMs = nowMs;
  } else if (DATE_ONLY_PATTERN.test(trimmed)) {
    // Selecting today launches immediately for a full 7-day window; future/past dates anchor to local midnight
    startAtMs = trimmed === todayLocal ? nowMs : parseStartTimestamp(trimmed);
  } else {
    const parsed = parseStartTimestamp(trimmed);
    startAtMs = Number.isFinite(parsed) ? parsed : nowMs;
  }

  if (!Number.isFinite(startAtMs) || startAtMs <= 0) {
    startAtMs = nowMs;
  }

  const endAtMs = startAtMs + SEVEN_DAYS_MS;
  return {
    startDate: new Date(startAtMs).toISOString(),
    endDate: new Date(endAtMs).toISOString(),
    startAtMs,
    endAtMs,
    status: startAtMs > nowMs ? 'UPCOMING' : 'ACTIVE',
  };
}

export function computeSevenDayEndDate(startDate?: string, nowMs: number = Date.now()): string {
  const trimmed = typeof startDate === 'string' ? startDate.trim() : '';
  if (!trimmed || DATE_ONLY_PATTERN.test(trimmed)) {
    return resolveStandardChallengeSchedule(trimmed, nowMs).endDate;
  }
  const startMs = parseStartTimestamp(trimmed);
  const safeStartMs = Number.isFinite(startMs) && startMs > 0 ? startMs : nowMs;
  return new Date(safeStartMs + SEVEN_DAYS_MS).toISOString();
}

export function isMasterChallenge(
  challenge?: Pick<Challenge, 'isMasterChallenge' | 'challengeType' | 'parentMasterChallengeId'> | null
): boolean {
  return Boolean(
    challenge &&
      !challenge.parentMasterChallengeId &&
      challenge.challengeType !== 'MASTER_CHILD' &&
      (challenge.isMasterChallenge === true || challenge.challengeType === 'MASTER')
  );
}

export function isMasterHostedChildChallenge(
  challenge?: Pick<Challenge, 'challengeType' | 'parentMasterChallengeId'> | null
): boolean {
  return Boolean(
    challenge &&
      (challenge.challengeType === 'MASTER_CHILD' || Boolean(challenge.parentMasterChallengeId))
  );
}

export function isAnyMasterScopeChallenge(
  challenge?: Pick<Challenge, 'isMasterChallenge' | 'challengeType' | 'parentMasterChallengeId'> | null
): boolean {
  return isMasterChallenge(challenge) || isMasterHostedChildChallenge(challenge);
}

export function getMasterContainerId(
  challenge?: Pick<Challenge, 'id' | 'isMasterChallenge' | 'challengeType' | 'parentMasterChallengeId' | 'masterChallengeId'> | null
): string {
  if (!challenge) return '';
  if (challenge.parentMasterChallengeId) return challenge.parentMasterChallengeId;
  if (challenge.masterChallengeId) return challenge.masterChallengeId;
  return isMasterChallenge(challenge) ? challenge.id : '';
}

export function getChallengeStartMs(challenge: Pick<Challenge, 'startDate' | 'createdAt' | 'startAtMs'>): number {
  if (typeof challenge.startAtMs === 'number' && Number.isFinite(challenge.startAtMs) && challenge.startAtMs > 0) {
    return challenge.startAtMs;
  }
  const fromStart = parseStartTimestamp(challenge.startDate);
  if (Number.isFinite(fromStart) && fromStart > 0) {
    return fromStart;
  }
  const fromCreated = parseStartTimestamp(challenge.createdAt);
  if (Number.isFinite(fromCreated) && fromCreated > 0) {
    return fromCreated;
  }
  return Number.NaN;
}

export function getChallengeExpirationMs(challenge: Challenge): number {
  const startMs = getChallengeStartMs(challenge);
  if (isAnyMasterScopeChallenge(challenge)) {
    if (
      typeof challenge.endAtMs === 'number' &&
      Number.isFinite(challenge.endAtMs) &&
      challenge.endAtMs > 0 &&
      (!Number.isFinite(startMs) || challenge.endAtMs > startMs)
    ) {
      return challenge.endAtMs;
    }
    if (challenge.endDate) {
      const parsedEnd = Date.parse(challenge.endDate);
      if (Number.isFinite(parsedEnd) && parsedEnd > 0 && (!Number.isFinite(startMs) || parsedEnd > startMs)) {
        return parsedEnd;
      }
    }
  }
  // Standard challenges strictly have a duration of seven days from their configured start date
  if (Number.isFinite(startMs) && startMs > 0) {
    return startMs + SEVEN_DAYS_MS;
  }
  if (typeof challenge.endAtMs === 'number' && Number.isFinite(challenge.endAtMs) && challenge.endAtMs > 0) {
    return challenge.endAtMs;
  }
  if (challenge.endDate) {
    const parsedEnd = Date.parse(challenge.endDate);
    if (Number.isFinite(parsedEnd) && parsedEnd > 0) return parsedEnd;
  }
  return Number.NaN;
}

export function isChallengeUpcoming(challenge: Challenge, nowMs: number = Date.now()): boolean {
  if (!challenge.startDate && !challenge.startAtMs) return false;
  const startMs = getChallengeStartMs(challenge);
  if (!Number.isFinite(startMs) || startMs <= 0) return false;
  return nowMs < startMs && challenge.status !== 'COMPLETED' && challenge.status !== 'INACTIVE';
}

export function isChallengeExpired(challenge: Challenge, nowMs: number = Date.now()): boolean {
  if (challenge.status === 'COMPLETED') return true;
  const expMs = getChallengeExpirationMs(challenge);
  if (!Number.isFinite(expMs) || expMs <= 0) return false;
  return nowMs >= expMs;
}

export function isChallengeActive(challenge: Challenge, nowMs: number = Date.now()): boolean {
  if (challenge.status === 'INACTIVE' || challenge.status === 'COMPLETED') return false;
  return !isChallengeUpcoming(challenge, nowMs) && !isChallengeExpired(challenge, nowMs);
}

export function canParticipateOrSubmitChallenge(
  challenge: Challenge,
  parentMasterChallenge?: Challenge | null,
  nowMs: number = Date.now()
): { allowed: boolean; reason?: string } {
  if (challenge.status === 'INACTIVE') {
    return { allowed: false, reason: 'This challenge is currently paused/inactive.' };
  }
  if (isChallengeUpcoming(challenge, nowMs)) {
    return { allowed: false, reason: 'This challenge has not started yet.' };
  }
  if (isChallengeExpired(challenge, nowMs)) {
    return { allowed: false, reason: 'This challenge has ended and is no longer accepting submissions.' };
  }
  if (isMasterHostedChildChallenge(challenge)) {
    if (!parentMasterChallenge) {
      return { allowed: false, reason: 'Parent Master Challenge is unavailable or no longer active.' };
    }
    if (parentMasterChallenge.status === 'INACTIVE') {
      return { allowed: false, reason: 'The parent Master Challenge is currently paused/inactive.' };
    }
    if (isChallengeUpcoming(parentMasterChallenge, nowMs)) {
      return { allowed: false, reason: 'The parent Master Challenge has not started yet.' };
    }
    if (isChallengeExpired(parentMasterChallenge, nowMs)) {
      return {
        allowed: false,
        reason: 'The parent Master Challenge has ended, so hosted challenges are closed for new submissions.',
      };
    }
  }
  return { allowed: true };
}

export function isChallengeExpiringSoon(challenge: Challenge, nowMs: number = Date.now()): boolean {
  if (!isChallengeActive(challenge, nowMs)) return false;
  const expMs = getChallengeExpirationMs(challenge);
  if (!Number.isFinite(expMs)) return false;
  const remaining = expMs - nowMs;
  return remaining > 0 && remaining <= EXPIRING_SOON_WINDOW_MS;
}

export function getChallengeRemainingLabel(challenge: Challenge, nowMs: number = Date.now()): string {
  if (challenge.status === 'INACTIVE') return 'Paused / Inactive';
  if (isChallengeExpired(challenge, nowMs)) return 'Expired';
  if (isChallengeUpcoming(challenge, nowMs)) {
    const startMs = getChallengeStartMs(challenge);
    const diffMs = Math.max(0, startMs - nowMs);
    const hoursUntil = Math.floor(diffMs / (60 * 60 * 1000));
    if (hoursUntil >= 24) {
      const daysUntil = Math.ceil(diffMs / (24 * 60 * 60 * 1000));
      return `Starts in ${daysUntil}d`;
    }
    if (hoursUntil >= 1) {
      return `Starts in ${hoursUntil}h`;
    }
    const minsUntil = Math.max(1, Math.ceil(diffMs / 60000));
    return `Starts in ${minsUntil}m`;
  }
  const expMs = getChallengeExpirationMs(challenge);
  if (!Number.isFinite(expMs)) return 'Active';
  const remainingMs = Math.max(0, expMs - nowMs);
  const days = Math.floor(remainingMs / (24 * 60 * 60 * 1000));
  const hours = Math.floor((remainingMs % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
  if (days >= 1) return `${days}d ${hours}h left`;
  if (hours >= 1) return `${hours}h left`;
  const mins = Math.max(1, Math.floor(remainingMs / 60000));
  return `${mins}m left`;
}

export function formatDateTimeLocalValue(isoOrDate?: string | number): string {
  if (!isoOrDate) return '';
  const d = new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseDateTimeLocalToIso(localValue: string): string {
  const trimmed = (localValue || '').trim();
  if (!trimmed) return '';
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toISOString();
}

/**
 * Checks eligibility strictly against the member's saved profile classification.
 * Never relies on display icons or user-editable free text.
 */
export function isUserEligibleForChallenge(
  user: Pick<User, 'membershipCategory'> | null | undefined,
  challenge: Pick<Challenge, 'eligibleCategories'> | null | undefined
): boolean {
  if (!challenge) return false;
  const categories = challenge.eligibleCategories;
  // If challenge specifies eligible categories, require strict match against saved profile classification
  if (Array.isArray(categories) && categories.length > 0) {
    if (!user?.membershipCategory) return false;
    return categories.includes(user.membershipCategory);
  }
  // Legacy challenges without explicit category selection allow all members with a saved classification (or open if unspecified)
  return true;
}

export function formatEligibleCategoriesLabel(categories?: MembershipCategory[], fallbackText?: string): string {
  if (Array.isArray(categories) && categories.length > 0) {
    return categories.join(', ');
  }
  return fallbackText || 'Open to all registered members';
}

export type ChallengeButtonAction =
  | 'START'
  | 'CONTINUE_PROOF'
  | 'VIEW_STATUS'
  | 'COMPLETE_REVIEWS'
  | 'EXPIRED';

export interface ChallengeButtonState {
  label: string;
  action: ChallengeButtonAction;
  disabled: boolean;
  helperText?: string;
}

export function getChallengeButtonState(
  challenge: Challenge | null | undefined,
  user: Pick<User, 'id' | 'verifiedActionsCount' | 'verifiedReusableBagUses'> | null | undefined,
  userSubmissions: ProofSubmission[] = [],
  obligations: Record<string, { completed: number; required: number }> = {},
  parentMasterChallenge?: Challenge | null
): ChallengeButtonState {
  if (!challenge) {
    return { label: 'Start Challenge', action: 'START', disabled: false };
  }
  if (challenge.status === 'INACTIVE') {
    return {
      label: 'Paused / Inactive',
      action: 'EXPIRED',
      disabled: true,
      helperText: 'This challenge is currently paused by administrators.',
    };
  }
  if (isMasterHostedChildChallenge(challenge) && parentMasterChallenge) {
    if (parentMasterChallenge.status === 'INACTIVE') {
      return {
        label: 'Master Challenge Paused',
        action: 'EXPIRED',
        disabled: true,
        helperText: 'The parent Master Challenge is currently paused.',
      };
    }
    if (isChallengeUpcoming(parentMasterChallenge)) {
      return {
        label: 'Master Not Started',
        action: 'EXPIRED',
        disabled: true,
        helperText: 'Participation opens when the parent Master Challenge begins.',
      };
    }
    if (isChallengeExpired(parentMasterChallenge)) {
      return {
        label: 'Master Challenge Closed',
        action: 'EXPIRED',
        disabled: true,
        helperText: 'The parent Master Challenge has ended.',
      };
    }
  }
  if (isChallengeUpcoming(challenge)) {
    return {
      label: 'Scheduled (Not Started)',
      action: 'EXPIRED',
      disabled: true,
      helperText: 'Participation opens at the scheduled start date and time.',
    };
  }
  if (isChallengeExpired(challenge)) {
    return { label: 'Expired', action: 'EXPIRED', disabled: true };
  }
  if (!user?.id) {
    return { label: 'Start Challenge', action: 'START', disabled: false };
  }

  const allSubs = Array.isArray(userSubmissions) ? userSubmissions : [];
  const challengeSubs = allSubs.filter((s) => s.challengeId === challenge.id);

  if (challengeSubs.length === 0) {
    const isBrandNewMember =
      (user.verifiedActionsCount || 0) === 0 &&
      (user.verifiedReusableBagUses || 0) === 0 &&
      allSubs.length === 0;
    return {
      label: isBrandNewMember ? 'Your First Trip' : 'Start Challenge',
      action: 'START',
      disabled: false,
    };
  }

  const heldForObligation = challengeSubs.find(
    (s) => s.pointsEntitlementStatus === 'PENDING_OBLIGATION'
  );
  if (heldForObligation) {
    const completed = obligations[challenge.id]?.completed || 0;
    const required = obligations[challenge.id]?.required || 5;
    if (completed < required) {
      return {
        label: 'Complete Reviews to Collect Points',
        action: 'COMPLETE_REVIEWS',
        disabled: false,
        helperText: `${completed}/${required} peer reviews completed`,
      };
    }
  }

  const pendingSub = challengeSubs.find((s) => s.status === 'PENDING');
  if (pendingSub) {
    return {
      label: 'View Submission Status',
      action: 'VIEW_STATUS',
      disabled: false,
      helperText:
        pendingSub.peerReviewEnabled && (pendingSub.peerReviewCompletedCount || 0) > 0
          ? `${pendingSub.peerReviewCompletedCount} peer vote(s) recorded`
          : 'Awaiting verification',
    };
  }

  const approvedSubs = challengeSubs.filter((s) => s.status === 'APPROVED');
  if (approvedSubs.length === 1) {
    return {
      label: 'Your Next Trip',
      action: 'CONTINUE_PROOF',
      disabled: false,
      helperText: 'First challenge proof verified — keep the momentum going!',
    };
  }
  if (approvedSubs.length >= 2) {
    return {
      label: `Trip ${approvedSubs.length + 1} — Keep Going`,
      action: 'CONTINUE_PROOF',
      disabled: false,
      helperText: `${approvedSubs.length} verified trips in this challenge`,
    };
  }

  return {
    label: 'Resubmit / Try Again',
    action: 'CONTINUE_PROOF',
    disabled: false,
    helperText: 'Update or submit fresh evidence',
  };
}

