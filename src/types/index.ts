export type UserRole = 'TOP_ADMIN' | 'ADMIN' | 'REGISTERED_USER';

export type AccountStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED';

export type MembershipCategory =
  | 'High School Student'
  | 'College Student'
  | 'Community Individual';

export interface User {
  id: string;
  fullName: string;
  email: string;
  role: UserRole;
  accountStatus: AccountStatus;
  adminStatus?: 'ACTIVE' | 'INACTIVE';
  createdAt: string;
  profileImageUrl?: string;
  avatarUrl?: string;
  bio?: string;
  firebaseUid?: string;
  membershipCategory?: MembershipCategory;
  termsAccepted?: boolean;
  termsVersion?: string;
  termsAcceptedAt?: string;
  fcmTokens?: string[];
  pushNotificationsEnabled?: boolean;
  verifiedActionsCount: number;
  verifiedPoints: number;
  verifiedReusableBagUses: number;
  verifiedBagsAvoided: number;
  verifiedCo2eAvoidedGramsMin: number;
  verifiedCo2eAvoidedGramsMax: number;
}

export type ActionType =
  | 'USED_REUSABLE_BAG'
  | 'REFUSED_SINGLE_USE_BAG'
  | 'OTHER_ENVIRONMENTAL_ACTION';

export type SubmissionStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export type SubmissionCategory = 'CHALLENGE' | 'PERSONAL';

export type PeerReviewDecision = 'APPROVE' | 'REJECT';

export type PeerReviewStatus =
  | 'NOT_APPLICABLE'
  | 'PENDING_REVIEWS'
  | 'INITIAL_CALCULATED'
  | 'AWAITING_OBLIGATION'
  | 'FINALIZED'
  | 'IN_REVIEW'
  | 'PENDING_OBLIGATION'
  | 'READY_FINALIZED'
  | 'OVERRIDDEN';

export interface PeerReviewVote {
  id: string;
  submissionId: string;
  challengeId: string;
  reviewerId: string;
  reviewerName?: string;
  reviewerProfileImageUrl?: string;
  decision: PeerReviewDecision;
  comment?: string;
  createdAt: string;
}

export interface PeerReviewQueueItem {
  submission: ProofSubmission;
  challengeTitle: string;
  completedReviews: number;
  maxReviews: number;
}

export interface AdminOverrideRecord {
  action?: 'APPROVED' | 'REJECTED';
  adminId: string;
  adminEmail: string;
  adminName?: string;
  previousStatus?: string;
  newStatus?: string;
  previousPoints?: number;
  newPoints?: number;
  note?: string;
  timestamp: string;
}

export interface PointsTransaction {
  id: string;
  submissionId: string;
  userId: string;
  challengeId?: string;
  type: 'AWARD' | 'REVERSAL' | 'RESTORE' | 'DEDUCTION' | 'RESTORATION' | 'ADJUSTMENT';
  pointsDelta?: number;
  deltaPoints?: number;
  balanceBefore?: number;
  balanceAfter?: number;
  reason: string;
  actorId?: string;
  actorEmail?: string;
  actorRole?: string;
  createdAt?: string;
  timestamp?: string;
}

