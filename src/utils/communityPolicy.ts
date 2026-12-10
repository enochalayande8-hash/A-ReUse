import { MembershipCategory, User } from '../types';

export const CURRENT_TERMS_VERSION = '2026-10-01-v1';
export const POLICY_ROLLOUT_EPOCH_MS = Date.parse('2026-10-01T00:00:00.000Z');

export function evaluateReturningMemberEligibility(params: {
  uid?: string | null;
  freshSignupDetected: boolean;
  isFreshSignupUid?: boolean;
  profileReadFailed: boolean;
  existingUser: Partial<User> | null;
  hasCachedVerifiedOnboarding: boolean;
  firebaseCreationTime?: string | null;
}): boolean {
  const {
    uid,
    freshSignupDetected,
    isFreshSignupUid,
    profileReadFailed,
    existingUser,
    hasCachedVerifiedOnboarding,
    firebaseCreationTime,
  } = params;

  if (!uid || freshSignupDetected || isFreshSignupUid) {
    return false;
  }

  if (profileReadFailed || hasCachedVerifiedOnboarding) {
    return true;
  }

  if (existingUser) {
    if (
      existingUser.termsAccepted === true ||
      Boolean(existingUser.termsVersion) ||
      Boolean(existingUser.membershipCategory) ||
      (Number(existingUser.verifiedPoints) || 0) > 0 ||
      (Number(existingUser.verifiedActionsCount) || 0) > 0
    ) {
      return true;
    }

    const existingCreatedMs = existingUser.createdAt ? Date.parse(existingUser.createdAt) : Number.NaN;
    if (!Number.isNaN(existingCreatedMs) && existingCreatedMs < POLICY_ROLLOUT_EPOCH_MS) {
      return true;
    }
  }

  const fbCreatedMs = firebaseCreationTime ? Date.parse(firebaseCreationTime) : Number.NaN;
  if (!Number.isNaN(fbCreatedMs) && fbCreatedMs < POLICY_ROLLOUT_EPOCH_MS) {
    return true;
  }

  return false;
}

export const MEMBERSHIP_CATEGORIES: MembershipCategory[] = [
  'High School Student',
  'College Student',
  'Community Individual',
];

export const COMMUNITY_RULES: string[] = [
  'Respect all members.',
  'Harassment, insults, intimidation and discrimination are prohibited.',
  'Keep discussions relevant to environmental sustainability, environmental education, conservation, reuse, waste management, climate action and related initiatives.',
  'Unrelated promotional links, advertisements and referral links are prohibited.',
  'Spam, repetitive irrelevant messages and disruptive activities are prohibited.',
  'Members must submit genuine evidence of their environmental activities.',
  "Respect other members' opinions and environmental initiatives.",
  'Constructive criticism is permitted; deliberate disruption is not.',
  'Administrators may investigate violations and take appropriate moderation actions.',
];

export const TERMS_AND_CONDITIONS: string[] = [
  'Members must provide accurate registration information.',
  'Members must select the appropriate membership classification.',
  'Challenge eligibility requirements must be respected.',
  'Points and rewards must be earned through genuine participation.',
  'Members are responsible for the content they submit.',
  'Members must respect the privacy and intellectual property rights of others.',
  'Members are responsible for maintaining their account security.',
  'A-ReUse management reserves the right to moderate content and enforce platform rules.',
  'Personal information must be handled responsibly in accordance with applicable data protection requirements.',
  'Registration and continued use of A-ReUse constitute acceptance of the applicable terms.',
];
