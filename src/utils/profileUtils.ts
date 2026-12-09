import { MembershipCategory, ProfilePrivacySettings, ProfileSocialLinks, User } from '../types';

export const AGE_RANGE_OPTIONS = [
  'Prefer not to say',
  'Under 18',
  '18–24',
  '25–34',
  '35–44',
  '45–54',
  '55–64',
  '65+',
] as const;

export const GENDER_OPTIONS = [
  'Prefer not to say',
  'Female',
  'Male',
  'Non-binary',
  'Other',
] as const;

export const ENVIRONMENTAL_INTEREST_OPTIONS = [
  'Plastic Reduction',
  'Reusable Bag Habits',
  'Zero-Waste Living',
  'School & Campus Sustainability',
  'Community Cleanups',
  'Circular Economy',
  'Climate Education',
  'Sustainable Shopping',
] as const;

export const PREFERRED_LANGUAGE_OPTIONS = [
  'English',
  'French',
  'Spanish',
  'Portuguese',
  'Arabic',
  'Swahili',
  'Yoruba',
  'Igbo',
  'Hausa',
  'Other',
] as const;

export const DEFAULT_PROFILE_PRIVACY: Required<ProfilePrivacySettings> = {
  showDateOfBirthPublicly: false,
  showAgeRangePublicly: true,
  showLocationPublicly: true,
  showInstitutionPublicly: true,
  showSocialLinksPublicly: true,
};

export function normalizeProfilePrivacy(
  privacy?: Partial<ProfilePrivacySettings> | null
): Required<ProfilePrivacySettings> {
  return {
    showDateOfBirthPublicly: privacy?.showDateOfBirthPublicly === true,
    showAgeRangePublicly: privacy?.showAgeRangePublicly !== false,
    showLocationPublicly: privacy?.showLocationPublicly !== false,
    showInstitutionPublicly: privacy?.showInstitutionPublicly !== false,
    showSocialLinksPublicly: privacy?.showSocialLinksPublicly !== false,
  };
}

export function sanitizeSocialUrl(raw?: string | null): {
  value: string;
  valid: boolean;
  error?: string;
} {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    return { value: '', valid: true };
  }
  if (/^(javascript|data|vbscript|file):/i.test(trimmed)) {
    return {
      value: '',
      valid: false,
      error: 'Unsupported URL scheme. Only http:// or https:// links are allowed.',
    };
  }
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { value: '', valid: false, error: 'Links must use http:// or https://.' };
    }
    if (!parsed.hostname || !parsed.hostname.includes('.')) {
      return { value: '', valid: false, error: 'Please enter a valid web link (e.g. https://linkedin.com/in/name).' };
    }
    return { value: parsed.toString().slice(0, 300), valid: true };
  } catch {
    return { value: '', valid: false, error: 'Please enter a valid URL.' };
  }
}

export function sanitizeSocialLinks(
  links?: Partial<ProfileSocialLinks> | null
): {
  links: ProfileSocialLinks;
  errors: Partial<Record<keyof ProfileSocialLinks, string>>;
} {
  const safe: ProfileSocialLinks = {};
  const errors: Partial<Record<keyof ProfileSocialLinks, string>> = {};
  (['instagram', 'facebook', 'linkedin', 'other'] as const).forEach((key) => {
    const raw = links?.[key];
    if (raw === undefined || raw === null || String(raw).trim() === '') return;
    const res = sanitizeSocialUrl(raw);
    if (!res.valid) {
      errors[key] = res.error || 'Invalid URL.';
    } else if (res.value) {
      safe[key] = res.value;
    }
  });
  return { links: safe, errors };
}

export function getInstitutionLabelForCategory(category?: MembershipCategory): string {
  if (category === 'High School Student') return 'High School Name';
  if (category === 'College Student') return 'College / University Name';
  if (category === 'Community Individual') return 'Community / Organization Name (Optional)';
  return 'School / Institution / Community Name';
}

export function formatMemberAgeFromDob(dateOfBirth?: string): string | null {
  if (!dateOfBirth || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) return null;
  const parsed = new Date(`${dateOfBirth}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export function projectPublicUserProfile(
  target: User,
  viewerUserId?: string,
  _viewerIsAdmin = false
): User {
  const isSelf = Boolean(viewerUserId && (viewerUserId === target.id || viewerUserId === target.firebaseUid));
  const privacy = normalizeProfilePrivacy(target.profilePrivacy);
  const canSeeDob = isSelf || privacy.showDateOfBirthPublicly;
  const canSeeAgeRange = isSelf || privacy.showAgeRangePublicly;
  const canSeeLocation = isSelf || privacy.showLocationPublicly;
  const canSeeInstitution = isSelf || privacy.showInstitutionPublicly;
  const canSeeSocials = isSelf || privacy.showSocialLinksPublicly;

  const projected: User = {
    ...target,
    ...(canSeeDob ? {} : { dateOfBirth: undefined }),
    ...(canSeeAgeRange ? {} : { ageRange: undefined }),
    ...(canSeeLocation
      ? {}
      : {
          nationality: undefined,
          countryOfResidence: undefined,
          stateRegion: undefined,
          cityTown: undefined,
        }),
    ...(canSeeInstitution ? {} : { institutionName: undefined, institutionCountry: undefined }),
    ...(canSeeSocials ? {} : { socialLinks: undefined }),
    profilePrivacy: privacy,
  };
  return projected;
}
