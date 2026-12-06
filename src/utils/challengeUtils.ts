import { Challenge, MembershipCategory, User } from '../types';

export const CHALLENGE_DURATION_DAYS = 7;
export const SEVEN_DAYS_MS = CHALLENGE_DURATION_DAYS * 24 * 60 * 60 * 1000;
export const EXPIRING_SOON_WINDOW_MS = 24 * 60 * 60 * 1000;
export const INELIGIBLE_CHALLENGE_MESSAGE = 'You are not eligible to participate in this challenge.';

export function parseStartTimestamp(startDate?: string): number {
  if (!startDate) return Date.now();
  // Support date-only strings like YYYY-MM-DD by anchoring start of UTC day or local midnight cleanly
  const parsed = new Date(startDate).getTime();
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

export function computeSevenDayEndDate(startDate: string): string {
  const startMs = parseStartTimestamp(startDate);
  return new Date(startMs + SEVEN_DAYS_MS).toISOString();
}

export function getChallengeExpirationMs(challenge: Challenge): number {
  const startMs = parseStartTimestamp(challenge.startDate || challenge.createdAt);
  // Every challenge strictly has a duration of seven days from its configured start date
  return startMs + SEVEN_DAYS_MS;
}

export function isChallengeUpcoming(challenge: Challenge, nowMs: number = Date.now()): boolean {
  if (!challenge.startDate) return false;
  const startMs = parseStartTimestamp(challenge.startDate);
  return nowMs < startMs && challenge.status !== 'COMPLETED' && challenge.status !== 'INACTIVE';
}

export function isChallengeExpired(challenge: Challenge, nowMs: number = Date.now()): boolean {
  if (challenge.status === 'COMPLETED') return true;
  const expMs = getChallengeExpirationMs(challenge);
  return nowMs >= expMs;
}

export function isChallengeActive(challenge: Challenge, nowMs: number = Date.now()): boolean {
  if (challenge.status === 'INACTIVE' || challenge.status === 'COMPLETED') return false;
  return !isChallengeUpcoming(challenge, nowMs) && !isChallengeExpired(challenge, nowMs);
}

export function isChallengeExpiringSoon(challenge: Challenge, nowMs: number = Date.now()): boolean {
  if (!isChallengeActive(challenge, nowMs)) return false;
  const expMs = getChallengeExpirationMs(challenge);
  const remaining = expMs - nowMs;
  return remaining > 0 && remaining <= EXPIRING_SOON_WINDOW_MS;
}

export function getChallengeRemainingLabel(challenge: Challenge, nowMs: number = Date.now()): string {
  if (isChallengeExpired(challenge, nowMs)) return 'Expired';
  if (isChallengeUpcoming(challenge, nowMs)) {
    const startMs = parseStartTimestamp(challenge.startDate);
    const daysUntil = Math.ceil((startMs - nowMs) / (24 * 60 * 60 * 1000));
    return `Starts in ${daysUntil}d`;
  }
  const expMs = getChallengeExpirationMs(challenge);
  const remainingMs = Math.max(0, expMs - nowMs);
  const days = Math.floor(remainingMs / (24 * 60 * 60 * 1000));
  const hours = Math.floor((remainingMs % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
  if (days >= 1) return `${days}d ${hours}h left`;
  if (hours >= 1) return `${hours}h left`;
  const mins = Math.max(1, Math.floor(remainingMs / 60000));
  return `${mins}m left`;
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
