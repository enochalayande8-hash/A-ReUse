export type UserRole = 'TOP_ADMIN' | 'ADMIN' | 'REGISTERED_USER';

export type AccountStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED';

export type MembershipCategory =
  | 'High School Student'
  | 'College Student'
  | 'Community Individual';

export interface ProfileSocialLinks {
  instagram?: string;
  facebook?: string;
  linkedin?: string;
  other?: string;
}

export interface ProfilePrivacySettings {
  showDateOfBirthPublicly?: boolean;
  showAgeRangePublicly?: boolean;
  showLocationPublicly?: boolean;
  showInstitutionPublicly?: boolean;
  showSocialLinksPublicly?: boolean;
}

export interface User {
  id: string;
  fullName: string;
  email: string;
  role: UserRole;
  accountStatus: AccountStatus;
  adminStatus?: 'ACTIVE' | 'INACTIVE';
  createdAt: string;
  updatedAt?: string;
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
  earnedBadges?: EarnedBadgeRecord[];
  streakCount?: number;
  lastVerifiedActionDate?: string;
  lastPeerCreditedSubmissionId?: string;
  lastReleasedSubmissionId?: string;
  lastEditedSubmissionId?: string;
}

export interface EarnedBadgeRecord {
  id: string;
  badgeId: string;
  title: string;
  tier?: string;
  category?: 'PEER_REVIEW' | 'ACTION' | 'STREAK' | 'COMMUNITY';
  description?: string;
  unlockedAt: string;
  qualifyingRecordId?: string;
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
  targetReviews?: number;
}

export interface AdminOverrideRecord {
  action?: 'APPROVED' | 'REJECTED';
  adminId: string;
  adminEmail: string;
  adminName?: string;
  adminRole?: 'TOP_ADMIN' | 'ADMIN' | string;
  previousStatus?: string;
  newStatus?: string;
  previousPoints?: number;
  newPoints?: number;
  note?: string;
  timestamp: string;
}

export interface SubmissionEditRecord {
  editedAt: string;
  editorId: string;
  previousDescription: string;
  previousActionType?: ActionType;
  previousEvidenceUrl?: string;
  previousProofImageUrl?: string;
  previousVideoUrl?: string;
  previousMediaType?: 'image' | 'video';
  previousStatus?: SubmissionStatus;
  previousPoints?: number;
  resetReviewsCount?: number;
  note?: string;
}

export interface EvidenceIntegrityFlag {
  sha256?: string;
  perceptualHashes?: string[];
  mediaType?: 'image' | 'video';
  matchFound: boolean;
  matchType?: 'EXACT' | 'SIMILAR';
  similarityPercent?: number;
  matchedSubmissionId?: string;
  matchedChallengeId?: string;
  matchedChallengeTitle?: string;
  matchedAt?: string;
  matchedUserId?: string;
  sameUser?: boolean;
  context?: 'PERSONAL' | 'ENVIRONMENTAL';
  message?: string;
  severity?: 'INFO' | 'WARNING';
  analyzedAt?: string;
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
  submittedAtServer?: any;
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
  peerReviewAvailabilityWaitStartedAt?: string;
  peerReviewAvailabilityWaitStartedAtServer?: any;
  peerReviewAvailabilityWaitDeadlineAt?: string;
  peerReviewAvailabilityReleasedAt?: string;
  peerReviewFallbackApplied?: boolean;
  peerReviewFallbackAppliedAt?: string;
  // Submission editing & media integrity
  editedAt?: string;
  editCount?: number;
  editHistory?: SubmissionEditRecord[];
  lastSubmittedAt?: string;
  integrityFlag?: EvidenceIntegrityFlag;
  evidenceFingerprintId?: string;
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
  // Master Challenge group binding
  isMasterChallenge?: boolean;
  masterContainerId?: string;
  parentMasterChallengeId?: string;
  masterGroupId?: string;
  masterGroupName?: string;
  operationId?: string;
}

export type ChallengeStatus = 'ACTIVE' | 'UPCOMING' | 'COMPLETED' | 'INACTIVE';

export type ChallengeLifecycleState =
  | 'DRAFT'
  | 'SCHEDULED'
  | 'ACTIVE'
  | 'COMPLETED'
  | 'CANCELLED';

export type MasterChallengeGroupStatus = 'ACTIVE' | 'INACTIVE';

export interface MasterChallengeGroupSummary {
  id: string;
  groupName: string;
  status: MasterChallengeGroupStatus;
}