export interface ProofSubmission {
  id: string;
  userId: string;
  userName: string;
  userEmail: string;
  userProfileImageUrl?: string;
  actionType: ActionType;
  submissionCategory?: SubmissionCategory;
  challengeId?: string;
  challengeTitle?: string;
  originalChallengePoints?: number;
  description: string;
  evidenceUrl: string; // Cloudinary secure delivery, storage URL, or video/image source
  proofImageUrl?: string; // Standard Cloudinary proof image reference
  videoUrl?: string; // Video proof delivery URL or media data
  mediaType?: 'image' | 'video'; // Type of media attached as proof
  cloudinaryPublicId?: string; // Cloudinary resource public identifier
  cloudinarySecureUrl?: string; // Signed / secure Cloudinary URL
  submittedAt: string;
  status: SubmissionStatus;
  reviewedBy?: string;
  reviewerEmail?: string;
  reviewedAt?: string;
  reviewNote?: string;
  pointsAwarded?: number;
  bagsAvoided?: number;
  co2eGramsMin?: number;
  co2eGramsMax?: number;
  // Peer review state
  peerReviewEnabled?: boolean;
  peerReviewStatus?: PeerReviewStatus;
  peerReviewVotes?: PeerReviewVote[];
  peerReviewCompletedCount?: number;
  peerReviewApprovalCount?: number;
  peerReviewRejectionCount?: number;
  calculatedPeerPoints?: number;
  // Admin override tracking
  overriddenBy?: string;
  overriddenAt?: string;
  overrideNote?: string;
  overrideHistory?: AdminOverrideRecord[];
  // Points ledger & reversal integrity
  pointsEntitlementStatus?: 'NONE' | 'PENDING_OBLIGATION' | 'CREDITED' | 'REVERSED';
  originalPointsAllocation?: number;
  currentPointsEntitlement?: number;
  creditedPoints?: number;
  deductedPoints?: number;
  bagsCountCredited?: number;
  reusableUsesCredited?: number;
  co2eMinCredited?: number;
  co2eMaxCredited?: number;
  actionCredited?: number;
  ledgerHistory?: PointsTransaction[];
}

export type ChallengeStatus = 'ACTIVE' | 'UPCOMING' | 'COMPLETED' | 'INACTIVE';

export interface Challenge {
  id: string;
  title: string;
  description: string;
  startDate: string;
  endDate: string;
  rules: string[];
  requiredActions: string[];
  pointsReward: number;
  eligibilityRequirements: string;
  eligibleCategories?: MembershipCategory[];
  durationDays?: number;
  peerReviewEnabled?: boolean;
  expiredAt?: string;
  renewedAt?: string;
  renewedBy?: string;
  renewCount?: number;
  renewalCount?: number;
  status: ChallengeStatus;
  createdAt: string;
  createdBy: string;
}

export type PrizeStatus = 'ACTIVE' | 'UPCOMING' | 'CONCLUDED' | 'INACTIVE';

export interface Prize {
  id: string;
  title: string;
  description: string;
  value: string;
  eligibility: string;
  competitionPeriod: string;
  status: PrizeStatus;
  winnerInfo?: string;
  paymentStatus?: 'PENDING' | 'PAID' | 'NOT_APPLICABLE';
  createdAt: string;
  createdBy: string;
}

export interface ImpactSettings {
  bagsInOneReusable: number; // default: 10
  co2eMinGramsPerBag: number; // default: 15
  co2eMaxGramsPerBag: number; // default: 33
  pointsPerApprovedAction: number; // default: 10
  updatedAt: string;
  updatedBy: string;
}

export interface OrganizationProfile {
  logoUrl?: string;
  logoPublicId?: string;
  orgName: string;
  movementName: string;
  slogan: string;
  mission: string;
  description: string;
  contactEmail: string;
  website: string;
  socialLinks: {
    facebook?: string;
    twitter?: string;
    instagram?: string;
    linkedin?: string;
    youtube?: string;
    tiktok?: string;
  };
  location: string;
  registrationInfo?: string;
  pillars?: string;
  phone?: string;
  updatedAt: string;
  updatedBy: string;
}

export const DEFAULT_ORGANIZATION_PROFILE: OrganizationProfile = {
  logoUrl: '/InShot_20260917_104142121.png',
  logoPublicId: '',
  orgName: 'Awareness Global',
  movementName: 'Awareness Global Movement',
  slogan: 'Stay Aware',
  pillars: 'Educate. Unite. Act.',
  mission: 'Unite the world through awareness to help solve global issues.',
  description: 'An environmental behavioral-change movement under Awareness Global dedicated to eradicating single-use plastic bag consumption through reusable alternatives and verified community action.',
  contactEmail: 'movement@awarenessglobal.org',
  phone: '+1 (800) 555-AWARE',
  website: 'https://sites.google.com/view/awarenessglobal/home',
  location: 'Global / Lagos',
  socialLinks: {
    facebook: 'https://facebook.com/AwarenessGlobal',
    twitter: 'https://twitter.com/AwarenessGlobal',
    instagram: 'https://instagram.com/AwarenessGlobal',
    linkedin: 'https://linkedin.com/company/awarenessglobal',
    youtube: '',
    tiktok: '',
  },
  registrationInfo: 'Registered Non-Profit Environmental Behavioral-Change Movement',
  updatedAt: '2026-09-23T00:00:00.000Z',
  updatedBy: 'SYSTEM',
};

