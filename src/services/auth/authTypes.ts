import { MembershipCategory, ProfilePrivacySettings, ProfileSocialLinks, User } from '../../types';
import { FirestoreServiceErrorState } from '../../utils/firestoreErrors';

export interface AuthState {
  user: User | null;
  token: string | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  isTopAdmin: boolean;
  isAdmin: boolean;
  serviceError: FirestoreServiceErrorState | null;
  profileReadDegraded: boolean;
  agreementSkipped: boolean;
  isReturningMember: boolean;
  isOptimisticSession?: boolean;
}

export interface ProfileUpdatePayload {
  fullName?: string;
  profileImageUrl?: string;
  avatarUrl?: string;
  bio?: string;
  nationality?: string;
  countryOfResidence?: string;
  stateRegion?: string;
  cityTown?: string;
  gender?: string;
  ageRange?: string;
  dateOfBirth?: string;
  institutionName?: string;
  institutionCountry?: string;
  environmentalInterests?: string[];
  preferredLanguage?: string;
  socialLinks?: ProfileSocialLinks;
  profilePrivacy?: ProfilePrivacySettings;
  membershipCategory?: MembershipCategory;
  termsAccepted?: boolean;
  termsVersion?: string;
  termsAcceptedAt?: string;
}

export interface AuthContextValue extends AuthState {
  login: (email: string, password: string) => Promise<void>;
  signup: (
    fullName: string,
    email: string,
    password: string,
    confirmPassword: string,
    membershipCategory?: MembershipCategory,
    termsAccepted?: boolean
  ) => Promise<void>;
  loginWithGoogle: () => Promise<void>;
  loginWithHandoffData?: (data: { uid: string; email: string; fullName: string; token: string }) => Promise<void>;
  logout: () => Promise<void>;
  forgotPassword: (email: string) => Promise<string>;
  claimTopAdmin: (bootstrapKey: string) => Promise<void>;
  refreshUser: (bypassCache?: boolean) => Promise<void>;
  clearServiceError: () => void;
  skipAgreementPrompt: () => void;
  updateProfile: (
    fullNameOrUpdates?: string | ProfileUpdatePayload,
    profileImageUrl?: string,
    bio?: string
  ) => Promise<{ syncStatus: 'synced' | 'queued'; savedLocallyOnly: boolean } | void>;
}