export interface MasterChallengeGroup {
  id: string;
  challengeId: string;
  groupName: string;
  secretCode: string;
  normalizedCode?: string;
  status: MasterChallengeGroupStatus;
  registrationCount?: number;
  createdAt: string;
  updatedAt?: string;
  createdBy?: string;
}

export interface MasterChallengeRegistration {
  id: string;
  challengeId: string;
  userId: string;
  userEmail?: string;
  userName?: string;
  groupRecordId: string;
  groupName: string;
  registeredAt: string;
  locked: boolean;
}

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
  lifecycleState?: ChallengeLifecycleState;
  createdAt: string;
  updatedAt?: string;
  createdBy: string;
  // Master Challenge container & hosted child challenge configuration
  isMasterChallenge?: boolean;
  challengeType?: 'STANDARD' | 'MASTER' | 'MASTER_CHILD';
  parentMasterChallengeId?: string;
  masterChallengeId?: string;
  masterChallengeTitle?: string;
  coverImageUrl?: string;
  objectives?: string[];
  hostedChallengesCount?: number;
  startAtMs?: number;
  endAtMs?: number;
  masterGroupsCount?: number;
  masterGroupsSummary?: MasterChallengeGroupSummary[];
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
  updatedAt?: string;
  createdBy: string;
}