export interface PaymentSettings {
  // PRIVATE ADMIN DATA (Never exposed to ordinary users)
  accountName: string;
  bankOrProvider: string;
  accountNumber: string;
  privateNotes: string;
  // PUBLIC PAYMENT DATA (Intentionally shown to users when public campaign/prize instructions apply)
  publicInstructions: string;
  publicSupportNotice: string;
  updatedAt: string;
  updatedBy: string;
}

export interface AdminUserRecord {
  adminId: string;
  userId: string;
  email: string;
  name: string;
  role: 'TOP_ADMIN' | 'ADMIN';
  status: 'ACTIVE' | 'INACTIVE';
  createdAt: string;
  createdBy: string;
  creatorEmail: string;
}

export interface AuditLog {
  id: string;
  adminId: string;
  adminEmail: string;
  action: string;
  targetId?: string;
  targetType?: string;
  details: string;
  timestamp: string;
}

export interface CommunityPost {
  id: string;
  userId: string;
  userName: string;
  userRole?: 'TOP_ADMIN' | 'ADMIN' | 'REGISTERED_USER';
  userMembershipCategory?: MembershipCategory;
  userProfileImageUrl?: string;
  userAvatarUrl?: string;
  title: string;
  content: string;
  category: 'CAMPAIGN' | 'DISCUSSION' | 'ACHIEVEMENT' | 'INITIATIVE';
  createdAt: string;
  likesCount: number;
  imageUrl?: string;
  videoUrl?: string;
  mediaType?: 'image' | 'video';
  isPinned?: boolean;
  pinnedAt?: string;
  pinnedBy?: string;
  reactions?: Record<string, string[]>;
}

export type NotificationType =
  | 'ACTION_SUBMITTED'
  | 'ACTION_APPROVED'
  | 'ACTION_REJECTED'
  | 'POINTS_AWARDED'
  | 'POINTS_DEDUCTED'
  | 'POINTS_RESTORED'
  | 'BADGE_UNLOCKED'
  | 'COMMUNITY_POST'
  | 'NEW_CHALLENGE'
  | 'CHALLENGE_EXPIRING_SOON'
  | 'CHALLENGE_EXPIRED'
  | 'CHALLENGE_RENEWED'
  | 'MEMBERSHIP_COMPLETED'
  | 'TERMS_UPDATED'
  | 'PEER_REVIEW_ASSIGNED'
  | 'PEER_REVIEW_OBLIGATION'
  | 'ADMIN_OVERRIDE'
  | 'ADMIN_ALERT'
  | 'SYSTEM_ANNOUNCEMENT';

export interface AppNotification {
  id: string;
  userId: string; // Specific user UID, 'ADMINS', or 'ALL' for community broadcasts
  title: string;
  message: string;
  type: NotificationType;
  read: boolean;
  readBy?: string[];
  createdAt: string;
  linkTab?: string; // Tab to navigate to ('proof', 'connect', 'rank', 'win', 'challenge', 'admin-reviews', 'top-admin', 'profile')
  actionLabel?: string;
  eventKey?: string; // Deduplication key so duplicate alerts are not created
  metadata?: Record<string, any>;
}

export interface LeaderboardEntry {
  userId: string;
  userName: string;
  position: number;
  verifiedPoints: number;
  verifiedActionsCount: number;
  verifiedBagsAvoided: number;
  profileImageUrl?: string;
  bio?: string;
  membershipCategory?: MembershipCategory;
}

export interface SystemStats {
  registeredUsersCount: number;
  pendingSubmissionsCount: number;
  approvedSubmissionsCount: number;
  rejectedSubmissionsCount: number;
  totalVerifiedActions: number;
  totalVerifiedBagsAvoided: number;
  totalCo2eAvoidedKgMin: number;
  totalCo2eAvoidedKgMax: number;
  activeChallengesCount: number;
  activePrizesCount: number;
}