export interface ImpactSettings {
  bagsInOneReusable: number; // fixed: 1 (each trip equals 1 bag avoided)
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

export type AppearanceThemeId =
  | 'original'
  | 'christmas'
  | 'easter'
  | 'world_environment_day'
  | 'climate_campaign'
  | 'reuse_campaign'
  | 'custom_seasonal';

export type AppearanceSnowIntensity = 'off' | 'gentle' | 'festive';

export interface AppearanceDecorations {
  headerAccents: boolean;
  cornerOrnaments: boolean;
  cardFestiveBorders: boolean;
  backgroundPattern: boolean;
  bannerVisible: boolean;
  snowfallEnabled: boolean;
  snowIntensity: AppearanceSnowIntensity;
}

export interface AppearanceCampaignBanner {
  title: string;
  message: string;
  badgeLabel?: string;
  ctaLabel?: string;
  ctaTab?: string;
}

export interface AppearanceCustomArtwork {
  backgroundImageUrl?: string;
  backgroundImagePublicId?: string;
  backgroundOpacity: number;
  cornerAccentUrl?: string;
  cornerAccentPublicId?: string;
}

export interface AppearanceConfig {
  themeId: AppearanceThemeId;
  enabled: boolean;
  displayName: string;
  subtitle?: string;
  campaignTag?: string;
  banner: AppearanceCampaignBanner;
  decorations: AppearanceDecorations;
  artwork: AppearanceCustomArtwork;
  accentPrimary?: string;
  accentSecondary?: string;
  updatedAt: string;
  updatedBy: string;
}

export const DEFAULT_ORIGINAL_APPEARANCE: AppearanceConfig = {
  themeId: 'original',
  enabled: false,
  displayName: 'Original Appearance',
  subtitle: 'A-ReUse signature warm cream, deep brown, and golden earth identity.',
  campaignTag: '',
  banner: {
    title: '',
    message: '',
    badgeLabel: '',
    ctaLabel: '',
    ctaTab: 'challenge',
  },
  decorations: {
    headerAccents: false,
    cornerOrnaments: false,
    cardFestiveBorders: false,
    backgroundPattern: false,
    bannerVisible: false,
    snowfallEnabled: false,
    snowIntensity: 'off',
  },
  artwork: {
    backgroundImageUrl: '',
    backgroundImagePublicId: '',
    backgroundOpacity: 0.14,
    cornerAccentUrl: '',
    cornerAccentPublicId: '',
  },
  accentPrimary: '#e2a72e',
  accentSecondary: '#46705b',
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
  commentCount?: number;
  imageUrl?: string;
  videoUrl?: string;
  mediaType?: 'image' | 'video';
  cloudinaryPublicId?: string;
  isPinned?: boolean;
  pinnedAt?: string;
  pinnedBy?: string;
  achievementKey?: string;
  reactions?: Record<string, string[]>;
  operationId?: string;
}

export interface ConnectComment {
  id: string;
  postId: string;
  parentCommentId?: string | null;
  authorId: string;
  authorName: string;
  authorRole?: 'TOP_ADMIN' | 'ADMIN' | 'REGISTERED_USER';
  authorMembershipCategory?: MembershipCategory;
  authorProfileImageUrl?: string;
  content: string;
  createdAt: string;
  updatedAt?: string;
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
  | 'COMMUNITY_COMMENT'
  | 'COMMUNITY_REPLY'
  | 'COMMUNITY_REACTION'
  | 'ACHIEVEMENT_SHARED'
  | 'NEW_CHALLENGE'
  | 'CHALLENGE_EXPIRING_SOON'
  | 'CHALLENGE_EXPIRED'
  | 'CHALLENGE_RENEWED'
  | 'CHALLENGE_COMPLETED'
  | 'CHALLENGE_MILESTONE'
  | 'MEMBERSHIP_COMPLETED'
  | 'TERMS_UPDATED'
  | 'PEER_REVIEW_ASSIGNED'
  | 'PEER_REVIEW_OBLIGATION'
  | 'PEER_REVIEW_REMINDER'
  | 'ADMIN_OVERRIDE'
  | 'ADMIN_ALERT'
  | 'SYSTEM_ANNOUNCEMENT';

export interface AppNotification {
  id: string;
  userId: string; // Specific user UID, 'ADMINS', or 'ALL' for community broadcasts
  actorUid?: string;
  actorPhotoUrl?: string;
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

export interface ChallengeLeaderboardEntry {
  userId: string;
  userName: string;
  position: number;
  challengeId: string;
  challengePoints: number;
  approvedActionsCount: number;
  bagsAvoided: number;
  profileImageUrl?: string;
  bio?: string;
  membershipCategory?: MembershipCategory;
  masterGroupId?: string;
  masterGroupName?: string;
}

export interface MasterGroupScoreboardEntry {
  groupRecordId: string;
  groupName: string;
  totalPoints: number;
  approvedSubmissionsCount: number;
  participatingMembersCount: number;
  bagsAvoided: number;
  rank: number;
  status?: MasterChallengeGroupStatus;
}

export interface RankingsResponse {
  globalLeaderboard: LeaderboardEntry[];
  challengeLeaderboards: Record<string, ChallengeLeaderboardEntry[]>;
  masterChallengeLeaderboards: Record<string, ChallengeLeaderboardEntry[]>;
  masterGroupScoreboards?: Record<string, MasterGroupScoreboardEntry[]>;
  participantCounts: Record<string, number>;
  generatedAt?: string;
  stale?: boolean;
  staleReason?: 'QUOTA_EXCEEDED' | 'UNAVAILABLE' | 'SNAPSHOT';
  snapshotSavedAt?: string;
  localFallbackMode?: boolean;
  source?: string;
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

export interface CachedSystemStatsSnapshot {
  stats: SystemStats;
  lastUpdatedAt: string;
  source: 'live' | 'cache' | 'derived';
  availability: 'fresh' | 'stale' | 'offline' | 'unavailable';
  errorReason?: string;
}

export type SystemHealthOverallStatus = 'HEALTHY' | 'DEGRADED' | 'LIMITED' | 'UNAVAILABLE';

export interface AdminSystemHealthResponse {
  role: 'ADMIN';
  overallStatus: SystemHealthOverallStatus;
  checkedAt: string;
  services: {
    api: 'operational' | 'degraded';
    database: 'operational' | 'degraded' | 'unavailable';
    mediaStorage: 'configured' | 'unconfigured';
    pushDelivery: 'available' | 'limited' | 'unconfigured';
  };
  notices: string[];
}

export interface TopAdminSystemHealthResponse {
  role: 'TOP_ADMIN';
  overallStatus: SystemHealthOverallStatus;
  checkedAt: string;
  services: {
    api: 'operational' | 'degraded';
    database: 'operational' | 'degraded' | 'unavailable';
    mediaStorage: 'configured' | 'unconfigured';
    pushDelivery: 'available' | 'limited' | 'unconfigured';
  };
  runtime: {
    nodeVersion: string;
    platform: string;
    uptimeSeconds: number;
    memoryRssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    environment: string;
    vercelRegion?: string;
  };
  firebaseAdmin: {
    projectId: string;
    databaseId: string;
    credentialsConfigured: boolean;
    authReady: boolean;
    firestoreReady: boolean;
    messagingReady: boolean;
    firestoreLatencyMs: number | null;
    firestoreReachable: boolean;
    firestoreErrorSummary: string | null;
    fcmPermissionAvailable: boolean;
    fcmStatusReason: string | null;
  };
  cloudinary: {
    configured: boolean;
    cloudNameConfigured: boolean;
    apiKeyConfigured: boolean;
    apiSecretConfigured: boolean;
  };
  notices: string[];
}

export type SystemHealthResponse = AdminSystemHealthResponse | TopAdminSystemHealthResponse;

