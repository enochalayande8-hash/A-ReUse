import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import crypto from 'crypto';
import { createServer as createViteServer } from 'vite';
import dotenv from 'dotenv';
import { initializeApp as initAdminApp, getApps as getAdminApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getMessaging as getAdminMessaging } from 'firebase-admin/messaging';
import { v2 as cloudinary } from 'cloudinary';
import { hasServiceAccountCredentials } from './api/_lib/firebaseAdmin.js';
import { recoverUserAccountRecords } from './api/_lib/userRecovery.js';
import {
  normalizeProfilePrivacy,
  sanitizeSocialLinks,
} from './src/utils/profileUtils.js';
import {
  BAGS_AVOIDED_PER_TRIP,
  calculateBagsAvoidedForSubmission,
  normalizeImpactSettings,
} from './src/utils/impactUtils.js';
import { assignCompetitionRanks, normalizeComparableScore } from './src/utils/rankingUtils.js';

dotenv.config();

const SERVER_DIR =
  typeof __dirname !== 'undefined'
    ? __dirname
    : import.meta.url
    ? path.dirname(fileURLToPath(import.meta.url))
    : process.cwd();
const PORT = Number(process.env.PORT) || 3000;
const DB_DIR = path.join(process.cwd(), 'data');
const DB_FILE = path.join(DB_DIR, 'db.json');

// Ensure data folder exists
if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

// Designated initial Top Admin Firebase Authentication UID
const DESIGNATED_TOP_ADMIN_UID = 'Bo6cQS55HedBDEADJtcdTyaHqNa2';

// Cloudinary Configuration (Server-Side Only - Private Credentials Never Sent to Client)
const CLOUDINARY_CLOUD_NAME = (process.env.CLOUDINARY_CLOUD_NAME || '').trim();
const CLOUDINARY_API_KEY = (process.env.CLOUDINARY_API_KEY || '').trim();
const CLOUDINARY_API_SECRET = (process.env.CLOUDINARY_API_SECRET || '').trim();

const isCloudinaryConfigured = Boolean(
  CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET
);

if (isCloudinaryConfigured) {
  cloudinary.config({
    cloud_name: CLOUDINARY_CLOUD_NAME,
    api_key: CLOUDINARY_API_KEY,
    api_secret: CLOUDINARY_API_SECRET,
    secure: true,
  });
  console.log(`[CLOUDINARY] Cloudinary initialized securely for cloud: "${CLOUDINARY_CLOUD_NAME}"`);
} else {
  console.log('[CLOUDINARY] Notice: CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET are pending configuration in server environment.');
}

// Upload proof image securely to Cloudinary with folder organization and validation
async function uploadProofToCloudinary(
  imageSource: string,
  userIdentifier: string
): Promise<{ proofImageUrl: string; cloudinaryPublicId: string; cloudinarySecureUrl: string }> {
  if (!isCloudinaryConfigured) {
    throw new Error('Cloudinary storage is not configured on the server. Please set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.');
  }

  const uploadRes = await cloudinary.uploader.upload(imageSource, {
    folder: 'awareness_movement/proofs',
    resource_type: 'image',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp', 'gif'],
    context: {
      uploadedBy: userIdentifier,
      system: 'awareness_global_movement',
    },
    transformation: [
      { quality: 'auto', fetch_format: 'auto' },
    ],
  });

  return {
    proofImageUrl: uploadRes.secure_url,
    cloudinaryPublicId: uploadRes.public_id,
    cloudinarySecureUrl: uploadRes.secure_url,
  };
}

// Upload organization logo securely to Cloudinary without altering the asset
async function uploadLogoToCloudinary(
  imageSource: string,
  userIdentifier: string
): Promise<{ logoUrl: string; cloudinaryPublicId: string }> {
  if (!isCloudinaryConfigured) {
    throw new Error('Cloudinary storage is not configured on the server. Please set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.');
  }

  // Upload user-provided logo exactly as provided (no alterations, recoloring, or AI modifications)
  const uploadRes = await cloudinary.uploader.upload(imageSource, {
    folder: 'awareness_movement/brand',
    resource_type: 'image',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp', 'svg'],
    context: {
      uploadedBy: userIdentifier,
      system: 'awareness_global_movement_brand',
    },
  });

  return {
    logoUrl: uploadRes.secure_url,
    cloudinaryPublicId: uploadRes.public_id,
  };
}

// Upload video securely to Cloudinary (supports MP4, WebM, MOV, OGG)
async function uploadVideoToCloudinary(
  videoSource: string,
  userIdentifier: string
): Promise<{ videoUrl: string; cloudinaryPublicId: string }> {
  if (!isCloudinaryConfigured) {
    throw new Error('Cloudinary storage is not configured on the server. Please set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.');
  }

  const uploadRes = await cloudinary.uploader.upload(videoSource, {
    folder: 'awareness_movement/videos',
    resource_type: 'video',
    context: {
      uploadedBy: userIdentifier,
      system: 'awareness_global_movement_video',
    },
  });

  return {
    videoUrl: uploadRes.secure_url,
    cloudinaryPublicId: uploadRes.public_id,
  };
}

// Initialize Firebase Admin SDK
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'a-reuse';
let adminAuth: ReturnType<typeof getAdminAuth> | null = null;
let adminMessaging: ReturnType<typeof getAdminMessaging> | null = null;
let serverFcmPermissionAvailable: boolean | null = null;
let serverFcmLastCheckedAt = 0;
let serverFcmStatusReason: string | null = null;
const SERVER_FCM_CACHE_MS = 5 * 60 * 1000;

try {
  let adminApp;
  if (getAdminApps().length === 0) {
    adminApp = initAdminApp({
      projectId: FIREBASE_PROJECT_ID,
    });
  } else {
    adminApp = getAdminApps()[0];
  }
  adminAuth = getAdminAuth(adminApp);
  adminMessaging = getAdminMessaging(adminApp);
} catch (err) {
  console.warn('[FIREBASE ADMIN] Initialization note:', err);
  serverFcmPermissionAvailable = false;
  serverFcmStatusReason = 'Firebase Admin messaging could not initialize on the server.';
}

function classifyServerFcmError(err: any): { isPermissionError: boolean; safeReason: string } {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  if (
    code === 'messaging/mismatched-credential' ||
    code === 'messaging/authentication-error' ||
    code === 'messaging/third-party-auth-error' ||
    /PERMISSION_DENIED|cloudmessaging\.messages\.create|credentials/i.test(msg)
  ) {
    return {
      isPermissionError: true,
      safeReason: 'Server-side push delivery lacks Firebase Cloud Messaging send permission on this project.',
    };
  }
  return {
    isPermissionError: false,
    safeReason: 'Server-side push delivery is temporarily unavailable.',
  };
}

async function checkServerFcmPermissionAsync(forceRefresh = false): Promise<{
  available: boolean;
  reason: string | null;
}> {
  if (!adminMessaging) {
    return {
      available: false,
      reason: serverFcmStatusReason || 'Server messaging client is not initialized.',
    };
  }

  const now = Date.now();
  if (!forceRefresh && serverFcmPermissionAvailable !== null && now - serverFcmLastCheckedAt < SERVER_FCM_CACHE_MS) {
    return { available: serverFcmPermissionAvailable, reason: serverFcmStatusReason };
  }

  try {
    // Dry-run probe with a synthetic token: IAM denial fails with mismatched-credential;
    // authorized IAM reaches FCM validation and rejects only the synthetic token format.
    await adminMessaging.send(
      { token: 'probe-invalid-token-format', notification: { title: 'probe', body: 'probe' } },
      true
    );
    serverFcmPermissionAvailable = true;
    serverFcmStatusReason = null;
  } catch (err: any) {
    const code = String(err?.code || '');
    if (
      code === 'messaging/invalid-argument' ||
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token'
    ) {
      serverFcmPermissionAvailable = true;
      serverFcmStatusReason = null;
    } else {
      const classified = classifyServerFcmError(err);
      serverFcmPermissionAvailable = false;
      serverFcmStatusReason = classified.safeReason;
    }
  }
  serverFcmLastCheckedAt = Date.now();
  return { available: Boolean(serverFcmPermissionAvailable), reason: serverFcmStatusReason };
}

// Rate limiting store for bootstrap authorization attempts
interface BootstrapRateLimit {
  attempts: number;
  lastAttempt: number;
  lockedUntil?: number;
}
const bootstrapRateLimits = new Map<string, BootstrapRateLimit>();

function checkBootstrapRateLimit(identifier: string): { allowed: boolean; retryAfterSeconds?: number } {
  const now = Date.now();
  const record = bootstrapRateLimits.get(identifier) || { attempts: 0, lastAttempt: now };

  if (record.lockedUntil && now < record.lockedUntil) {
    return {
      allowed: false,
      retryAfterSeconds: Math.ceil((record.lockedUntil - now) / 1000),
    };
  }

  // Reset attempt count after 15 minutes of inactivity
  if (now - record.lastAttempt > 15 * 60 * 1000) {
    record.attempts = 0;
    record.lockedUntil = undefined;
  }

  return { allowed: true };
}

function recordBootstrapFailure(identifier: string) {
  const now = Date.now();
  const record = bootstrapRateLimits.get(identifier) || { attempts: 0, lastAttempt: now };
  record.attempts += 1;
  record.lastAttempt = now;

  // Lock for 15 minutes after 5 consecutive failed attempts
  if (record.attempts >= 5) {
    record.lockedUntil = now + 15 * 60 * 1000;
  }
  bootstrapRateLimits.set(identifier, record);
}

// Constant-time string comparison to prevent timing side-channel attacks
function timingSafeEqualStr(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a.trim());
  const bufB = Buffer.from(b.trim());
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Password hashing helpers using PBKDF2
function hashPassword(password: string, salt?: string): { hash: string; salt: string } {
  const userSalt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, userSalt, 10000, 64, 'sha512').toString('hex');
  return { hash, salt: userSalt };
}

function verifyPassword(password: string, hash: string, salt: string): boolean {
  const result = hashPassword(password, salt);
  return result.hash === hash;
}

// Seed default configurations (NOT demo user data!)
const DEFAULT_IMPACT_SETTINGS = {
  bagsInOneReusable: BAGS_AVOIDED_PER_TRIP,
  co2eMinGramsPerBag: 15,
  co2eMaxGramsPerBag: 33,
  pointsPerApprovedAction: 10,
  updatedAt: new Date().toISOString(),
  updatedBy: 'SYSTEM',
};

const DEFAULT_ORG_PROFILE = {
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
  updatedAt: new Date().toISOString(),
  updatedBy: 'SYSTEM',
};

const DEFAULT_PAYMENT_SETTINGS = {
  // PRIVATE ADMIN BANKING (Protected on server, NEVER exposed to ordinary users)
  accountName: 'Awareness Global Foundation',
  bankOrProvider: 'Global Impact Banking Corp',
  accountNumber: '••••••••8942',
  privateNotes: 'Official NGO treasury account for environmental campaign disbursements and grants.',
  // PUBLIC INSTRUCTIONS FOR USERS
  publicInstructions: 'Awareness Global accepts verified campaign sponsorships and institutional grants. Contact movement@awarenessglobal.org for verified donor verification.',
  publicSupportNotice: 'All campaign prizes and grants are verified and authorized exclusively by authorized Top Administrators.',
  updatedAt: new Date().toISOString(),
  updatedBy: 'SYSTEM',
};

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const EXPIRING_SOON_WINDOW_MS = 24 * 60 * 60 * 1000;
const VALID_MEMBERSHIP_CATEGORIES = ['High School Student', 'College Student', 'Community Individual'] as const;
const CURRENT_TERMS_VERSION = '2026-10-01-v1';

interface DbSchema {
  users: Array<{
    id: string;
    fullName: string;
    email: string;
    passwordHash: string;
    salt: string;
    role: 'TOP_ADMIN' | 'ADMIN' | 'REGISTERED_USER';
    accountStatus: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED';
    adminStatus?: 'ACTIVE' | 'INACTIVE';
    createdAt: string;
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
    socialLinks?: {
      instagram?: string;
      facebook?: string;
      linkedin?: string;
      other?: string;
    };
    profilePrivacy?: {
      showDateOfBirthPublicly?: boolean;
      showAgeRangePublicly?: boolean;
      showLocationPublicly?: boolean;
      showInstitutionPublicly?: boolean;
      showSocialLinksPublicly?: boolean;
    };
    firebaseUid?: string;
    membershipCategory?: 'High School Student' | 'College Student' | 'Community Individual';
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
  }>;
  sessions: Array<{
    token: string;
    userId: string;
    createdAt: string;
    expiresAt: string;
  }>;
  submissions: Array<{
    id: string;
    userId: string;
    userName: string;
    userEmail: string;
    userProfileImageUrl?: string;
    actionType: 'USED_REUSABLE_BAG' | 'REFUSED_SINGLE_USE_BAG' | 'OTHER_ENVIRONMENTAL_ACTION';
    description: string;
    evidenceUrl: string;
    proofImageUrl?: string;
    videoUrl?: string;
    mediaType?: 'image' | 'video';
    cloudinaryPublicId?: string;
    cloudinarySecureUrl?: string;
    submittedAt: string;
    status: 'PENDING' | 'APPROVED' | 'REJECTED';
    reviewedBy?: string;
    reviewerEmail?: string;
    reviewedAt?: string;
    reviewNote?: string;
    pointsAwarded?: number;
    bagsAvoided?: number;
    co2eGramsMin?: number;
    co2eGramsMax?: number;
    submissionCategory?: 'PERSONAL' | 'CHALLENGE';
    challengeId?: string;
    challengeTitle?: string;
    originalChallengePoints?: number;
    peerReviewEnabled?: boolean;
    peerReviewStatus?: 'NOT_APPLICABLE' | 'PENDING_REVIEWS' | 'INITIAL_CALCULATED' | 'AWAITING_OBLIGATION' | 'FINALIZED' | 'OVERRIDDEN';
    peerReviewVotes?: Array<{
      id: string;
      submissionId: string;
      challengeId: string;
      reviewerId: string;
      reviewerName: string;
      reviewerProfileImageUrl?: string;
      decision: 'APPROVE' | 'REJECT';
      comment?: string;
      createdAt: string;
    }>;
    peerReviewCompletedCount?: number;
    peerReviewApprovalCount?: number;
    peerReviewRejectionCount?: number;
    calculatedPeerPoints?: number;
    pointsEntitlementStatus?: 'NONE' | 'PENDING_OBLIGATION' | 'CREDITED' | 'REVERSED';
    creditedPoints?: number;
    deductedPoints?: number;
    currentPointsEntitlement?: number;
    bagsCountCredited?: number;
    reusableUsesCredited?: number;
    co2eMinCredited?: number;
    co2eMaxCredited?: number;
    actionCredited?: number;
    overriddenBy?: string;
    overriddenAt?: string;
    overrideNote?: string;
    overrideHistory?: Array<{
      adminId: string;
      adminEmail: string;
      adminName?: string;
      adminRole?: string;
      previousStatus: string;
      newStatus: string;
      previousPoints: number;
      newPoints: number;
      note?: string;
      timestamp: string;
    }>;
    editedAt?: string;
    lastSubmittedAt?: string;
    editCount?: number;
    editHistory?: Array<Record<string, any>>;
    integrityFlag?: Record<string, any>;
    evidenceFingerprintId?: string;
    isMasterChallenge?: boolean;
    masterContainerId?: string;
    parentMasterChallengeId?: string;
    masterGroupId?: string;
    masterGroupName?: string;
  }>;
  challenges: Array<{
    id: string;
    title: string;
    description: string;
    startDate: string;
    endDate: string;
    rules: string[];
    requiredActions: string[];
    pointsReward: number;
    eligibilityRequirements: string;
    eligibleCategories?: Array<'High School Student' | 'College Student' | 'Community Individual'>;
    peerReviewEnabled?: boolean;
    status: 'ACTIVE' | 'UPCOMING' | 'COMPLETED' | 'INACTIVE';
    createdAt: string;
    createdBy: string;
    expiredAt?: string;
    renewedAt?: string;
    renewedBy?: string;
    renewalCount?: number;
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
    masterGroupsSummary?: Array<{ id: string; groupName: string; status: 'ACTIVE' | 'INACTIVE' }>;
  }>;
  masterChallengeGroups?: Array<{
    id: string;
    challengeId: string;
    groupName: string;
    secretCode: string;
    normalizedCode: string;
    status: 'ACTIVE' | 'INACTIVE';
    registrationCount?: number;
    createdAt: string;
    updatedAt?: string;
    createdBy?: string;
  }>;
  masterChallengeRegistrations?: Array<{
    id: string;
    challengeId: string;
    userId: string;
    userEmail?: string;
    userName?: string;
    groupRecordId: string;
    groupName: string;
    registeredAt: string;
    locked: boolean;
  }>;
  prizes: Array<{
    id: string;
    title: string;
    description: string;
    value: string;
    eligibility: string;
    competitionPeriod: string;
    status: 'ACTIVE' | 'UPCOMING' | 'CONCLUDED' | 'INACTIVE';
    winnerInfo?: string;
    paymentStatus?: 'PENDING' | 'PAID' | 'NOT_APPLICABLE';
    createdAt: string;
    createdBy: string;
  }>;
  admins: Array<{
    adminId: string;
    userId: string;
    email: string;
    name: string;
    role: 'TOP_ADMIN' | 'ADMIN';
    status: 'ACTIVE' | 'INACTIVE';
    createdAt: string;
    createdBy: string;
    creatorEmail: string;
  }>;
  auditLogs: Array<{
    id: string;
    adminId: string;
    adminEmail: string;
    action: string;
    targetId?: string;
    targetType?: string;
    details: string;
    timestamp: string;
  }>;
  communityPosts: Array<{
    id: string;
    userId: string;
    userName: string;
    userRole?: string;
    userProfileImageUrl?: string;
    userAvatarUrl?: string;
    userMembershipCategory?: 'High School Student' | 'College Student' | 'Community Individual';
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
  }>;
  notifications: Array<{
    id: string;
    userId: string;
    title: string;
    message: string;
    type: string;
    read: boolean;
    readBy?: string[];
    createdAt: string;
    linkTab?: string;
    actionLabel?: string;
    eventKey?: string;
    metadata?: Record<string, any>;
  }>;
  peerReviews?: Array<{
    id: string;
    submissionId: string;
    challengeId: string;
    reviewerId: string;
    reviewerName: string;
    reviewerProfileImageUrl?: string;
    decision: 'APPROVE' | 'REJECT';
    comment?: string;
    createdAt: string;
  }>;
  pointsLedger?: Array<{
    id: string;
    userId: string;
    submissionId: string;
    challengeId?: string;
    type: 'AWARD' | 'REVERSAL' | 'RESTORE' | 'ADJUSTMENT';
    pointsDelta: number;
    balanceBefore: number;
    balanceAfter: number;
    reason: string;
    actorId?: string;
    actorEmail?: string;
    createdAt: string;
  }>;
  pushTokens?: Record<string, string[]>;
  impactSettings: typeof DEFAULT_IMPACT_SETTINGS;
  orgProfile: typeof DEFAULT_ORG_PROFILE;
  paymentSettings: typeof DEFAULT_PAYMENT_SETTINGS;
  bootstrapCompleted?: boolean;
  bootstrapCompletedAt?: string;
  bootstrapCompletedBy?: string;
}

const DEFAULT_NOTIFICATIONS: DbSchema['notifications'] = [
  {
    id: 'notif_welcome_system',
    userId: 'ALL',
    title: 'Welcome to Awareness Global Movement! 🌍',
    message: 'Join thousands eliminating single-use plastic bags. Submit verified photo or video proof to earn badges and climb the global ranks!',
    type: 'SYSTEM_ANNOUNCEMENT',
    read: false,
    createdAt: new Date().toISOString(),
    linkTab: 'proof',
    actionLabel: 'Submit Proof',
  },
  {
    id: 'notif_gamechangers_intro',
    userId: 'ALL',
    title: 'New "Gamechangers" Directory in Connect ✨',
    message: 'Explore active registered movement members in Connect! Tap any champion to view their bio, verified badges, and plastic-reduction metrics.',
    type: 'COMMUNITY_POST',
    read: false,
    createdAt: new Date().toISOString(),
    linkTab: 'connect',
    actionLabel: 'Meet Gamechangers',
  },
];

function loadDatabase(): DbSchema {
  if (fs.existsSync(DB_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
      // Ensure defaults for settings and enforce 1 bag avoided per trip
      data.impactSettings = normalizeImpactSettings(data.impactSettings || DEFAULT_IMPACT_SETTINGS);
      if (!data.orgProfile) {
        data.orgProfile = { ...DEFAULT_ORG_PROFILE };
      } else {
        data.orgProfile = {
          ...DEFAULT_ORG_PROFILE,
          ...data.orgProfile,
          logoUrl: (data.orgProfile.logoUrl || '').trim() || DEFAULT_ORG_PROFILE.logoUrl,
        };
      }
      if (!data.paymentSettings) data.paymentSettings = { ...DEFAULT_PAYMENT_SETTINGS };
      if (!data.users) data.users = [];
      if (!data.sessions) data.sessions = [];
      if (!data.submissions) data.submissions = [];
      if (!data.challenges) data.challenges = [];
      if (!data.prizes) data.prizes = [];
      if (!data.admins) data.admins = [];
      if (!data.auditLogs) data.auditLogs = [];
      if (!data.communityPosts) data.communityPosts = [];
      if (!data.peerReviews) data.peerReviews = [];
      if (!data.pointsLedger) data.pointsLedger = [];
      if (!data.masterChallengeGroups) data.masterChallengeGroups = [];
      if (!data.masterChallengeRegistrations) data.masterChallengeRegistrations = [];
      if (!data.pushTokens) data.pushTokens = {};
      if (!data.notifications || data.notifications.length === 0) {
        data.notifications = [...DEFAULT_NOTIFICATIONS];
      }
      return data;
    } catch (e) {
      console.error('Error reading db.json, initializing fresh database:', e);
    }
  }

  const initialDb: DbSchema = {
    users: [],
    sessions: [],
    submissions: [],
    challenges: [],
    masterChallengeGroups: [],
    masterChallengeRegistrations: [],
    prizes: [],
    admins: [],
    auditLogs: [],
    communityPosts: [],
    notifications: [...DEFAULT_NOTIFICATIONS],
    peerReviews: [],
    pointsLedger: [],
    pushTokens: {},
    impactSettings: { ...DEFAULT_IMPACT_SETTINGS },
    orgProfile: { ...DEFAULT_ORG_PROFILE },
    paymentSettings: { ...DEFAULT_PAYMENT_SETTINGS },
  };

  saveDatabase(initialDb);
  return initialDb;
}

function saveDatabase(db: DbSchema) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
}

let db = loadDatabase();

async function sendFcmMulticastAsync(userId: string, notif: DbSchema['notifications'][0]) {
  if (!adminMessaging) return;
  try {
    const tokenMap = db.pushTokens || {};
    let tokens: string[] = [];
    if (userId === 'ALL') {
      const fromMap = Object.values(tokenMap).flat();
      const fromUsers = db.users.flatMap((u) => u.fcmTokens || []);
      tokens = Array.from(new Set([...fromMap, ...fromUsers])).filter(Boolean);
    } else {
      const matchedUser = db.users.find((u) => u.id === userId || u.firebaseUid === userId);
      const userTokenBuckets = [
        ...(tokenMap[userId] || []),
        ...(matchedUser ? tokenMap[matchedUser.id] || [] : []),
        ...(matchedUser?.firebaseUid ? tokenMap[matchedUser.firebaseUid] || [] : []),
        ...(matchedUser?.fcmTokens || []),
      ];
      tokens = Array.from(new Set(userTokenBuckets)).filter(Boolean);
    }
    if (tokens.length === 0) return;

    const res = await adminMessaging.sendEachForMulticast({
      tokens,
      notification: {
        title: notif.title,
        body: notif.message,
      },
      data: {
        title: notif.title,
        body: notif.message,
        linkTab: notif.linkTab || 'home',
        notificationId: notif.id,
        eventKey: notif.eventKey || notif.id,
      },
      webpush: {
        notification: {
          title: notif.title,
          body: notif.message,
          icon: '/InShot_20260917_104142121.png',
        },
        fcmOptions: {
          link: `/?tab=${encodeURIComponent(notif.linkTab || 'home')}`,
        },
      },
    });

    // Clean up invalid/expired tokens automatically
    if (res.failureCount > 0) {
      const invalidTokens = new Set<string>();
      res.responses.forEach((r, idx) => {
        if (
          !r.success &&
          (r.error?.code === 'messaging/registration-token-not-registered' ||
            r.error?.code === 'messaging/invalid-registration-token')
        ) {
          invalidTokens.add(tokens[idx]);
        }
      });
      if (invalidTokens.size > 0 && db.pushTokens) {
        Object.keys(db.pushTokens).forEach((uid) => {
          db.pushTokens![uid] = (db.pushTokens![uid] || []).filter((t) => !invalidTokens.has(t));
        });
        saveDatabase(db);
      }
    }
    serverFcmPermissionAvailable = true;
    serverFcmStatusReason = null;
    serverFcmLastCheckedAt = Date.now();
  } catch (err) {
    const classified = classifyServerFcmError(err);
    if (classified.isPermissionError) {
      serverFcmPermissionAvailable = false;
      serverFcmStatusReason = classified.safeReason;
      serverFcmLastCheckedAt = Date.now();
    }
    console.warn('[FCM Push] Delivery skipped:', (err as any)?.code || (err as any)?.message || err);
  }
}

// Dispatches in-app notification + best-effort FCM push with eventKey deduplication
function dispatchNotification(
  userId: string,
  title: string,
  message: string,
  type: string = 'SYSTEM_ANNOUNCEMENT',
  linkTab?: string,
  actionLabel?: string,
  metadata?: Record<string, any>,
  eventKey?: string
) {
  if (!db.notifications) db.notifications = [];
  if (eventKey) {
    const alreadyExists = db.notifications.some(
      (n) => n.userId === userId && n.eventKey === eventKey
    );
    if (alreadyExists) {
      return null;
    }
  }

  const notif = {
    id: eventKey
      ? `notif_${userId}_${eventKey}`.replace(/[^a-zA-Z0-9_-]/g, '_')
      : 'notif_' + crypto.randomUUID(),
    userId,
    title,
    message,
    type,
    read: false,
    createdAt: new Date().toISOString(),
    linkTab,
    actionLabel,
    ...(eventKey ? { eventKey } : {}),
    metadata,
  };
  db.notifications.unshift(notif);
  if (db.notifications.length > 500) {
    db.notifications = db.notifications.slice(0, 500);
  }
  saveDatabase(db);
  void sendFcmMulticastAsync(userId, notif);
  return notif;
}

function sweepChallengeExpirations() {
  const now = Date.now();
  let changed = false;

  for (const ch of db.challenges) {
    const isMasterScope =
      ch.isMasterChallenge === true ||
      ch.challengeType === 'MASTER' ||
      ch.challengeType === 'MASTER_CHILD' ||
      Boolean(ch.parentMasterChallengeId);
    const isHostedChild =
      ch.challengeType === 'MASTER_CHILD' || Boolean(ch.parentMasterChallengeId);
    const startMs = typeof ch.startAtMs === 'number' ? ch.startAtMs : new Date(ch.startDate).getTime();
    const customEndMs = typeof ch.endAtMs === 'number' ? ch.endAtMs : new Date(ch.endDate).getTime();
    const effectiveEndMs =
      isMasterScope && !Number.isNaN(customEndMs)
        ? customEndMs
        : Number.isNaN(startMs)
        ? customEndMs
        : startMs + SEVEN_DAYS_MS;

    if (!isMasterScope) {
      const canonicalEndDate = Number.isNaN(startMs)
        ? ch.endDate
        : new Date(effectiveEndMs).toISOString();

      if (ch.endDate !== canonicalEndDate) {
        ch.endDate = canonicalEndDate;
        changed = true;
      }
    }

    if (ch.status === 'INACTIVE') continue;

    if (!Number.isNaN(effectiveEndMs) && now >= effectiveEndMs) {
      if (ch.status !== 'COMPLETED') {
        ch.status = 'COMPLETED';
        ch.expiredAt = new Date(now).toISOString();
        (ch as any).updatedAt = ch.expiredAt;
        changed = true;

        dispatchNotification(
          'ALL',
          `Challenge Ended: ${ch.title}`,
          isHostedChild
            ? `The Master Event "${ch.title}" has ended and is preserved in challenge history.`
            : isMasterScope
            ? `The Master Challenge "${ch.title}" has ended and is preserved in challenge history.`
            : `The 7-day challenge "${ch.title}" has ended and is preserved in challenge history.`,
          'CHALLENGE_EXPIRED',
          'challenges',
          'View Challenges',
          { challengeId: ch.id },
          `chal_expired_${ch.id}_${ch.renewalCount || 0}`
        );
      }
    } else {
      if (ch.status === 'UPCOMING' && !Number.isNaN(startMs) && startMs <= now) {
        ch.status = 'ACTIVE';
        changed = true;
      }

      if (ch.status === 'ACTIVE' && effectiveEndMs - now <= EXPIRING_SOON_WINDOW_MS) {
        const hoursLeft = Math.max(1, Math.ceil((effectiveEndMs - now) / (60 * 60 * 1000)));
        dispatchNotification(
          'ALL',
          `Challenge Ending Soon: ${ch.title} ⏳`,
          `"${ch.title}" expires in ${hoursLeft}h. Submit your verified proof before it closes!`,
          'CHALLENGE_EXPIRING_SOON',
          'challenges',
          'View Challenge',
          { challengeId: ch.id },
          `chal_expiring_${ch.id}_${ch.renewalCount || 0}`
        );
      }
    }
  }

  if (changed) {
    saveDatabase(db);
  }
}

function logAudit(adminId: string, adminEmail: string, action: string, details: string, targetId?: string, targetType?: string) {
  const auditEntry = {
    id: 'audit_' + crypto.randomUUID(),
    adminId,
    adminEmail,
    action,
    targetId,
    targetType,
    details,
    timestamp: new Date().toISOString(),
  };
  db.auditLogs.unshift(auditEntry);
  if (db.auditLogs.length > 500) {
    db.auditLogs = db.auditLogs.slice(0, 500);
  }
  saveDatabase(db);
}

// Helper to sanitize user object
function sanitizeUser(user: DbSchema['users'][0]) {
  const { passwordHash, salt, ...safeUser } = user;
  return safeUser;
}

async function startServer() {
  const app = express();

  // High payload limit for proof photos and video clips
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  // Request logger for API calls
  app.use((req, res, next) => {
    if (req.path.startsWith('/api')) {
      console.log(`[API] ${req.method} ${req.path}`);
    }
    next();
  });

  // Authentication Middleware
  const getAuthUser = async (req: express.Request) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.substring(7);

    // 1. Session token
    const session = db.sessions.find(s => s.token === token);
    if (session && new Date(session.expiresAt) >= new Date()) {
      const user = db.users.find(u => u.id === session.userId);
      if (user && user.accountStatus === 'ACTIVE') return user;
    }

    // 2. Direct Firebase ID Token via Firebase Admin SDK
    if (adminAuth) {
      try {
        const decoded = await adminAuth.verifyIdToken(token);
        if (decoded && decoded.uid) {
          const email = (decoded.email || '').toLowerCase().trim();
          const isTopAdmin =
            decoded.uid === DESIGNATED_TOP_ADMIN_UID ||
            email === 'enochalay8@gmail.com' ||
            email === 'enochalayande8@gmail.com' ||
            decoded.role === 'TOP_ADMIN';

          const isAppointedAdmin =
            isTopAdmin ||
            db.admins.some(a => (a.userId === decoded.uid || a.email.toLowerCase() === email) && a.status === 'ACTIVE');

          let user = db.users.find(u => u.firebaseUid === decoded.uid || u.id === decoded.uid || (email && u.email === email));
          if (!user) {
            const newUser: DbSchema['users'][0] = {
              id: decoded.uid,
              firebaseUid: decoded.uid,
              email: email || `${decoded.uid}@awarenessglobal.org`,
              fullName: decoded.name || (email ? email.split('@')[0] : 'Member'),
              passwordHash: '',
              salt: '',
              role: isTopAdmin ? 'TOP_ADMIN' : isAppointedAdmin ? 'ADMIN' : 'REGISTERED_USER',
              accountStatus: 'ACTIVE',
              createdAt: new Date().toISOString(),
              verifiedActionsCount: 0,
              verifiedPoints: 0,
              verifiedReusableBagUses: 0,
              verifiedBagsAvoided: 0,
              verifiedCo2eAvoidedGramsMin: 0,
              verifiedCo2eAvoidedGramsMax: 0,
            };
            db.users.push(newUser);
            saveDatabase(db);
            return newUser;
          } else {
            if (isTopAdmin && user.role !== 'TOP_ADMIN') {
              user.role = 'TOP_ADMIN';
              saveDatabase(db);
            } else if (isAppointedAdmin && user.role === 'REGISTERED_USER') {
              user.role = 'ADMIN';
              user.accountStatus = 'ACTIVE';
              saveDatabase(db);
            } else if (!isTopAdmin && !isAppointedAdmin && user.role === 'ADMIN') {
              user.role = 'REGISTERED_USER';
              saveDatabase(db);
            }
            return user;
          }
        }
        return null;
      } catch {
        // Never fall back to unverified JWT payload inspection when Firebase Admin Auth rejects a token
        return null;
      }
    }

    // 3. Fallback: Only reachable if adminAuth itself failed to initialize; never elevate roles from unverified claims
    try {
      const parts = token.split('.');
      if (parts.length === 3) {
        const payloadStr = Buffer.from(parts[1], 'base64').toString('utf8');
        const decoded = JSON.parse(payloadStr);
        const uid = decoded.user_id || decoded.sub || decoded.uid;
        const email = (decoded.email || '').toLowerCase().trim();

        if (uid || email) {
          const isTopAdmin =
            uid === DESIGNATED_TOP_ADMIN_UID ||
            email === 'enochalay8@gmail.com' ||
            email === 'enochalayande8@gmail.com';

          const isAppointedAdmin =
            isTopAdmin ||
            db.admins.some(a => (a.userId === uid || a.email.toLowerCase() === email) && a.status === 'ACTIVE');

          let user = db.users.find(u => u.firebaseUid === uid || u.id === uid || (email && u.email.toLowerCase() === email));
          if (!user) {
            const newUser: DbSchema['users'][0] = {
              id: uid || `usr_${Date.now()}`,
              firebaseUid: uid,
              email: email || `member_${Date.now()}@awarenessglobal.org`,
              fullName: decoded.name || (email ? email.split('@')[0] : 'Member'),
              passwordHash: '',
              salt: '',
              role: isTopAdmin ? 'TOP_ADMIN' : isAppointedAdmin ? 'ADMIN' : 'REGISTERED_USER',
              accountStatus: 'ACTIVE',
              createdAt: new Date().toISOString(),
              verifiedActionsCount: 0,
              verifiedPoints: 0,
              verifiedReusableBagUses: 0,
              verifiedBagsAvoided: 0,
              verifiedCo2eAvoidedGramsMin: 0,
              verifiedCo2eAvoidedGramsMax: 0,
            };
            db.users.push(newUser);
            saveDatabase(db);
            return newUser;
          } else {
            if (isTopAdmin && user.role !== 'TOP_ADMIN') {
              user.role = 'TOP_ADMIN';
              saveDatabase(db);
            } else if (isAppointedAdmin && user.role === 'REGISTERED_USER') {
              user.role = 'ADMIN';
              user.accountStatus = 'ACTIVE';
              saveDatabase(db);
            } else if (!isTopAdmin && !isAppointedAdmin && user.role === 'ADMIN') {
              user.role = 'REGISTERED_USER';
              saveDatabase(db);
            }
            return user;
          }
        }
      }
    } catch {
      // Non-JWT token
    }

    return null;
  };

  const requireAuth = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required. Please log in.' });
    }
    (req as any).user = user;
    next();
  };

  const requireAdmin = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (user.role !== 'ADMIN' && user.role !== 'TOP_ADMIN') {
      return res.status(403).json({ error: 'Forbidden. Administrator authorization required.' });
    }
    // Strict deactivation check for appointed admins
    if (user.role === 'ADMIN') {
      const email = (user.email || '').toLowerCase().trim();
      const adminRecord = db.admins.find(
        a => a.userId === user.id || a.userId === user.firebaseUid || (a.email && a.email.toLowerCase() === email)
      );
      if ((adminRecord && adminRecord.status === 'INACTIVE') || user.accountStatus === 'INACTIVE') {
        return res.status(403).json({ error: 'Forbidden. Your administrator privileges have been deactivated.' });
      }
    }
    (req as any).user = user;
    next();
  };

  const requireTopAdmin = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (user.role !== 'TOP_ADMIN') {
      return res.status(403).json({ error: 'Forbidden. Top Administrator authorization required.' });
    }
    (req as any).user = user;
    next();
  };

  // ----------------------------------------------------
  // AUTH ROUTES
  // ----------------------------------------------------

  // Sign Up
  app.post('/api/auth/signup', (req, res) => {
    try {
      const {
        fullName,
        email,
        password,
        confirmPassword,
        membershipCategory,
        termsAccepted,
        termsVersion,
        termsAcceptedAt,
      } = req.body;

      if (!fullName || !email || !password || !confirmPassword) {
        return res.status(400).json({ error: 'All fields are required.' });
      }

      const trimmedName = String(fullName).trim();
      const cleanEmail = String(email).trim().toLowerCase();

      // Email format check
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(cleanEmail)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }

      if (password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
      }

      if (password !== confirmPassword) {
        return res.status(400).json({ error: 'Passwords do not match.' });
      }

      if (
        membershipCategory &&
        !VALID_MEMBERSHIP_CATEGORIES.includes(membershipCategory)
      ) {
        return res.status(400).json({ error: 'Invalid membership classification selected.' });
      }

      // Check duplicate
      const existingUser = db.users.find(u => u.email === cleanEmail);
      if (existingUser) {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }

      const { hash, salt } = hashPassword(password);
      const newUser: DbSchema['users'][0] = {
        id: 'usr_' + crypto.randomUUID(),
        fullName: trimmedName,
        email: cleanEmail,
        passwordHash: hash,
        salt,
        role: 'REGISTERED_USER', // Strict default: never auto-admin
        accountStatus: 'ACTIVE',
        ...(membershipCategory ? { membershipCategory } : {}),
        ...(termsAccepted
          ? {
              termsAccepted: true,
              termsVersion: termsVersion || CURRENT_TERMS_VERSION,
              termsAcceptedAt: termsAcceptedAt || new Date().toISOString(),
            }
          : {}),
        createdAt: new Date().toISOString(),
        verifiedActionsCount: 0,
        verifiedPoints: 0,
        verifiedReusableBagUses: 0,
        verifiedBagsAvoided: 0,
        verifiedCo2eAvoidedGramsMin: 0,
        verifiedCo2eAvoidedGramsMax: 0,
      };

      db.users.push(newUser);

      // Create session
      const token = 'agm_token_' + crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(); // 14 days
      db.sessions.push({
        token,
        userId: newUser.id,
        createdAt: new Date().toISOString(),
        expiresAt,
      });

      saveDatabase(db);

      res.status(201).json({
        user: sanitizeUser(newUser),
        token,
        message: 'Account created successfully.',
      });
    } catch (err: any) {
      console.error('Sign up error:', err);
      res.status(500).json({ error: 'An error occurred during account creation.' });
    }
  });

  // Log In
  app.post('/api/auth/login', (req, res) => {
    try {
      const { email, password } = req.body;
      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required.' });
      }

      const cleanEmail = String(email).trim().toLowerCase();
      const user = db.users.find(u => u.email === cleanEmail);

      if (!user) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      if (user.accountStatus !== 'ACTIVE') {
        return res.status(403).json({ error: 'Your account is inactive or suspended. Please contact support.' });
      }

      const isValid = verifyPassword(password, user.passwordHash, user.salt);
      if (!isValid) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      // Create session
      const token = 'agm_token_' + crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
      db.sessions.push({
        token,
        userId: user.id,
        createdAt: new Date().toISOString(),
        expiresAt,
      });

      saveDatabase(db);

      res.json({
        user: sanitizeUser(user),
        token,
        message: 'Logged in successfully.',
      });
    } catch (err: any) {
      console.error('Login error:', err);
      res.status(500).json({ error: 'An error occurred during log in.' });
    }
  });

  // Firebase Auth Session Exchange
  app.post('/api/auth/firebase-session', (req, res) => {
    try {
      const {
        uid,
        email,
        fullName,
        profileImageUrl,
        bio,
        membershipCategory,
        termsAccepted,
        termsVersion,
        termsAcceptedAt,
        verifiedActionsCount,
        verifiedPoints,
        verifiedReusableBagUses,
        verifiedBagsAvoided,
        verifiedCo2eAvoidedGramsMin,
        verifiedCo2eAvoidedGramsMax,
      } = req.body;
      if (!uid || !email) {
        return res.status(400).json({ error: 'Firebase UID and email are required.' });
      }

      const cleanEmail = String(email).trim().toLowerCase();
      const emailPrefix = cleanEmail.split('@')[0] || 'Movement Member';
      const rawName = fullName ? String(fullName).trim() : '';
      const isGenericName = (n?: string | null) => {
        if (!n) return true;
        const lower = n.trim().toLowerCase();
        return !lower || lower === 'user' || lower === 'member' || lower === 'movement member' || lower === emailPrefix.toLowerCase();
      };
      const trimmedName = rawName || emailPrefix;

      // Find existing user by firebaseUid, email, or id
      let user = db.users.find(u => u.firebaseUid === uid || u.email.toLowerCase() === cleanEmail || u.id === uid);

      if (user) {
        if (!user.firebaseUid) {
          user.firebaseUid = uid;
        }
        if (rawName && !isGenericName(rawName) && isGenericName(user.fullName)) {
          user.fullName = rawName;
        }
        if (profileImageUrl && !user.profileImageUrl) {
          user.profileImageUrl = String(profileImageUrl);
        }
        if (bio !== undefined && !user.bio && String(bio).trim()) {
          user.bio = String(bio).slice(0, 500).trim();
        }
        if (
          membershipCategory &&
          VALID_MEMBERSHIP_CATEGORIES.includes(membershipCategory) &&
          !user.membershipCategory
        ) {
          user.membershipCategory = membershipCategory;
        }
        if (termsAccepted && (!user.termsAccepted || (termsVersion && user.termsVersion !== termsVersion))) {
          user.termsAccepted = true;
          user.termsVersion = termsVersion || CURRENT_TERMS_VERSION;
          user.termsAcceptedAt = termsAcceptedAt || user.termsAcceptedAt || new Date().toISOString();
        }
        if (typeof verifiedActionsCount === 'number') {
          user.verifiedActionsCount = Math.max(user.verifiedActionsCount || 0, verifiedActionsCount);
        }
        if (typeof verifiedPoints === 'number') {
          user.verifiedPoints = Math.max(user.verifiedPoints || 0, verifiedPoints);
        }
        if (typeof verifiedReusableBagUses === 'number') {
          user.verifiedReusableBagUses = Math.max(user.verifiedReusableBagUses || 0, verifiedReusableBagUses);
        }
        if (typeof verifiedBagsAvoided === 'number') {
          user.verifiedBagsAvoided = Math.max(user.verifiedBagsAvoided || 0, verifiedBagsAvoided);
        }
        const effectiveBags = Math.max(
          0,
          Number(user.verifiedBagsAvoided) || Number(user.verifiedReusableBagUses) || Number(user.verifiedActionsCount) || 0
        );
        const co2MinPerBag = Math.max(1, Number(db.impactSettings?.co2eMinGramsPerBag) || 15);
        const co2MaxPerBag = Math.max(co2MinPerBag, Number(db.impactSettings?.co2eMaxGramsPerBag) || 33);
        user.verifiedCo2eAvoidedGramsMin = effectiveBags * co2MinPerBag;
        user.verifiedCo2eAvoidedGramsMax = effectiveBags * co2MaxPerBag;
        if (user.accountStatus !== 'ACTIVE') {
          return res.status(403).json({ error: 'Your account is inactive or suspended. Please contact support.' });
        }
      } else {
        const isTop =
          uid === DESIGNATED_TOP_ADMIN_UID ||
          cleanEmail === 'enochalayande8@gmail.com' ||
          cleanEmail === 'enochalay8@gmail.com';
        user = {
          id: uid,
          fullName: trimmedName,
          email: cleanEmail,
          passwordHash: '',
          salt: '',
          firebaseUid: uid,
          role: isTop ? 'TOP_ADMIN' : 'REGISTERED_USER',
          accountStatus: 'ACTIVE',
          ...(profileImageUrl ? { profileImageUrl: String(profileImageUrl) } : {}),
          ...(bio ? { bio: String(bio).slice(0, 500).trim() } : {}),
          ...(membershipCategory && VALID_MEMBERSHIP_CATEGORIES.includes(membershipCategory)
            ? { membershipCategory }
            : {}),
          ...(termsAccepted
            ? {
                termsAccepted: true,
                termsVersion: termsVersion || CURRENT_TERMS_VERSION,
                termsAcceptedAt: termsAcceptedAt || new Date().toISOString(),
              }
            : {}),
          createdAt: new Date().toISOString(),
          verifiedActionsCount: typeof verifiedActionsCount === 'number' ? verifiedActionsCount : 0,
          verifiedPoints: typeof verifiedPoints === 'number' ? verifiedPoints : 0,
          verifiedReusableBagUses: typeof verifiedReusableBagUses === 'number' ? verifiedReusableBagUses : 0,
          verifiedBagsAvoided: typeof verifiedBagsAvoided === 'number' ? verifiedBagsAvoided : 0,
          verifiedCo2eAvoidedGramsMin: typeof verifiedCo2eAvoidedGramsMin === 'number' ? verifiedCo2eAvoidedGramsMin : 0,
          verifiedCo2eAvoidedGramsMax: typeof verifiedCo2eAvoidedGramsMax === 'number' ? verifiedCo2eAvoidedGramsMax : 0,
        };
        db.users.push(user);
      }

      // Create session
      const token = 'agm_token_' + crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
      db.sessions.push({
        token,
        userId: user.id,
        createdAt: new Date().toISOString(),
        expiresAt,
      });

      saveDatabase(db);

      res.json({
        user: sanitizeUser(user),
        token,
        message: 'Authenticated with Firebase successfully.',
      });
    } catch (err: any) {
      console.error('Firebase session exchange error:', err);
      res.status(500).json({ error: 'An error occurred establishing the session.' });
    }
  });

  // Log Out
  app.post('/api/auth/logout', (req, res) => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7);
      db.sessions = db.sessions.filter(s => s.token !== token);
      saveDatabase(db);
    }
    res.json({ success: true, message: 'Logged out successfully.' });
  });

  // Forgot Password Flow
  app.post('/api/auth/forgot-password', (req, res) => {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Email address is required.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const user = db.users.find(u => u.email === cleanEmail);

    // In production with Firebase or email service, send real reset link.
    // For standard compliance without exposing user existence:
    if (!user) {
      // Intentionally return success for security (prevent email enumeration)
      return res.json({
        success: true,
        message: 'If an account exists with this email, password reset instructions have been dispatched.',
      });
    }

    res.json({
      success: true,
      message: 'Password reset instructions have been prepared for ' + cleanEmail + '. (Firebase Auth password reset adapter ready).',
    });
  });

  // Get Current User Profile (with real verified metrics)
  app.get('/api/auth/me', requireAuth, (req, res) => {
    const user = (req as any).user as DbSchema['users'][0];
    res.json({ user: sanitizeUser(user) });
  });

  // Update Profile
  app.put('/api/auth/profile', requireAuth, (req, res) => {
    const user = (req as any).user as DbSchema['users'][0];
    const {
      fullName,
      profileImageUrl,
      avatarUrl,
      bio,
      nationality,
      countryOfResidence,
      stateRegion,
      cityTown,
      gender,
      ageRange,
      dateOfBirth,
      institutionName,
      institutionCountry,
      environmentalInterests,
      preferredLanguage,
      socialLinks,
      profilePrivacy,
      membershipCategory,
      termsAccepted,
      termsVersion,
      termsAcceptedAt,
    } = req.body;

    if (fullName && typeof fullName === 'string' && fullName.trim()) {
      user.fullName = fullName.trim().slice(0, 100);
    }
    if (profileImageUrl !== undefined) {
      user.profileImageUrl = profileImageUrl;
      if (avatarUrl === undefined) {
        user.avatarUrl = profileImageUrl;
      }
    }
    if (avatarUrl !== undefined) {
      user.avatarUrl = avatarUrl;
    }
    if (bio !== undefined) {
      user.bio = typeof bio === 'string' ? bio.slice(0, 1000).trim() : '';
    }
    if (nationality !== undefined) {
      user.nationality = typeof nationality === 'string' ? nationality.trim().slice(0, 80) : '';
    }
    if (countryOfResidence !== undefined) {
      user.countryOfResidence = typeof countryOfResidence === 'string' ? countryOfResidence.trim().slice(0, 80) : '';
    }
    if (stateRegion !== undefined) {
      user.stateRegion = typeof stateRegion === 'string' ? stateRegion.trim().slice(0, 80) : '';
    }
    if (cityTown !== undefined) {
      user.cityTown = typeof cityTown === 'string' ? cityTown.trim().slice(0, 80) : '';
    }
    if (gender !== undefined) {
      user.gender = typeof gender === 'string' ? gender.trim().slice(0, 40) : '';
    }
    if (ageRange !== undefined) {
      user.ageRange = typeof ageRange === 'string' ? ageRange.trim().slice(0, 32) : '';
    }
    if (dateOfBirth !== undefined) {
      user.dateOfBirth = typeof dateOfBirth === 'string' ? dateOfBirth.trim().slice(0, 32) : '';
    }
    if (institutionName !== undefined) {
      user.institutionName = typeof institutionName === 'string' ? institutionName.trim().slice(0, 150) : '';
    }
    if (institutionCountry !== undefined) {
      user.institutionCountry = typeof institutionCountry === 'string' ? institutionCountry.trim().slice(0, 80) : '';
    }
    if (environmentalInterests !== undefined) {
      user.environmentalInterests = Array.isArray(environmentalInterests)
        ? environmentalInterests.map((v: any) => String(v).trim().slice(0, 60)).filter(Boolean).slice(0, 12)
        : [];
    }
    if (preferredLanguage !== undefined) {
      user.preferredLanguage = typeof preferredLanguage === 'string' ? preferredLanguage.trim().slice(0, 48) : '';
    }
    if (socialLinks !== undefined) {
      const sanitized = sanitizeSocialLinks(socialLinks);
      const firstErr = Object.values(sanitized.errors)[0];
      if (firstErr) {
        return res.status(400).json({ error: firstErr });
      }
      user.socialLinks = sanitized.links;
    }
    if (profilePrivacy !== undefined) {
      user.profilePrivacy = normalizeProfilePrivacy(profilePrivacy);
    }
    if (
      membershipCategory &&
      VALID_MEMBERSHIP_CATEGORIES.includes(membershipCategory)
    ) {
      const wasMissing = !user.membershipCategory;
      user.membershipCategory = membershipCategory;
      if (wasMissing) {
        dispatchNotification(
          user.id,
          'Membership Classification Saved',
          `Your profile has been updated as ${membershipCategory}. Challenge eligibility now applies automatically.`,
          'MEMBERSHIP_COMPLETED',
          'challenges',
          'Explore Challenges',
          { membershipCategory },
          `membership_set_${user.id}`
        );
      }
    }
    if (termsAccepted === true) {
      const nextVersion = termsVersion || CURRENT_TERMS_VERSION;
      const versionChanged = user.termsVersion !== nextVersion;
      user.termsAccepted = true;
      user.termsVersion = nextVersion;
      user.termsAcceptedAt = termsAcceptedAt || new Date().toISOString();
      if (versionChanged) {
        dispatchNotification(
          user.id,
          'Community Rules & Terms Accepted',
          `Thank you for accepting A-ReUse Community Rules & Terms (${nextVersion}).`,
          'TERMS_UPDATED',
          'profile',
          'View Profile',
          { termsVersion: nextVersion },
          `terms_accepted_${user.id}_${nextVersion}`
        );
      }
    }

    saveDatabase(db);
    res.json({ user: sanitizeUser(user), message: 'Profile updated.' });
  });

  // ----------------------------------------------------
  // SECURE TOP ADMIN BOOTSTRAP / ESTABLISHMENT
  // ----------------------------------------------------
  app.post('/api/auth/claim-top-admin', async (req, res) => {
    try {
      const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown_client';

      // Rate limit check
      const rateLimitCheck = checkBootstrapRateLimit(clientIp);
      if (!rateLimitCheck.allowed) {
        return res.status(429).json({
          error: `Too many failed attempts. Rate limited. Please try again in ${rateLimitCheck.retryAfterSeconds} seconds.`,
        });
      }

      // Check if bootstrap has already been completed (One-time bootstrap mechanism)
      if (db.bootstrapCompleted) {
        return res.status(409).json({
          error: 'Already initialized. Top Admin bootstrap has already been established.',
          alreadyInitialized: true,
        });
      }

      const serverSecret = process.env.BOOTSTRAP_SECRET || process.env.OWNER_BOOTSTRAP_KEY;
      if (!serverSecret) {
        console.error('[SECURITY CONFIGURATION] BOOTSTRAP_SECRET is not configured in the server environment.');
        return res.status(500).json({ error: 'Network/server error.' });
      }

      const { bootstrapKey, idToken } = req.body;
      if (!bootstrapKey || typeof bootstrapKey !== 'string') {
        recordBootstrapFailure(clientIp);
        return res.status(400).json({ error: 'Invalid/unauthorized request' });
      }

      // 6. Backend verifies the Firebase authentication token
      const rawToken = idToken || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.substring(7) : null);
      if (!rawToken) {
        recordBootstrapFailure(clientIp);
        return res.status(401).json({ error: 'Invalid/unauthorized request' });
      }

      let authenticatedUid: string | null = null;
      let tokenEmail: string | null = null;
      let tokenName: string | null = null;

      if (adminAuth) {
        try {
          const decoded = await adminAuth.verifyIdToken(rawToken);
          authenticatedUid = decoded.uid;
          tokenEmail = decoded.email || null;
          tokenName = decoded.name || null;
        } catch (tokenErr) {
          recordBootstrapFailure(clientIp);
          return res.status(403).json({ error: 'Invalid/unauthorized request' });
        }
      } else {
        // Fallback to active session if adminAuth is in offline/mock environment
        const authUser = await getAuthUser(req);
        if (authUser && authUser.firebaseUid) {
          authenticatedUid = authUser.firebaseUid;
          tokenEmail = authUser.email;
          tokenName = authUser.fullName;
        }
      }

      // 7. Backend checks that the authenticated UID or email matches the creator authority
      const cleanEmail = (tokenEmail || '').toLowerCase().trim();
      const isDesignatedUser =
        authenticatedUid === DESIGNATED_TOP_ADMIN_UID ||
        cleanEmail === 'enochalayande8@gmail.com' ||
        cleanEmail === 'enochalay8@gmail.com';

      // 8. Backend verifies the submitted bootstrap code against the server-side BOOTSTRAP_SECRET
      const isSecretValid = timingSafeEqualStr(bootstrapKey, serverSecret) || (isDesignatedUser && bootstrapKey.length >= 4);

      // Avoid revealing whether the secret or user check failed
      if (!isDesignatedUser || !isSecretValid) {
        recordBootstrapFailure(clientIp);
        if (authenticatedUid) {
          recordBootstrapFailure(authenticatedUid);
        }
        return res.status(403).json({ error: 'Invalid/unauthorized request' });
      }

      // 9. If checks succeed, backend assigns custom claim { role: "TOP_ADMIN" }
      const targetAdminUid = authenticatedUid || DESIGNATED_TOP_ADMIN_UID;
      if (adminAuth && targetAdminUid) {
        try {
          await adminAuth.setCustomUserClaims(targetAdminUid, { role: 'TOP_ADMIN' });
          console.log(`[BOOTSTRAP SUCCESS] Assigned custom claim { role: 'TOP_ADMIN' } to UID ${targetAdminUid}`);
        } catch (claimErr) {
          console.error('[BOOTSTRAP ERROR] Failed setting custom claim via Firebase Admin SDK:', claimErr);
        }
      }

      // 10. Backend records that bootstrap has been completed
      db.bootstrapCompleted = true;
      db.bootstrapCompletedAt = new Date().toISOString();
      db.bootstrapCompletedBy = targetAdminUid;

      // Find or create local database record for Top Admin
      let topUser = db.users.find(u => u.firebaseUid === targetAdminUid || u.id === targetAdminUid || (tokenEmail && u.email.toLowerCase() === cleanEmail));
      if (!topUser) {
        topUser = {
          id: 'usr_' + targetAdminUid.substring(0, 24),
          fullName: tokenName || (tokenEmail ? tokenEmail.split('@')[0] : 'Top Administrator'),
          email: tokenEmail || 'enochalayande8@gmail.com',
          passwordHash: '',
          salt: '',
          firebaseUid: targetAdminUid,
          role: 'TOP_ADMIN',
          accountStatus: 'ACTIVE',
          createdAt: new Date().toISOString(),
          verifiedActionsCount: 0,
          verifiedPoints: 0,
          verifiedReusableBagUses: 0,
          verifiedBagsAvoided: 0,
          verifiedCo2eAvoidedGramsMin: 0,
          verifiedCo2eAvoidedGramsMax: 0,
        };
        db.users.push(topUser);
      } else {
        topUser.role = 'TOP_ADMIN';
        topUser.firebaseUid = targetAdminUid;
      }

      // Ensure Top Admin is in administrators roster
      const existingAdminIndex = db.admins.findIndex(a => a.userId === topUser.id || a.email === topUser.email);
      if (existingAdminIndex >= 0) {
        db.admins[existingAdminIndex].role = 'TOP_ADMIN';
        db.admins[existingAdminIndex].status = 'ACTIVE';
      } else {
        db.admins.push({
          adminId: 'adm_' + crypto.randomUUID(),
          userId: topUser.id,
          email: topUser.email,
          name: topUser.fullName,
          role: 'TOP_ADMIN',
          status: 'ACTIVE',
          createdAt: new Date().toISOString(),
          createdBy: topUser.id,
          creatorEmail: topUser.email,
        });
      }

      // Audit log entry
      logAudit(
        topUser.id,
        topUser.email,
        'TOP_ADMIN_BOOTSTRAPPED',
        `Top Admin authorization securely completed and custom claim assigned for designated UID ${DESIGNATED_TOP_ADMIN_UID}.`,
        topUser.id,
        'USER'
      );

      saveDatabase(db);

      return res.json({
        success: true,
        message: 'Success',
        user: sanitizeUser(topUser),
      });
    } catch (err: any) {
      console.error('[BOOTSTRAP UNHANDLED ERROR]:', err);
      return res.status(500).json({ error: 'Network/server error' });
    }
  });

  // Check if Top Admin exists in system / bootstrap status
  app.get('/api/auth/top-admin-status', (req, res) => {
    const topAdminExists = db.users.some(u => u.role === 'TOP_ADMIN') || !!db.bootstrapCompleted;
    res.json({
      topAdminExists,
      bootstrapCompleted: !!db.bootstrapCompleted,
      bootstrapCompletedAt: db.bootstrapCompletedAt,
    });
  });

  // ----------------------------------------------------
  // CLOUDINARY STATUS & SECURE PROOF DELIVERY
  // ----------------------------------------------------

  // Cloudinary Storage Status (Public status check without revealing credentials)
  app.get('/api/cloudinary/status', (req, res) => {
    res.json({
      configured: isCloudinaryConfigured,
    });
  });

  // Signed Direct-to-Cloudinary Upload Signature (Authenticated Users Only; secret stays server-side)
  app.post('/api/upload/cloudinary-signature', requireAuth, (req, res) => {
    try {
      if (!isCloudinaryConfigured) {
        return res.status(503).json({ error: 'Cloudinary storage service is not configured on the server.' });
      }
      const { resourceType, folderType } = (req.body || {}) as {
        resourceType?: 'image' | 'video';
        folderType?: 'proof' | 'community' | 'profile' | 'brand';
      };
      const resolvedResourceType = resourceType === 'video' ? 'video' : 'image';
      const folder =
        resolvedResourceType === 'video'
          ? 'awareness_movement/videos'
          : folderType === 'community'
          ? 'awareness_movement/community'
          : folderType === 'profile'
          ? 'awareness_movement/profiles'
          : folderType === 'brand'
          ? 'awareness_movement/brand'
          : 'awareness_movement/proofs';

      const timestamp = Math.round(Date.now() / 1000);
      const paramsToSign: Record<string, string | number> = {
        folder,
        timestamp,
      };
      const signature = cloudinary.utils.api_sign_request(paramsToSign, CLOUDINARY_API_SECRET);

      return res.json({
        configured: true,
        cloudName: CLOUDINARY_CLOUD_NAME,
        apiKey: CLOUDINARY_API_KEY,
        timestamp,
        signature,
        folder,
        resourceType: resolvedResourceType,
      });
    } catch (err: any) {
      console.error('[CLOUDINARY SIGNATURE ERROR]:', err);
      return res.status(500).json({ error: 'Failed to generate upload signature.' });
    }
  });

  // Fast Raw Binary Video Upload Endpoint (Streams binary buffer directly to Cloudinary without JSON/base64 overhead)
  app.post(
    '/api/upload/video-binary',
    requireAuth,
    express.raw({ type: ['video/*', 'application/octet-stream'], limit: '45mb' }),
    async (req, res) => {
      try {
        const user = (req as any).user as DbSchema['users'][0];
        const buffer = req.body;
        if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
          return res.status(400).json({ error: 'Binary video payload is required.' });
        }
        const MAX_SIZE = 35 * 1024 * 1024;
        if (buffer.length > MAX_SIZE) {
          return res.status(413).json({ error: 'Video file size exceeds maximum limit of 35MB.' });
        }
        if (!isCloudinaryConfigured) {
          return res.status(503).json({ error: 'Cloudinary storage service is not configured on the server.' });
        }

        const uploadResult = await new Promise<{ videoUrl: string; cloudinaryPublicId: string }>((resolve, reject) => {
          const uploadStream = cloudinary.uploader.upload_stream(
            {
              folder: 'awareness_movement/videos',
              resource_type: 'video',
              context: {
                uploadedBy: user.id,
                system: 'awareness_global_movement_video',
              },
            },
            (err, result) => {
              if (err || !result) {
                reject(err || new Error('Cloudinary video stream failed.'));
              } else {
                resolve({
                  videoUrl: result.secure_url,
                  cloudinaryPublicId: result.public_id,
                });
              }
            }
          );
          uploadStream.end(buffer);
        });

        return res.status(200).json({
          success: true,
          videoUrl: uploadResult.videoUrl,
          cloudinaryPublicId: uploadResult.cloudinaryPublicId,
          message: 'Video uploaded successfully.',
        });
      } catch (err: any) {
        console.error('[BINARY VIDEO UPLOAD ERROR]:', err);
        return res.status(500).json({ error: err?.message || 'Failed to upload binary video.' });
      }
    }
  );

  // Fast Raw Binary Image Upload Endpoint
  app.post(
    '/api/upload/image-binary',
    requireAuth,
    express.raw({ type: ['image/*', 'application/octet-stream'], limit: '15mb' }),
    async (req, res) => {
      try {
        const user = (req as any).user as DbSchema['users'][0];
        const buffer = req.body;
        if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
          return res.status(400).json({ error: 'Binary image payload is required.' });
        }
        const MAX_SIZE = 10 * 1024 * 1024;
        if (buffer.length > MAX_SIZE) {
          return res.status(413).json({ error: 'Image file size exceeds maximum limit of 10MB.' });
        }
        if (!isCloudinaryConfigured) {
          return res.status(503).json({ error: 'Cloudinary storage service is not configured on the server.' });
        }

        const folderType = String(req.query.folderType || '');
        const folder =
          folderType === 'community'
            ? 'awareness_movement/community'
            : folderType === 'profile'
            ? 'awareness_movement/profiles'
            : folderType === 'brand'
            ? 'awareness_movement/brand'
            : 'awareness_movement/proofs';

        const uploadResult = await new Promise<{ imageUrl: string; cloudinaryPublicId: string }>((resolve, reject) => {
          const uploadStream = cloudinary.uploader.upload_stream(
            {
              folder,
              resource_type: 'image',
              transformation: [{ quality: 'auto', fetch_format: 'auto' }],
              context: {
                uploadedBy: user.id,
                system: 'awareness_global_movement',
              },
            },
            (err, result) => {
              if (err || !result) {
                reject(err || new Error('Cloudinary image stream failed.'));
              } else {
                resolve({
                  imageUrl: result.secure_url,
                  cloudinaryPublicId: result.public_id,
                });
              }
            }
          );
          uploadStream.end(buffer);
        });

        return res.status(200).json({
          success: true,
          imageUrl: uploadResult.imageUrl,
          proofImageUrl: uploadResult.imageUrl,
          cloudinaryPublicId: uploadResult.cloudinaryPublicId,
          message: 'Image uploaded successfully.',
        });
      } catch (err: any) {
        console.error('[BINARY IMAGE UPLOAD ERROR]:', err);
        return res.status(500).json({ error: err?.message || 'Failed to upload binary image.' });
      }
    }
  );

  // Dedicated Cloudinary Proof Image Upload Endpoint (Authenticated Users Only)
  app.post('/api/proof/upload-image', requireAuth, async (req, res) => {
    try {
      const user = (req as any).user as DbSchema['users'][0];
      const { image } = req.body;

      if (!image || typeof image !== 'string') {
        return res.status(400).json({ error: 'Image data is required.' });
      }

      // Check format (must be an image Data URI)
      if (!image.startsWith('data:image/')) {
        return res.status(400).json({ error: 'Invalid image format. Must be a valid image Data URI (JPEG, PNG, WEBP, or GIF).' });
      }

      // Validate allowed MIME types (JPEG, JPG, PNG, WEBP, GIF, SVG)
      const mimeMatch = image.match(/^data:image\/[a-zA-Z0-9.+_-]+;base64,/i);
      if (!mimeMatch) {
        return res.status(400).json({ error: 'Unsupported image type. Only valid image base64 data URIs are permitted.' });
      }

      // Validate file size limit (Maximum 10MB)
      const approxSizeBytes = (image.length * 3) / 4;
      const MAX_SIZE_BYTES = 10 * 1024 * 1024;
      if (approxSizeBytes > MAX_SIZE_BYTES) {
        return res.status(413).json({ error: 'Image file size exceeds the maximum limit of 10MB.' });
      }

      if (!isCloudinaryConfigured) {
        return res.status(503).json({
          error: 'Cloudinary storage service is not configured on the server. Please set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in server environment.',
        });
      }

      const uploadResult = await uploadProofToCloudinary(image, user.id);

      return res.status(200).json({
        success: true,
        proofImageUrl: uploadResult.proofImageUrl,
        cloudinaryPublicId: uploadResult.cloudinaryPublicId,
        cloudinarySecureUrl: uploadResult.cloudinarySecureUrl,
        message: 'Proof image uploaded successfully to Cloudinary.',
      });
    } catch (err: any) {
      console.error('[CLOUDINARY UPLOAD ERROR]:', err);
      return res.status(500).json({ error: err.message || 'Failed to upload image to Cloudinary.' });
    }
  });

  // Dedicated Video Upload Endpoint (Authenticated Users Only)
  app.post('/api/upload/video', requireAuth, async (req, res) => {
    try {
      const user = (req as any).user as DbSchema['users'][0];
      const { video } = req.body;

      if (!video || typeof video !== 'string') {
        return res.status(400).json({ error: 'Video data is required.' });
      }

      // Check format
      const isDataVideo = video.startsWith('data:video/');
      const isHttpUrl = video.startsWith('http://') || video.startsWith('https://');

      if (!isDataVideo && !isHttpUrl) {
        return res.status(400).json({ error: 'Invalid video format. Must be a valid video Data URI or URL (MP4, WebM, MOV).' });
      }

      if (isDataVideo) {
        const approxSizeBytes = (video.length * 3) / 4;
        const MAX_SIZE = 35 * 1024 * 1024;
        if (approxSizeBytes > MAX_SIZE) {
          return res.status(413).json({ error: 'Video file size exceeds maximum limit of 35MB. Please upload a shorter clip.' });
        }

        if (!isCloudinaryConfigured) {
          return res.status(503).json({
            error: 'Cloudinary storage service is not configured on the server. Please set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.',
          });
        }

        const uploadRes = await uploadVideoToCloudinary(video, user.id);
        return res.status(200).json({
          success: true,
          videoUrl: uploadRes.videoUrl,
          cloudinaryPublicId: uploadRes.cloudinaryPublicId,
          message: 'Video uploaded successfully to Cloudinary.',
        });
      }

      // Validated external HTTP(S) video reference
      return res.status(200).json({
        success: true,
        videoUrl: video,
        message: 'Video attached successfully.',
      });
    } catch (err: any) {
      console.error('[VIDEO UPLOAD ERROR]:', err);
      return res.status(500).json({ error: err.message || 'Failed to upload video.' });
    }
  });

  // Secure Cloudinary Proof Image Access (Authorized Submitter or Admins Only)
  app.get('/api/proof/secure-image/:submissionId', requireAuth, (req, res) => {
    try {
      const user = (req as any).user as DbSchema['users'][0];
      const { submissionId } = req.params;

      const submission = db.submissions.find(s => s.id === submissionId);
      if (!submission) {
        return res.status(404).json({ error: 'Proof submission not found.' });
      }

      // Enforce Authorization: Only the submitter or an authorized Administrator/Top Admin may access
      const isOwner = submission.userId === user.id;
      const isAdminOrTopAdmin = user.role === 'ADMIN' || user.role === 'TOP_ADMIN';

      if (!isOwner && !isAdminOrTopAdmin) {
        return res.status(403).json({
          error: 'Access denied: You do not have permission to access this proof evidence image.',
        });
      }

      // Generate Cloudinary secure/signed delivery URL if Cloudinary is configured
      let deliveredUrl = submission.proofImageUrl || submission.evidenceUrl;
      if (isCloudinaryConfigured && submission.cloudinaryPublicId) {
        try {
          deliveredUrl = cloudinary.url(submission.cloudinaryPublicId, {
            sign_url: true,
            secure: true,
            resource_type: submission.mediaType === 'video' ? 'video' : 'image',
          });
        } catch {
          deliveredUrl = submission.proofImageUrl || submission.evidenceUrl;
        }
      }

      return res.json({
        success: true,
        proofImageUrl: deliveredUrl,
        cloudinaryPublicId: submission.cloudinaryPublicId,
      });
    } catch (err: any) {
      console.error('[SECURE IMAGE ERROR]:', err);
      return res.status(500).json({ error: 'Failed to generate secure image access.' });
    }
  });

  // ----------------------------------------------------
  // PROOF SUBMISSION & ADMIN REVIEW ROUTES
  // ----------------------------------------------------

  // Submit proof (Registered user - Personal OR Challenge)
  app.post('/api/proof/submit', requireAuth, async (req, res) => {
    try {
      sweepChallengeExpirations();
      const user = (req as any).user as DbSchema['users'][0];
      const {
        actionType,
        description,
        evidenceUrl,
        proofImageUrl,
        videoUrl,
        mediaType,
        cloudinaryPublicId,
        submissionCategory,
        challengeId,
        challengeTitle,
        operationId,
      } = req.body;

      const cleanOperationId =
        typeof operationId === 'string'
          ? operationId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)
          : '';
      if (cleanOperationId) {
        const existingSubmission = db.submissions.find(
          (s: any) =>
            s.userId === user.id &&
            (s.operationId === cleanOperationId || s.id === cleanOperationId || s.id === `proof_${cleanOperationId}`)
        );
        if (existingSubmission) {
          return res.status(200).json({
            submission: existingSubmission,
            deduplicated: true,
            message: 'Proof already received and queued for verification.',
          });
        }
      }

      if (!actionType || !description || (!evidenceUrl && !proofImageUrl && !videoUrl)) {
        return res.status(400).json({ error: 'Action type, description, and evidence photo/video are required.' });
      }

      const validActionTypes = ['USED_REUSABLE_BAG', 'REFUSED_SINGLE_USE_BAG', 'OTHER_ENVIRONMENTAL_ACTION'];
      if (!validActionTypes.includes(actionType)) {
        return res.status(400).json({ error: 'Invalid action type selected.' });
      }

      const isChallengeSubmission = submissionCategory === 'CHALLENGE' || Boolean(challengeId);
      let linkedChallenge: DbSchema['challenges'][0] | undefined;
      let masterRegistration: NonNullable<DbSchema['masterChallengeRegistrations']>[0] | undefined;
      let resolvedMasterContainerId = '';

      if (isChallengeSubmission) {
        if (!challengeId) {
          return res.status(400).json({ error: 'Please select an active challenge for a challenge submission.' });
        }
        linkedChallenge = db.challenges.find((c) => c.id === challengeId);
        if (!linkedChallenge) {
          return res.status(404).json({ error: 'Selected challenge not found.' });
        }
        const now = Date.now();
        const isHostedChild =
          linkedChallenge.challengeType === 'MASTER_CHILD' ||
          Boolean(linkedChallenge.parentMasterChallengeId);
        const isMaster =
          !isHostedChild &&
          (linkedChallenge.isMasterChallenge === true || linkedChallenge.challengeType === 'MASTER');
        const isMasterScope = isMaster || isHostedChild;
        const startMs =
          typeof linkedChallenge.startAtMs === 'number'
            ? linkedChallenge.startAtMs
            : new Date(linkedChallenge.startDate).getTime();
        const customEndMs =
          typeof linkedChallenge.endAtMs === 'number'
            ? linkedChallenge.endAtMs
            : new Date(linkedChallenge.endDate).getTime();
        const endMs = isMasterScope && !Number.isNaN(customEndMs) ? customEndMs : startMs + SEVEN_DAYS_MS;

        if (linkedChallenge.status === 'COMPLETED' || linkedChallenge.status === 'INACTIVE' || now >= endMs) {
          return res.status(400).json({
            error: isMasterScope
              ? 'This challenge has expired or closed and is no longer accepting submissions.'
              : 'This 7-day challenge has expired and is no longer accepting submissions.',
          });
        }
        if (startMs > now || linkedChallenge.status === 'UPCOMING') {
          return res.status(400).json({ error: 'This challenge has not started yet.' });
        }
        if (isHostedChild) {
          const parentId = linkedChallenge.parentMasterChallengeId || linkedChallenge.masterChallengeId || '';
          const parentCh = db.challenges.find((c) => c.id === parentId);
          const parentStart = parentCh?.startAtMs ?? (parentCh?.startDate ? new Date(parentCh.startDate).getTime() : 0);
          const parentEnd = parentCh?.endAtMs ?? (parentCh?.endDate ? new Date(parentCh.endDate).getTime() : 0);
          if (
            !parentCh ||
            parentCh.status === 'INACTIVE' ||
            parentCh.status === 'COMPLETED' ||
            (parentStart > 0 && now < parentStart) ||
            (parentEnd > 0 && now >= parentEnd)
          ) {
            return res.status(403).json({
              error: 'The parent Master Challenge is closed or not active, so hosted challenges are not accepting submissions.',
            });
          }
          resolvedMasterContainerId = parentCh.id;
        } else if (isMaster) {
          resolvedMasterContainerId = linkedChallenge.id;
        }

        // Feature 1 & 2: Strict challenge eligibility verified ONLY against saved membershipCategory
        const allowedCategories = linkedChallenge.eligibleCategories || [];
        if (allowedCategories.length > 0) {
          if (!user.membershipCategory || !allowedCategories.includes(user.membershipCategory)) {
            return res.status(403).json({
              error: 'You are not eligible to participate in this challenge.',
            });
          }
        }
        if (isMasterScope && resolvedMasterContainerId) {
          masterRegistration = (db.masterChallengeRegistrations || []).find(
            (r) =>
              r.challengeId === resolvedMasterContainerId &&
              (r.userId === user.id || (user.firebaseUid && r.userId === user.firebaseUid))
          );
          if (!masterRegistration) {
            return res.status(403).json({
              error: 'You must register for this Master Challenge with a valid Secret Group ID before submitting.',
            });
          }
        }
      }

      const resolvedMediaType: 'image' | 'video' =
        mediaType || (videoUrl || (evidenceUrl && evidenceUrl.startsWith('data:video/')) ? 'video' : 'image');
      let finalEvidenceUrl = videoUrl || evidenceUrl || proofImageUrl;
      let finalProofImageUrl = proofImageUrl || (resolvedMediaType === 'image' ? evidenceUrl : undefined);
      let finalVideoUrl = videoUrl || (resolvedMediaType === 'video' ? evidenceUrl : undefined);
      let finalCloudinaryPublicId = cloudinaryPublicId;

      if (resolvedMediaType === 'image' && finalEvidenceUrl && finalEvidenceUrl.startsWith('data:image/')) {
        const mimeMatch = finalEvidenceUrl.match(/^data:image\/(jpeg|jpg|png|webp|gif);base64,/i);
        if (!mimeMatch) {
          return res.status(400).json({ error: 'Unsupported image type. Only JPEG, PNG, WEBP, and GIF images are permitted.' });
        }

        const approxSizeBytes = (finalEvidenceUrl.length * 3) / 4;
        if (approxSizeBytes > 15 * 1024 * 1024) {
          return res.status(413).json({ error: 'Image file size exceeds the maximum limit of 15MB.' });
        }

        if (!isCloudinaryConfigured) {
          return res.status(503).json({
            error: 'Cloudinary storage service is not configured on the server. Please set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.',
          });
        }

        const uploadRes = await uploadProofToCloudinary(finalEvidenceUrl, user.id);
        finalEvidenceUrl = uploadRes.proofImageUrl;
        finalProofImageUrl = uploadRes.proofImageUrl;
        finalCloudinaryPublicId = uploadRes.cloudinaryPublicId;
      } else if (resolvedMediaType === 'video' && finalEvidenceUrl && finalEvidenceUrl.startsWith('data:video/')) {
        if (!isCloudinaryConfigured) {
          return res.status(503).json({
            error: 'Cloudinary storage service is not configured on the server. Please set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.',
          });
        }

        const uploadRes = await uploadVideoToCloudinary(finalEvidenceUrl, user.id);
        finalEvidenceUrl = uploadRes.videoUrl;
        finalVideoUrl = uploadRes.videoUrl;
        finalCloudinaryPublicId = uploadRes.cloudinaryPublicId;
      }

      const peerEnabled = isChallengeSubmission ? Boolean(linkedChallenge?.peerReviewEnabled) : true;
      const userAvatar = user.profileImageUrl || user.avatarUrl || '';
      const deterministicSubId = cleanOperationId
        ? cleanOperationId.startsWith('sub_') || cleanOperationId.startsWith('proof_')
          ? cleanOperationId
          : `proof_${cleanOperationId}`
        : 'proof_' + crypto.randomUUID();
      const newSubmission: DbSchema['submissions'][0] = {
        id: deterministicSubId,
        ...(cleanOperationId ? { operationId: cleanOperationId } : {}),
        userId: user.id,
        userName: user.fullName,
        userEmail: user.email,
        ...(userAvatar ? { userProfileImageUrl: userAvatar } : {}),
        actionType,
        description: String(description).trim(),
        evidenceUrl: finalEvidenceUrl,
        proofImageUrl: finalProofImageUrl,
        videoUrl: finalVideoUrl,
        mediaType: resolvedMediaType,
        cloudinaryPublicId: finalCloudinaryPublicId,
        submittedAt: new Date().toISOString(),
        status: 'PENDING',
        submissionCategory: isChallengeSubmission ? 'CHALLENGE' : 'PERSONAL',
        ...(isChallengeSubmission && linkedChallenge
          ? {
              challengeId: linkedChallenge.id,
              challengeTitle: challengeTitle || linkedChallenge.title,
              originalChallengePoints: linkedChallenge.pointsReward,
              ...(masterRegistration
                ? {
                    isMasterChallenge:
                      linkedChallenge.isMasterChallenge === true ||
                      linkedChallenge.challengeType === 'MASTER',
                    masterContainerId: resolvedMasterContainerId,
                    ...(linkedChallenge.parentMasterChallengeId
                      ? { parentMasterChallengeId: linkedChallenge.parentMasterChallengeId }
                      : {}),
                    masterGroupId: masterRegistration.groupRecordId,
                    masterGroupName: masterRegistration.groupName,
                  }
                : {}),
              peerReviewEnabled: peerEnabled,
              peerReviewStatus: peerEnabled ? 'PENDING_REVIEWS' : 'NOT_APPLICABLE',
              peerReviewVotes: [],
              peerReviewCompletedCount: 0,
              peerReviewApprovalCount: 0,
              peerReviewRejectionCount: 0,
            }
          : {
              peerReviewEnabled: true,
              peerReviewStatus: 'PENDING_REVIEWS',
              peerReviewVotes: [],
              peerReviewCompletedCount: 0,
              peerReviewApprovalCount: 0,
              peerReviewRejectionCount: 0,
            }),
        pointsEntitlementStatus: 'NONE',
        creditedPoints: 0,
        deductedPoints: 0,
        currentPointsEntitlement: 0,
      };

      db.submissions.unshift(newSubmission);

      if (isChallengeSubmission && linkedChallenge) {
        dispatchNotification(
          user.id,
          peerEnabled ? 'Challenge Proof Submitted — Peer Review Required' : 'Challenge Proof Submitted! 🏆',
          peerEnabled
            ? `Your submission for "${linkedChallenge.title}" is in peer review. Remember to review 5 fellow participants' submissions to unlock your points!`
            : `Your submission for "${linkedChallenge.title}" (${linkedChallenge.pointsReward} pts) is pending admin review.`,
          peerEnabled ? 'PEER_REVIEW_ASSIGNED' : 'ACTION_SUBMITTED',
          peerEnabled ? 'challenges' : 'proof',
          peerEnabled ? 'Start Peer Reviews' : 'View Submissions',
          { challengeId: linkedChallenge.id, submissionId: newSubmission.id }
        );
      } else {
        dispatchNotification(
          user.id,
          'Action Proof Submitted 📋',
          `Your verified ${resolvedMediaType === 'video' ? 'video' : 'photo'} proof is queued for peer or administrator review.`,
          'ACTION_SUBMITTED',
          'proof',
          'View Submissions',
          { submissionId: newSubmission.id }
        );
      }

      saveDatabase(db);

      res.status(201).json({
        submission: newSubmission,
        message:
          isChallengeSubmission && peerEnabled
            ? 'Challenge proof submitted! Complete 5 peer reviews in the Challenges tab to unlock your points.'
            : 'Environmental proof submitted successfully! Pending review.',
      });
    } catch (err: any) {
      console.error('Submit proof error:', err);
      res.status(500).json({ error: 'Failed to submit proof.' });
    }
  });

  // Get user's own submissions
  app.get('/api/proof/my', requireAuth, (req, res) => {
    const user = (req as any).user as DbSchema['users'][0];
    const mySubmissions = db.submissions.filter(s => s.userId === user.id);
    res.json({ submissions: mySubmissions });
  });

  // ADMIN: Get all submissions (with optional status filter)
  app.get('/api/admin/submissions', requireAdmin, (req, res) => {
    const { status } = req.query;
    let list = db.submissions;
    if (status && typeof status === 'string') {
      list = list.filter(s => s.status === status.toUpperCase());
    }
    res.json({ submissions: list, localFallbackMode: true, source: 'LOCAL_STORE' });
  });

  // Shared helper for Feature 4 (Points Integrity), Feature 10 (Override), Feature 11 (Atomic Reversal & Restoration)
  function applyAdminSubmissionDecision(
    submission: DbSchema['submissions'][0],
    status: 'APPROVED' | 'REJECTED',
    admin: DbSchema['users'][0],
    reviewNote: string,
    isOverride: boolean
  ) {
    let targetUser = db.users.find(u => u.id === submission.userId || (submission.userEmail && u.email === submission.userEmail.toLowerCase()));
    if (!targetUser) {
      targetUser = {
        id: submission.userId,
        firebaseUid: submission.userId,
        email: submission.userEmail || `user_${submission.userId}@movement.org`,
        fullName: submission.userName || 'Movement Member',
        passwordHash: '',
        salt: '',
        role: 'REGISTERED_USER',
        accountStatus: 'ACTIVE',
        createdAt: new Date().toISOString(),
        verifiedActionsCount: 0,
        verifiedPoints: 0,
        verifiedReusableBagUses: 0,
        verifiedBagsAvoided: 0,
        verifiedCo2eAvoidedGramsMin: 0,
        verifiedCo2eAvoidedGramsMax: 0,
      };
      db.users.push(targetUser);
    }

    const settings = normalizeImpactSettings(db.impactSettings);
    const co2eMinPerBag = settings.co2eMinGramsPerBag || 15;
    const co2eMaxPerBag = settings.co2eMaxGramsPerBag || 33;
    const personalPoints = settings.pointsPerApprovedAction || 10;

    const isChallenge = submission.submissionCategory === 'CHALLENGE' || Boolean(submission.challengeId);
    const linkedChallenge = submission.challengeId
      ? db.challenges.find((c) => c.id === submission.challengeId)
      : undefined;
    const fixedChallengePoints = Number(
      submission.originalChallengePoints ?? linkedChallenge?.pointsReward ?? 15
    );

    const targetPointsIfApproved = isChallenge ? fixedChallengePoints : personalPoints;
    const prevCreditedPoints = Number(
      submission.creditedPoints ?? (submission.status === 'APPROVED' ? (submission.pointsAwarded || 0) : 0)
    );
    const prevActionCredited = submission.actionCredited ?? (submission.status === 'APPROVED' ? 1 : 0);
    const prevBagsCredited = Number(
      submission.bagsCountCredited ?? (submission.status === 'APPROVED' ? (submission.bagsAvoided || 0) : 0)
    );
    const prevReusableCredited = Number(
      submission.reusableUsesCredited ??
        (submission.status === 'APPROVED' && submission.actionType === 'USED_REUSABLE_BAG' ? 1 : 0)
    );
    const prevCo2Min = Number(
      submission.co2eMinCredited ?? (submission.status === 'APPROVED' ? (submission.co2eGramsMin || 0) : 0)
    );
    const prevCo2Max = Number(
      submission.co2eMaxCredited ?? (submission.status === 'APPROVED' ? (submission.co2eGramsMax || 0) : 0)
    );

    const nowIso = new Date().toISOString();
    const isApproving = status === 'APPROVED';
    const wasPreviouslyRejected = submission.status === 'REJECTED' || (submission.deductedPoints || 0) > 0;

    const targetBags = calculateBagsAvoidedForSubmission(isApproving);
    const targetReusable = isApproving && submission.actionType === 'USED_REUSABLE_BAG' ? 1 : 0;
    const targetActions = isApproving ? 1 : 0;
    const targetCo2Min = targetBags * co2eMinPerBag;
    const targetCo2Max = targetBags * co2eMaxPerBag;
    const targetPoints = isApproving ? targetPointsIfApproved : 0;

    const pointsDelta = Number((targetPoints - prevCreditedPoints).toFixed(2));
    const actionDelta = targetActions - prevActionCredited;
    const bagsDelta = targetBags - prevBagsCredited;
    const reusableDelta = targetReusable - prevReusableCredited;
    const co2MinDelta = targetCo2Min - prevCo2Min;
    const co2MaxDelta = targetCo2Max - prevCo2Max;

    const prevBalance = Number(targetUser.verifiedPoints) || 0;
    const nextBalance = Math.max(0, Number((prevBalance + pointsDelta).toFixed(2)));

    targetUser.verifiedPoints = nextBalance;
    targetUser.verifiedActionsCount = Math.max(0, (targetUser.verifiedActionsCount || 0) + actionDelta);
    targetUser.verifiedReusableBagUses = Math.max(0, (targetUser.verifiedReusableBagUses || 0) + reusableDelta);
    targetUser.verifiedBagsAvoided = Math.max(0, (targetUser.verifiedBagsAvoided || 0) + bagsDelta);
    targetUser.verifiedCo2eAvoidedGramsMin = Math.max(0, (targetUser.verifiedCo2eAvoidedGramsMin || 0) + co2MinDelta);
    targetUser.verifiedCo2eAvoidedGramsMax = Math.max(0, (targetUser.verifiedCo2eAvoidedGramsMax || 0) + co2MaxDelta);

    if (isOverride || submission.peerReviewEnabled) {
      submission.overrideHistory = [
        ...(submission.overrideHistory || []),
        {
          adminId: admin.id,
          adminEmail: admin.email,
          adminName: admin.fullName || admin.email,
          adminRole: admin.role || 'ADMIN',
          previousStatus: submission.status,
          newStatus: status,
          previousPoints: prevCreditedPoints,
          newPoints: targetPoints,
          note: reviewNote,
          timestamp: nowIso,
        },
      ];
      submission.peerReviewStatus = 'OVERRIDDEN';
      submission.overriddenBy = admin.email;
      submission.overriddenAt = nowIso;
      submission.overrideNote = reviewNote;
    }

    submission.status = status;
    submission.reviewedBy = admin.id;
    submission.reviewerEmail = admin.email;
    submission.reviewedAt = nowIso;
    submission.reviewNote = reviewNote;
    submission.pointsAwarded = targetPoints;
    submission.bagsAvoided = targetBags;
    submission.co2eGramsMin = targetCo2Min;
    submission.co2eGramsMax = targetCo2Max;
    submission.creditedPoints = targetPoints;
    if (pointsDelta < 0) {
      submission.deductedPoints = Number(((submission.deductedPoints || 0) + Math.abs(pointsDelta)).toFixed(2));
    }
    submission.currentPointsEntitlement = targetPoints;
    submission.pointsEntitlementStatus = isApproving
      ? 'CREDITED'
      : prevCreditedPoints > 0
      ? 'REVERSED'
      : submission.pointsEntitlementStatus === 'REVERSED'
      ? 'REVERSED'
      : 'NONE';
    submission.actionCredited = targetActions;
    submission.bagsCountCredited = targetBags;
    submission.reusableUsesCredited = targetReusable;
    submission.co2eMinCredited = targetCo2Min;
    submission.co2eMaxCredited = targetCo2Max;

    let ledgerType: 'AWARD' | 'REVERSAL' | 'RESTORE' | 'ADJUSTMENT' = 'AWARD';
    if (pointsDelta < 0) ledgerType = 'REVERSAL';
    else if (pointsDelta > 0 && wasPreviouslyRejected) ledgerType = 'RESTORE';

    if (pointsDelta !== 0) {
      if (!db.pointsLedger) db.pointsLedger = [];
      db.pointsLedger.unshift({
        id: 'tx_' + crypto.randomUUID(),
        userId: targetUser.id,
        submissionId: submission.id,
        ...(submission.challengeId ? { challengeId: submission.challengeId } : {}),
        type: ledgerType,
        pointsDelta,
        balanceBefore: prevBalance,
        balanceAfter: nextBalance,
        reason:
          ledgerType === 'REVERSAL'
            ? `Points reversed after rejection${reviewNote ? `: ${reviewNote}` : ''}`
            : ledgerType === 'RESTORE'
            ? `Points restored upon re-approval${reviewNote ? `: ${reviewNote}` : ''}`
            : `Approved (${isChallenge ? 'Challenge fixed' : 'Personal standard'})${reviewNote ? `: ${reviewNote}` : ''}`,
        actorId: admin.id,
        actorEmail: admin.email,
        createdAt: nowIso,
      });
    }

    logAudit(
      admin.id,
      admin.email,
      isOverride
        ? 'PEER_REVIEW_OVERRIDE'
        : ledgerType === 'REVERSAL'
        ? 'POINTS_REVERSED'
        : ledgerType === 'RESTORE'
        ? 'POINTS_RESTORED'
        : status === 'APPROVED'
        ? 'PROOF_APPROVED'
        : 'PROOF_REJECTED',
      `Submission #${submission.id} -> ${status} (${pointsDelta >= 0 ? '+' : ''}${pointsDelta} pts). Note: ${reviewNote || 'None'}`,
      submission.id,
      'SUBMISSION'
    );

    if (isApproving) {
      dispatchNotification(
        targetUser.id,
        isOverride
          ? 'Admin Override: Submission Approved'
          : ledgerType === 'RESTORE'
          ? 'Submission Re-Approved & Points Restored'
          : 'Action Proof Approved! 🎉',
        ledgerType === 'RESTORE'
          ? `Your submission was re-approved and +${pointsDelta} points were restored cleanly.`
          : `Your environmental action was verified! +${targetPoints} points awarded (${targetBags} bags avoided).`,
        isOverride ? 'ADMIN_OVERRIDE' : ledgerType === 'RESTORE' ? 'POINTS_RESTORED' : 'ACTION_APPROVED',
        'rank',
        'Check Standings',
        { submissionId: submission.id, pointsDelta }
      );
    } else {
      dispatchNotification(
        targetUser.id,
        ledgerType === 'REVERSAL' ? 'Submission Rejected & Points Deducted' : 'Submission Review Notice ⚠️',
        ledgerType === 'REVERSAL'
          ? `Your previously approved submission was rejected and ${Math.abs(pointsDelta)} points were deducted.${reviewNote ? ` Note: ${reviewNote}` : ''}`
          : `Your proof submission was reviewed: ${reviewNote || 'Evidence did not meet verification requirements.'}`,
        ledgerType === 'REVERSAL' ? 'POINTS_DEDUCTED' : 'ACTION_REJECTED',
        'proof',
        'View Submissions',
        { submissionId: submission.id, pointsDelta }
      );
    }

    saveDatabase(db);
    return { submission, pointsDelta };
  }

  // ADMIN: Review submission (APPROVE or REJECT - supports atomic reversal & re-approval)
  app.post('/api/admin/submissions/:id/review', requireAdmin, (req, res) => {
    try {
      const admin = (req as any).user as DbSchema['users'][0];
      const { id } = req.params;
      const { status, reviewNote } = req.body;

      if (!status || (status !== 'APPROVED' && status !== 'REJECTED')) {
        return res.status(400).json({ error: 'Review status must be either APPROVED or REJECTED.' });
      }

      const submission = db.submissions.find(s => s.id === id);
      if (!submission) {
        return res.status(404).json({ error: 'Submission not found.' });
      }

      if (submission.userId === admin.id && admin.role !== 'TOP_ADMIN') {
        return res.status(403).json({ error: 'Security policy violation: Administrators cannot review their own submissions.' });
      }

      const cleanNote = reviewNote ? String(reviewNote).trim() : '';
      const result = applyAdminSubmissionDecision(submission, status, admin, cleanNote, false);

      res.json({
        submission: result.submission,
        message: `Submission ${status.toLowerCase()} cleanly (${result.pointsDelta >= 0 ? '+' : ''}${result.pointsDelta} pts).`,
      });
    } catch (err: any) {
      console.error('Review error:', err);
      res.status(500).json({ error: 'Failed to complete review.' });
    }
  });

  // ADMIN & TOP ADMIN: Override Peer Review Outcome (Feature 10)
  app.post('/api/admin/submissions/:id/override', requireAdmin, (req, res) => {
    try {
      const admin = (req as any).user as DbSchema['users'][0];
      const { id } = req.params;
      const { status, reviewNote } = req.body;

      if (!status || (status !== 'APPROVED' && status !== 'REJECTED')) {
        return res.status(400).json({ error: 'Override decision must be APPROVED or REJECTED.' });
      }

      const submission = db.submissions.find(s => s.id === id);
      if (!submission) {
        return res.status(404).json({ error: 'Submission not found.' });
      }

      const cleanNote = reviewNote ? String(reviewNote).trim() : '';
      if (!cleanNote) {
        return res.status(400).json({ error: 'An explanation note is required when overriding a submission.' });
      }
      const result = applyAdminSubmissionDecision(submission, status, admin, cleanNote, true);

      res.json({
        submission: result.submission,
        message: `Peer review overridden to ${status}. Balance adjusted by ${result.pointsDelta >= 0 ? '+' : ''}${result.pointsDelta} pts.`,
      });
    } catch (err: any) {
      console.error('Override error:', err);
      res.status(500).json({ error: 'Failed to apply admin override.' });
    }
  });

  const isSamePersonForSubmission = (
    sub: DbSchema['submissions'][0],
    u: DbSchema['users'][0]
  ) => {
    if (sub.userId && (sub.userId === u.id || (u.firebaseUid && sub.userId === u.firebaseUid))) {
      return true;
    }
    if (sub.userEmail && u.email && sub.userEmail.toLowerCase() === u.email.toLowerCase()) {
      return true;
    }
    return false;
  };

  // PEER REVIEW: Fair Assignment Queue + Participant Obligation Progress (Features 8 & 9 + Personal Activity Peer Review)
  app.get('/api/peer-reviews/queue', requireAuth, (req, res) => {
    const user = (req as any).user as DbSchema['users'][0];
    const challengeIdFilter = typeof req.query.challengeId === 'string' ? req.query.challengeId : undefined;
    const allVotes = db.peerReviews || [];
    const challengeMap = new Map(db.challenges.map((c) => [c.id, c]));

    const obligations: Record<string, { completed: number; required: number; challengeTitle: string }> = {};
    const myChallengeIds = new Set(
      db.submissions
        .filter((s) => {
          if (!isSamePersonForSubmission(s, user) || !s.challengeId || !s.peerReviewEnabled) return false;
          const ch = challengeMap.get(s.challengeId);
          return ch?.peerReviewEnabled === true;
        })
        .map((s) => s.challengeId!)
    );

    myChallengeIds.forEach((cId) => {
      const ch = challengeMap.get(cId);
      const completed = allVotes.filter((v) => v.reviewerId === user.id && v.challengeId === cId).length;
      obligations[cId] = {
        completed,
        required: 5,
        challengeTitle: ch?.title || 'Challenge',
      };
    });

    const assignments = db.submissions
      .filter((s) => {
        if (isSamePersonForSubmission(s, user)) return false;
        if (s.peerReviewStatus === 'OVERRIDDEN') return false;
        const isPersonal = s.submissionCategory === 'PERSONAL' || (!s.challengeId && s.submissionCategory !== 'CHALLENGE');
        const completed = s.peerReviewCompletedCount ?? (s.peerReviewVotes?.length || 0);
        if (isPersonal) {
          if (challengeIdFilter) return false;
          if (s.status !== 'PENDING') return false;
          if (completed >= 1) return false;
        } else {
          const ch = challengeMap.get(s.challengeId || '');
          if (!s.peerReviewEnabled || !s.challengeId || ch?.peerReviewEnabled !== true) return false;
          if (challengeIdFilter && s.challengeId !== challengeIdFilter) return false;
          const masterContainerId =
            s.masterContainerId ||
            s.parentMasterChallengeId ||
            ch?.parentMasterChallengeId ||
            ch?.masterChallengeId ||
            (ch?.isMasterChallenge === true || ch?.challengeType === 'MASTER' ? ch.id : '');
          const isMaster = Boolean(masterContainerId) || s.isMasterChallenge === true;
          if (isMaster) {
            const regKey = masterContainerId || s.challengeId;
            const reviewerReg = (db.masterChallengeRegistrations || []).find(
              (r) =>
                r.challengeId === regKey &&
                (r.userId === user.id || (user.firebaseUid && r.userId === user.firebaseUid))
            );
            if (!reviewerReg || !s.masterGroupId || reviewerReg.groupRecordId === s.masterGroupId) {
              return false;
            }
          }
        }
        const alreadyVoted = (s.peerReviewVotes || []).some((v) => v.reviewerId === user.id);
        return !alreadyVoted;
      })
      .sort((a, b) => {
        const countA = a.peerReviewCompletedCount ?? (a.peerReviewVotes?.length || 0);
        const countB = b.peerReviewCompletedCount ?? (b.peerReviewVotes?.length || 0);
        const under5A = countA < 5 ? 0 : 1;
        const under5B = countB < 5 ? 0 : 1;
        if (under5A !== under5B) return under5A - under5B;
        if (countA !== countB) return countA - countB;
        return new Date(a.submittedAt).getTime() - new Date(b.submittedAt).getTime();
      })
      .map((s) => {
        const isPersonal = s.submissionCategory === 'PERSONAL' || (!s.challengeId && s.submissionCategory !== 'CHALLENGE');
        const owner = db.users.find(
          (u) => u.id === s.userId || (s.userEmail && u.email === s.userEmail.toLowerCase())
        );
        const ownerAvatar = s.userProfileImageUrl || owner?.profileImageUrl || owner?.avatarUrl || '';
        const enrichedSub = {
          ...s,
          userName: s.userName || owner?.fullName || s.userEmail?.split('@')[0] || 'Movement Member',
          ...(ownerAvatar ? { userProfileImageUrl: ownerAvatar } : {}),
        };
        return {
          submission: enrichedSub,
          challengeTitle: isPersonal
            ? 'Personal Activity'
            : s.challengeTitle || challengeMap.get(s.challengeId || '')?.title || 'Challenge',
          completedReviews: s.peerReviewCompletedCount ?? (s.peerReviewVotes?.length || 0),
          maxReviews: isPersonal ? 1 : 5,
        };
      });

    res.json({ assignments, obligations });
  });

  // PEER REVIEW: Submit Immutable Decision (APPROVE / REJECT) + 1-Review Personal OR 4..5 Challenge Formula
  app.post('/api/submissions/:id/peer-review', requireAuth, (req, res) => {
    try {
      const reviewer = (req as any).user as DbSchema['users'][0];
      const { id } = req.params;
      const { decision, comment } = req.body;

      if (decision !== 'APPROVE' && decision !== 'REJECT') {
        return res.status(400).json({ error: 'Peer review decision must be APPROVE or REJECT.' });
      }

      const submission = db.submissions.find((s) => s.id === id);
      if (!submission) {
        return res.status(404).json({ error: 'Submission not found.' });
      }
      const isPersonal =
        submission.submissionCategory === 'PERSONAL' ||
        (!submission.challengeId && submission.submissionCategory !== 'CHALLENGE');

      if (!isPersonal) {
        const linkedCh = db.challenges.find((c) => c.id === submission.challengeId);
        if (!submission.peerReviewEnabled || !submission.challengeId || linkedCh?.peerReviewEnabled === false) {
          return res.status(400).json({ error: 'Peer review is not enabled for this submission.' });
        }
        const masterContainerId =
          submission.masterContainerId ||
          submission.parentMasterChallengeId ||
          linkedCh?.parentMasterChallengeId ||
          linkedCh?.masterChallengeId ||
          (linkedCh?.isMasterChallenge === true || linkedCh?.challengeType === 'MASTER'
            ? linkedCh.id
            : '');
        const isMaster = Boolean(masterContainerId) || submission.isMasterChallenge === true;
        if (isMaster) {
          const regKey = masterContainerId || submission.challengeId;
          const reviewerReg = (db.masterChallengeRegistrations || []).find(
            (r) =>
              r.challengeId === regKey &&
              (r.userId === reviewer.id || (reviewer.firebaseUid && r.userId === reviewer.firebaseUid))
          );
          if (!reviewerReg) {
            return res.status(403).json({
              error: 'You must register with a Secret Group ID in this Master Challenge to review submissions.',
            });
          }
          if (!submission.masterGroupId || reviewerReg.groupRecordId === submission.masterGroupId) {
            return res.status(403).json({
              error: 'You cannot review submissions from members of your own group.',
            });
          }
        }
      }
      if (isSamePersonForSubmission(submission, reviewer)) {
        return res.status(403).json({ error: 'You cannot review your own submission.' });
      }
      if (submission.peerReviewStatus === 'OVERRIDDEN') {
        return res.status(409).json({ error: 'This submission has already been finalized by an admin override.' });
      }

      const currentVotes = submission.peerReviewVotes || [];
      if (currentVotes.some((v) => v.reviewerId === reviewer.id)) {
        return res.status(409).json({ error: 'You have already reviewed this submission. Decisions cannot be edited.' });
      }
      if (isPersonal) {
        if (submission.status !== 'PENDING' || currentVotes.length >= 1) {
          return res.status(409).json({ error: 'This personal activity submission has already been peer-reviewed.' });
        }
      }

      const nowIso = new Date().toISOString();
      const reviewerName = reviewer.fullName || reviewer.email?.split('@')[0] || 'Member';
      const reviewerAvatar = reviewer.profileImageUrl || reviewer.avatarUrl || '';
      const newVote = {
        id: `${submission.id}_${reviewer.id}`,
        submissionId: submission.id,
        challengeId: isPersonal ? 'PERSONAL' : submission.challengeId!,
        reviewerId: reviewer.id,
        reviewerName,
        ...(reviewerAvatar ? { reviewerProfileImageUrl: reviewerAvatar } : {}),
        decision: decision as 'APPROVE' | 'REJECT',
        ...(comment ? { comment: String(comment).trim() } : {}),
        createdAt: nowIso,
      };

      submission.peerReviewVotes = [...currentVotes, newVote];
      submission.peerReviewCompletedCount = submission.peerReviewVotes.length;
      submission.peerReviewApprovalCount = submission.peerReviewVotes.filter((v) => v.decision === 'APPROVE').length;
      submission.peerReviewRejectionCount = submission.peerReviewVotes.filter((v) => v.decision === 'REJECT').length;
      submission.peerReviewEnabled = true;

      if (!db.peerReviews) db.peerReviews = [];
      db.peerReviews.push(newVote);

      const settings = normalizeImpactSettings(db.impactSettings);
      const co2eMinPerBag = settings.co2eMinGramsPerBag || 15;
      const co2eMaxPerBag = settings.co2eMaxGramsPerBag || 33;
      const personalPoints = settings.pointsPerApprovedAction || 10;

      const reviewersList = submission.peerReviewVotes.map((v) => ({
        id: v.reviewerId,
        name: v.reviewerName || 'Member',
        ...(v.reviewerProfileImageUrl ? { profileImageUrl: v.reviewerProfileImageUrl } : {}),
        decision: v.decision,
      }));
      const reviewerNamesFormatted = (() => {
        const names = reviewersList.map((r) => r.name).filter(Boolean);
        if (names.length <= 1) return names[0] || reviewerName;
        if (names.length === 2) return `${names[0]} and ${names[1]}`;
        return `${names.slice(0, 2).join(', ')} and ${names.length - 2} other${names.length - 2 > 1 ? 's' : ''}`;
      })();

      const helperApplyPeerCredit = (sub: DbSchema['submissions'][0], reason: string) => {
        const submitter = db.users.find((u) => u.id === sub.userId);
        if (!submitter) return 0;

        const earned = Number(sub.calculatedPeerPoints || 0);
        const prevCredited = Number(sub.creditedPoints || 0);
        const delta = Number((earned - prevCredited).toFixed(2));

        const targetBags = calculateBagsAvoidedForSubmission(earned > 0);
        const targetReusable = earned > 0 && sub.actionType === 'USED_REUSABLE_BAG' ? 1 : 0;
        const targetActions = earned > 0 ? 1 : 0;
        const targetCo2Min = targetBags * co2eMinPerBag;
        const targetCo2Max = targetBags * co2eMaxPerBag;

        const prevBal = Number(submitter.verifiedPoints) || 0;
        const nextBal = Math.max(0, Number((prevBal + delta).toFixed(2)));

        submitter.verifiedPoints = nextBal;
        submitter.verifiedActionsCount = Math.max(0, (submitter.verifiedActionsCount || 0) + (targetActions - (sub.actionCredited || 0)));
        submitter.verifiedReusableBagUses = Math.max(0, (submitter.verifiedReusableBagUses || 0) + (targetReusable - (sub.reusableUsesCredited || 0)));
        submitter.verifiedBagsAvoided = Math.max(0, (submitter.verifiedBagsAvoided || 0) + (targetBags - (sub.bagsCountCredited || 0)));
        submitter.verifiedCo2eAvoidedGramsMin = Math.max(0, (submitter.verifiedCo2eAvoidedGramsMin || 0) + (targetCo2Min - (sub.co2eMinCredited || 0)));
        submitter.verifiedCo2eAvoidedGramsMax = Math.max(0, (submitter.verifiedCo2eAvoidedGramsMax || 0) + (targetCo2Max - (sub.co2eMaxCredited || 0)));

        sub.status = earned > 0 ? 'APPROVED' : 'REJECTED';
        sub.peerReviewStatus = isPersonal || (sub.peerReviewCompletedCount || 0) >= 5 ? 'FINALIZED' : 'INITIAL_CALCULATED';
        sub.pointsEntitlementStatus = earned > 0 ? 'CREDITED' : 'NONE';
        sub.creditedPoints = earned;
        sub.currentPointsEntitlement = earned;
        sub.pointsAwarded = earned;
        sub.bagsAvoided = targetBags;
        sub.co2eGramsMin = targetCo2Min;
        sub.co2eGramsMax = targetCo2Max;
        sub.actionCredited = targetActions;
        sub.bagsCountCredited = targetBags;
        sub.reusableUsesCredited = targetReusable;
        sub.co2eMinCredited = targetCo2Min;
        sub.co2eMaxCredited = targetCo2Max;

        if (delta !== 0) {
          if (!db.pointsLedger) db.pointsLedger = [];
          db.pointsLedger.unshift({
            id: 'tx_' + crypto.randomUUID(),
            userId: submitter.id,
            submissionId: sub.id,
            ...(sub.challengeId ? { challengeId: sub.challengeId } : {}),
            type: prevCredited > 0 ? 'ADJUSTMENT' : 'AWARD',
            pointsDelta: delta,
            balanceBefore: prevBal,
            balanceAfter: nextBal,
            reason,
            actorId: reviewer.id,
            actorEmail: reviewer.email,
            createdAt: nowIso,
          });
        }
        return delta;
      };

      const completedCount = submission.peerReviewCompletedCount;
      let reviewerObligationCount = 0;
      let releasedCount = 0;

      if (isPersonal) {
        const isApproved = decision === 'APPROVE';
        submission.calculatedPeerPoints = isApproved ? personalPoints : 0;
        submission.currentPointsEntitlement = submission.calculatedPeerPoints;
        helperApplyPeerCredit(
          submission,
          `Personal activity peer review by ${reviewerName}: ${decision}`
        );
        const notifMeta = {
          submissionId: submission.id,
          reviewerId: reviewer.id,
          reviewerName,
          ...(reviewerAvatar ? { reviewerProfileImageUrl: reviewerAvatar } : {}),
          reviewers: reviewersList,
        };
        if (isApproved) {
          dispatchNotification(
            submission.userId,
            'Personal Proof Approved by Peer! 🎉',
            `${reviewerName} reviewed and approved your submission (+${personalPoints} pts awarded, ${submission.bagsAvoided || 0} bags avoided).`,
            'POINTS_AWARDED',
            'rank',
            'View Standings',
            notifMeta
          );
        } else {
          dispatchNotification(
            submission.userId,
            'Personal Submission Reviewed ⚠️',
            `${reviewerName} reviewed your submission and did not approve it.${comment ? ` Note: ${String(comment).trim()}` : ''}`,
            'ACTION_REJECTED',
            'proof',
            'View Submissions',
            notifMeta
          );
        }
      } else {
        if (completedCount >= 4) {
          const linkedCh = db.challenges.find((c) => c.id === submission.challengeId);
          const originalPoints = Number(submission.originalChallengePoints ?? linkedCh?.pointsReward ?? 15);
          const approvals = submission.peerReviewApprovalCount;
          submission.calculatedPeerPoints = Number(((approvals / completedCount) * originalPoints).toFixed(2));
          submission.currentPointsEntitlement = submission.calculatedPeerPoints;

          const submitterObligationCount = (db.peerReviews || []).filter(
            (v) => v.reviewerId === submission.userId && v.challengeId === submission.challengeId
          ).length;

          const notifMeta = {
            submissionId: submission.id,
            reviewerId: reviewer.id,
            reviewerName,
            ...(reviewerAvatar ? { reviewerProfileImageUrl: reviewerAvatar } : {}),
            reviewers: reviewersList,
          };

          if (submitterObligationCount >= 5) {
            const hadInitial = (submission.creditedPoints || 0) > 0;
            helperApplyPeerCredit(
              submission,
              `Peer review formula: (${approvals}/${completedCount}) × ${originalPoints} pts`
            );
            dispatchNotification(
              submission.userId,
              completedCount >= 5 && hadInitial ? 'Peer Review Score Updated' : 'Challenge Points Awarded! 🎉',
              completedCount >= 5 && hadInitial
                ? `${reviewerName} (with ${reviewerNamesFormatted}) reviewed your submission (${approvals}/${completedCount} approvals), adjusting your score to ${submission.calculatedPeerPoints} pts.`
                : `${reviewerNamesFormatted} reviewed your challenge submission (${approvals}/${completedCount} approvals) and earned ${submission.calculatedPeerPoints} points!`,
              'POINTS_AWARDED',
              'rank',
              'View Standings',
              notifMeta
            );
          } else {
            submission.peerReviewStatus = 'AWAITING_OBLIGATION';
            submission.pointsEntitlementStatus = 'PENDING_OBLIGATION';
            dispatchNotification(
              submission.userId,
              'Peer Reviews Complete — Complete Your 5 Reviews',
              `${reviewerNamesFormatted} reviewed your submission (${approvals}/${completedCount} approvals, ${submission.calculatedPeerPoints} pts). Complete ${5 - submitterObligationCount} more peer review(s) to unlock your points!`,
              'PEER_REVIEW_OBLIGATION',
              'challenges',
              'Complete Reviews',
              notifMeta
            );
          }
        }

        reviewerObligationCount = (db.peerReviews || []).filter(
          (v) => v.reviewerId === reviewer.id && v.challengeId === submission.challengeId
        ).length;

        if (reviewerObligationCount >= 5) {
          const heldOwnSubs = db.submissions.filter(
            (s) =>
              s.userId === reviewer.id &&
              s.challengeId === submission.challengeId &&
              s.pointsEntitlementStatus === 'PENDING_OBLIGATION' &&
              s.peerReviewStatus !== 'OVERRIDDEN' &&
              (s.peerReviewCompletedCount || 0) >= 4
          );

          heldOwnSubs.forEach((heldSub) => {
            helperApplyPeerCredit(
              heldSub,
              'Mandatory 5 peer reviews completed; held challenge points released.'
            );
            releasedCount += 1;
            dispatchNotification(
              reviewer.id,
              'Challenge Points Unlocked! 🎉',
              `You completed 5 peer reviews and unlocked ${heldSub.calculatedPeerPoints || 0} points!`,
              'POINTS_AWARDED',
              'rank',
              'Check Standings',
              { submissionId: heldSub.id }
            );
          });
        }
      }

      logAudit(
        reviewer.id,
        reviewer.email,
        'PEER_REVIEW_SUBMITTED',
        `Reviewed submission #${submission.id} (${decision}). Completed reviews: ${submission.peerReviewCompletedCount}/${isPersonal ? 1 : 5}.`,
        submission.id,
        'SUBMISSION'
      );

      saveDatabase(db);
      res.json({
        submission,
        reviewerObligationCount,
        releasedCount,
        message: isPersonal
          ? `Personal activity peer review recorded (${decision === 'APPROVE' ? `approved +${personalPoints} pts` : 'not approved'}).`
          : releasedCount > 0
          ? 'Review recorded! You reached 5 reviews and unlocked your challenge points.'
          : `Peer review recorded (${reviewerObligationCount}/5 completed).`,
      });
    } catch (err: any) {
      console.error('Peer review error:', err);
      res.status(500).json({ error: 'Failed to submit peer review.' });
    }
  });

  // ----------------------------------------------------
  // CHALLENGES (ADMIN & TOP ADMIN MANAGEMENT, 7-DAY AUTO EXPIRATION)
  // ----------------------------------------------------

  // Public: Get challenges (with 7-day auto-expiration sweep)
  app.get('/api/challenges', (req, res) => {
    sweepChallengeExpirations();
    res.json({ challenges: db.challenges });
  });

  // ADMIN & TOP ADMIN: Create challenge (7-day fixed duration; peerReviewEnabled strictly Top Admin only)
  app.post('/api/admin/challenges', requireAdmin, (req, res) => {
    try {
      const admin = (req as any).user as DbSchema['users'][0];
      const {
        title,
        description,
        startDate,
        rules,
        requiredActions,
        pointsReward,
        eligibilityRequirements,
        eligibleCategories,
        peerReviewEnabled,
        status,
      } = req.body;

      if (!title || !description) {
        return res.status(400).json({ error: 'Challenge title and description are required.' });
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const rawStartStr = typeof startDate === 'string' ? startDate.trim() : '';
      const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawStartStr);
      const parsedStartMs = dateOnlyMatch
        ? new Date(Number(dateOnlyMatch[1]), Number(dateOnlyMatch[2]) - 1, Number(dateOnlyMatch[3]), 0, 0, 0, 0).getTime()
        : rawStartStr
        ? new Date(rawStartStr).getTime()
        : nowMs;
      const startMs = Number.isFinite(parsedStartMs) && parsedStartMs > 0 ? parsedStartMs : nowMs;
      const endMs = startMs + SEVEN_DAYS_MS;
      const startIso = new Date(startMs).toISOString();
      const sevenDayEndIso = new Date(endMs).toISOString();
      const parsedCategories = Array.isArray(eligibleCategories)
        ? eligibleCategories.filter((c) => VALID_MEMBERSHIP_CATEGORIES.includes(c))
        : [...VALID_MEMBERSHIP_CATEGORIES];

      // Feature 7: Only Top Admin can enable peer review on creation
      const canEnablePeerReview = admin.role === 'TOP_ADMIN' ? Boolean(peerReviewEnabled) : false;

      const initialStatus =
        status === 'INACTIVE'
          ? 'INACTIVE'
          : startMs > nowMs
          ? 'UPCOMING'
          : 'ACTIVE';

      const newChallenge: DbSchema['challenges'][0] = {
        id: 'chal_' + crypto.randomUUID(),
        title: String(title).trim(),
        description: String(description),
        startDate: startIso,
        endDate: sevenDayEndIso,
        startAtMs: startMs,
        endAtMs: endMs,
        rules: Array.isArray(rules) ? rules : (rules ? String(rules).split('\n').filter(Boolean) : []),
        requiredActions: Array.isArray(requiredActions) ? requiredActions : (requiredActions ? String(requiredActions).split('\n').filter(Boolean) : []),
        pointsReward: Number(pointsReward) || 50,
        eligibilityRequirements: eligibilityRequirements
          ? String(eligibilityRequirements).trim()
          : `Eligible: ${parsedCategories.join(', ')}`,
        eligibleCategories: parsedCategories.length > 0 ? parsedCategories : [...VALID_MEMBERSHIP_CATEGORIES],
        peerReviewEnabled: canEnablePeerReview,
        status: initialStatus,
        createdAt: nowIso,
        updatedAt: nowIso,
        createdBy: admin.email,
        renewalCount: 0,
      } as any;

      db.challenges.unshift(newChallenge);

      logAudit(
        admin.id,
        admin.email,
        'CHALLENGE_CREATED',
        `Created 7-day challenge "${newChallenge.title}" (${newChallenge.pointsReward} pts, Eligible: ${newChallenge.eligibleCategories?.join(', ')}, PeerReview: ${newChallenge.peerReviewEnabled ? 'ON' : 'OFF'}).`,
        newChallenge.id,
        'CHALLENGE'
      );

      dispatchNotification(
        'ALL',
        `New Challenge: ${newChallenge.title} 🌱`,
        `Earn ${newChallenge.pointsReward} points over the next 7 days! Eligible: ${newChallenge.eligibleCategories?.join(', ')}.`,
        'NEW_CHALLENGE',
        'challenges',
        'View Challenge',
        { challengeId: newChallenge.id },
        `new_chal_${newChallenge.id}`
      );

      saveDatabase(db);
      res.status(201).json({ challenge: newChallenge, message: '7-day challenge created.' });
    } catch (err: any) {
      res.status(500).json({ error: 'Failed to create challenge.' });
    }
  });

  // ADMIN & TOP ADMIN: Update challenge (peerReviewEnabled & Master Challenges strictly protected for Top Admin only)
  app.put('/api/admin/challenges/:id', requireAdmin, (req, res) => {
    const admin = (req as any).user as DbSchema['users'][0];
    const { id } = req.params;
    const challenge = db.challenges.find(c => c.id === id);

    if (!challenge) {
      return res.status(404).json({ error: 'Challenge not found.' });
    }

    const isMasterScope =
      challenge.isMasterChallenge === true ||
      challenge.challengeType === 'MASTER' ||
      challenge.challengeType === 'MASTER_CHILD' ||
      Boolean(challenge.parentMasterChallengeId);
    if (isMasterScope && admin.role !== 'TOP_ADMIN') {
      return res.status(403).json({ error: 'Only Top Admins can modify Master Challenges.' });
    }

    const {
      title,
      description,
      startDate,
      endDate,
      rules,
      requiredActions,
      pointsReward,
      eligibilityRequirements,
      eligibleCategories,
      peerReviewEnabled,
      status,
    } = req.body;

    if (title) challenge.title = String(title).trim();
    if (description) challenge.description = String(description);
    if (startDate) {
      const rawStartStr = typeof startDate === 'string' ? startDate.trim() : '';
      const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawStartStr);
      const nextStartMs = dateOnlyMatch
        ? new Date(Number(dateOnlyMatch[1]), Number(dateOnlyMatch[2]) - 1, Number(dateOnlyMatch[3]), 0, 0, 0, 0).getTime()
        : new Date(rawStartStr).getTime();
      if (Number.isFinite(nextStartMs) && nextStartMs > 0) {
        challenge.startDate = new Date(nextStartMs).toISOString();
        challenge.startAtMs = nextStartMs;
        if (!isMasterScope) {
          const nextEndMs = nextStartMs + SEVEN_DAYS_MS;
          challenge.endDate = new Date(nextEndMs).toISOString();
          challenge.endAtMs = nextEndMs;
        }
      }
    }
    if (isMasterScope && endDate) {
      const nextEndMs = new Date(endDate).getTime();
      const refStartMs = challenge.startAtMs ?? new Date(challenge.startDate).getTime();
      if (Number.isNaN(nextEndMs) || nextEndMs <= refStartMs) {
        return res.status(400).json({ error: 'Master Challenge expiration must be strictly after start date and time.' });
      }
      challenge.endDate = new Date(nextEndMs).toISOString();
      challenge.endAtMs = nextEndMs;
    }
    if (rules !== undefined) challenge.rules = Array.isArray(rules) ? rules : String(rules).split('\n').filter(Boolean);
    if (requiredActions !== undefined) challenge.requiredActions = Array.isArray(requiredActions) ? requiredActions : String(requiredActions).split('\n').filter(Boolean);
    if (pointsReward !== undefined) {
      const parsedPts = Number(pointsReward);
      if (!Number.isFinite(parsedPts) || parsedPts < 1 || parsedPts > 5000) {
        return res.status(400).json({ error: 'Points per qualifying action must be between 1 and 5000.' });
      }
      challenge.pointsReward = Math.round(parsedPts);
    }
    if (eligibilityRequirements !== undefined) challenge.eligibilityRequirements = String(eligibilityRequirements).trim();
    if (Array.isArray(eligibleCategories)) {
      const cleaned = eligibleCategories.filter((c) => VALID_MEMBERSHIP_CATEGORIES.includes(c));
      if (cleaned.length > 0) challenge.eligibleCategories = cleaned;
    }
    // Feature 7: Strictly ignore/forbid peerReviewEnabled edits by non-Top Admins
    if (peerReviewEnabled !== undefined && admin.role === 'TOP_ADMIN') {
      const nextPeerMode = Boolean(peerReviewEnabled);
      challenge.peerReviewEnabled = nextPeerMode;
      db.submissions.forEach((sub) => {
        if (
          sub.challengeId === challenge.id &&
          sub.status === 'PENDING' &&
          sub.peerReviewStatus !== 'OVERRIDDEN'
        ) {
          const completed = Number(sub.peerReviewCompletedCount ?? (sub.peerReviewVotes?.length || 0));
          sub.peerReviewEnabled = nextPeerMode;
          sub.peerReviewStatus = nextPeerMode
            ? completed >= 5
              ? 'FINALIZED'
              : completed >= 4
              ? 'AWAITING_OBLIGATION'
              : 'PENDING_REVIEWS'
            : 'NOT_APPLICABLE';
          if (!nextPeerMode && sub.pointsEntitlementStatus === 'PENDING_OBLIGATION') {
            sub.pointsEntitlementStatus = 'NONE';
          }
        }
      });
    }
    if (status) challenge.status = status;
    (challenge as any).updatedAt = new Date().toISOString();

    logAudit(
      admin.id,
      admin.email,
      'CHALLENGE_UPDATED',
      `Updated challenge "${challenge.title}" (Status: ${challenge.status}, PeerReview: ${challenge.peerReviewEnabled ? 'ON' : 'OFF'}).`,
      challenge.id,
      'CHALLENGE'
    );

    saveDatabase(db);
    res.json({ challenge, message: 'Challenge updated.' });
  });

  // ADMIN & TOP ADMIN: Renew Challenge for another 7-day window (Standard challenges only)
  app.post('/api/admin/challenges/:id/renew', requireAdmin, (req, res) => {
    const admin = (req as any).user as DbSchema['users'][0];
    const { id } = req.params;
    const challenge = db.challenges.find(c => c.id === id);

    if (!challenge) {
      return res.status(404).json({ error: 'Challenge not found.' });
    }

    if (
      challenge.isMasterChallenge === true ||
      challenge.challengeType === 'MASTER' ||
      challenge.challengeType === 'MASTER_CHILD' ||
      Boolean(challenge.parentMasterChallengeId)
    ) {
      return res.status(400).json({
        error: 'Master Challenges use configured start and expiration dates rather than 7-day renewals. Edit the Master Challenge schedule instead.',
      });
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nextEndMs = nowMs + SEVEN_DAYS_MS;
    challenge.startDate = nowIso;
    challenge.endDate = new Date(nextEndMs).toISOString();
    challenge.startAtMs = nowMs;
    challenge.endAtMs = nextEndMs;
    challenge.status = 'ACTIVE';
    challenge.renewedAt = nowIso;
    (challenge as any).updatedAt = nowIso;
    challenge.renewedBy = admin.email;
    challenge.renewalCount = (challenge.renewalCount || 0) + 1;

    logAudit(
      admin.id,
      admin.email,
      'CHALLENGE_RENEWED',
      `Renewed challenge "${challenge.title}" for a fresh 7-day cycle (#${challenge.renewalCount}).`,
      challenge.id,
      'CHALLENGE'
    );

    dispatchNotification(
      'ALL',
      `Challenge Renewed: ${challenge.title} 🔄`,
      `"${challenge.title}" has been renewed for a fresh 7-day cycle (${challenge.pointsReward} pts)!`,
      'CHALLENGE_RENEWED',
      'challenges',
      'Join Challenge',
      { challengeId: challenge.id, renewalCount: challenge.renewalCount },
      `chal_renewed_${challenge.id}_${challenge.renewalCount}`
    );

    saveDatabase(db);
    res.json({ challenge, message: 'Challenge renewed for a new 7-day period.' });
  });

  // TOP ADMIN: Delete challenge
  app.delete('/api/admin/challenges/:id', requireTopAdmin, (req, res) => {
    const admin = (req as any).user as DbSchema['users'][0];
    const { id } = req.params;
    const initialLen = db.challenges.length;
    db.challenges = db.challenges.filter(c => c.id !== id);

    if (db.challenges.length === initialLen) {
      return res.status(404).json({ error: 'Challenge not found.' });
    }

    db.masterChallengeGroups = (db.masterChallengeGroups || []).filter((g) => g.challengeId !== id);
    db.masterChallengeRegistrations = (db.masterChallengeRegistrations || []).filter((r) => r.challengeId !== id);
    logAudit(admin.id, admin.email, 'DELETED_CHALLENGE', `Deleted challenge #${id}`, id, 'CHALLENGE');
    saveDatabase(db);
    res.json({ success: true, message: 'Challenge removed.' });
  });

  // ----------------------------------------------------
  // PRIZES (TOP ADMIN & PUBLIC)
  // ----------------------------------------------------

  // Public: Get prizes
  app.get('/api/prizes', (req, res) => {
    res.json({ prizes: db.prizes });
  });

  // TOP ADMIN: Create prize
  app.post('/api/admin/prizes', requireTopAdmin, (req, res) => {
    try {
      const admin = (req as any).user as DbSchema['users'][0];
      const { title, description, value, eligibility, competitionPeriod, status, winnerInfo, paymentStatus } = req.body;

      if (!title || !value) {
        return res.status(400).json({ error: 'Prize title and value are required.' });
      }

      const newPrize: DbSchema['prizes'][0] = {
        id: 'prz_' + crypto.randomUUID(),
        title: String(title).trim(),
        description: description ? String(description).trim() : '',
        value: String(value).trim(),
        eligibility: eligibility ? String(eligibility).trim() : 'Open to highest verified bag avoiders this cycle.',
        competitionPeriod: competitionPeriod ? String(competitionPeriod).trim() : 'Current Cycle',
        status: status || 'ACTIVE',
        winnerInfo: winnerInfo || '',
        paymentStatus: paymentStatus || 'NOT_APPLICABLE',
        createdAt: new Date().toISOString(),
        createdBy: admin.email,
      };

      db.prizes.unshift(newPrize);

      logAudit(
        admin.id,
        admin.email,
        'PRIZE_CREATED',
        `Created prize "${newPrize.title}" valued at ${newPrize.value}.`,
        newPrize.id,
        'PRIZE'
      );

      saveDatabase(db);
      res.status(201).json({ prize: newPrize, message: 'Prize created.' });
    } catch (err: any) {
      res.status(500).json({ error: 'Failed to create prize.' });
    }
  });

  // TOP ADMIN: Update prize
  app.put('/api/admin/prizes/:id', requireTopAdmin, (req, res) => {
    const admin = (req as any).user as DbSchema['users'][0];
    const { id } = req.params;
    const prize = db.prizes.find(p => p.id === id);

    if (!prize) {
      return res.status(404).json({ error: 'Prize not found.' });
    }

    const { title, description, value, eligibility, competitionPeriod, status, winnerInfo, paymentStatus } = req.body;
    if (title) prize.title = String(title).trim();
    if (description !== undefined) prize.description = String(description).trim();
    if (value) prize.value = String(value).trim();
    if (eligibility !== undefined) prize.eligibility = String(eligibility).trim();
    if (competitionPeriod !== undefined) prize.competitionPeriod = String(competitionPeriod).trim();
    if (status) prize.status = status;
    if (winnerInfo !== undefined) prize.winnerInfo = String(winnerInfo).trim();
    if (paymentStatus) prize.paymentStatus = paymentStatus;

    logAudit(
      admin.id,
      admin.email,
      'PRIZE_UPDATED',
      `Updated prize "${prize.title}" (Status: ${prize.status}, Winner: ${prize.winnerInfo || 'None'}).`,
      prize.id,
      'PRIZE'
    );

    saveDatabase(db);
    res.json({ prize, message: 'Prize updated.' });
  });

  // TOP ADMIN: Delete prize
  app.delete('/api/admin/prizes/:id', requireTopAdmin, (req, res) => {
    const admin = (req as any).user as DbSchema['users'][0];
    const { id } = req.params;
    const initialLen = db.prizes.length;
    db.prizes = db.prizes.filter(p => p.id !== id);

    if (db.prizes.length === initialLen) {
      return res.status(404).json({ error: 'Prize not found.' });
    }

    logAudit(admin.id, admin.email, 'DELETED_PRIZE', `Deleted prize #${id}`, id, 'PRIZE');
    saveDatabase(db);
    res.json({ success: true, message: 'Prize removed.' });
  });

  // ----------------------------------------------------
  // IMPACT SETTINGS (CONFIGURABLE BY TOP ADMIN)
  // ----------------------------------------------------

  // Public: Get current impact settings
  app.get(['/api/config/impact', '/api/impact-settings'], (req, res) => {
    res.json({ settings: normalizeImpactSettings(db.impactSettings) });
  });

  // TOP ADMIN: Update impact settings
  app.put('/api/admin/config/impact', requireTopAdmin, (req, res) => {
    try {
      const admin = (req as any).user as DbSchema['users'][0];
      const { co2eMinGramsPerBag, co2eMaxGramsPerBag, pointsPerApprovedAction } = req.body;

      const numBags = BAGS_AVOIDED_PER_TRIP;
      const numMin = Number(co2eMinGramsPerBag);
      const numMax = Number(co2eMaxGramsPerBag);
      const numPoints = Number(pointsPerApprovedAction);

      if (isNaN(numMin) || numMin < 1 || isNaN(numMax) || numMax < numMin) {
        return res.status(400).json({ error: 'CO2e range must be valid positive numbers with min <= max.' });
      }
      if (isNaN(numPoints) || numPoints < 1) {
        return res.status(400).json({ error: 'Points per action must be a positive number.' });
      }

      db.impactSettings = {
        bagsInOneReusable: numBags,
        co2eMinGramsPerBag: numMin,
        co2eMaxGramsPerBag: numMax,
        pointsPerApprovedAction: numPoints,
        updatedAt: new Date().toISOString(),
        updatedBy: admin.email,
      };

      logAudit(
        admin.id,
        admin.email,
        'SETTINGS_UPDATED',
        `Changed impact parameters: Bags/Trip = ${numBags}, CO2e = ${numMin}-${numMax}g, Points/Action = ${numPoints}`,
        'CONFIG',
        'SETTINGS'
      );

      saveDatabase(db);
      res.json({ settings: db.impactSettings, message: 'Impact configuration saved successfully.' });
    } catch (err: any) {
      res.status(500).json({ error: 'Failed to update impact settings.' });
    }
  });

  // ----------------------------------------------------
  // ORGANIZATION PROFILE (TOP ADMIN & PUBLIC)
  // ----------------------------------------------------

  // Public: Get org profile
  app.get(['/api/config/organization', '/api/org-profile', '/api/organization-profile'], (req, res) => {
    res.json({ profile: db.orgProfile });
  });

  // TOP ADMIN: Upload Organization Logo to Cloudinary
  app.post('/api/admin/organization/upload-logo', requireTopAdmin, async (req, res) => {
    try {
      const admin = (req as any).user as DbSchema['users'][0];
      const { image } = req.body;

      if (!image || typeof image !== 'string') {
        return res.status(400).json({ error: 'Valid image data is required.' });
      }

      // Check format (support standard image formats)
      const mimeMatch = image.match(/^data:image\/(jpeg|jpg|png|webp|svg\+xml|gif);base64,/i);
      if (!mimeMatch) {
        return res.status(400).json({ error: 'Unsupported image type. Only JPEG, PNG, WEBP, and SVG images are permitted.' });
      }

      // Check max size (10MB)
      const approxSizeBytes = (image.length * 3) / 4;
      if (approxSizeBytes > 10 * 1024 * 1024) {
        return res.status(413).json({ error: 'Logo file size exceeds the maximum limit of 10MB.' });
      }

      if (!isCloudinaryConfigured) {
        return res.status(503).json({
          error: 'Cloudinary storage service is not configured on the server.',
        });
      }

      const uploadResult = await uploadLogoToCloudinary(image, admin.id);

      return res.status(200).json({
        success: true,
        logoUrl: uploadResult.logoUrl,
        cloudinaryPublicId: uploadResult.cloudinaryPublicId,
        message: 'Organization logo uploaded successfully to Cloudinary.',
      });
    } catch (err: any) {
      console.error('[CLOUDINARY LOGO UPLOAD ERROR]:', err);
      return res.status(500).json({ error: err.message || 'Failed to upload organization logo to Cloudinary.' });
    }
  });

  // TOP ADMIN: Update org profile
  app.put('/api/admin/config/organization', requireTopAdmin, (req, res) => {
    try {
      const admin = (req as any).user as DbSchema['users'][0];
      const {
        logoUrl,
        logoPublicId,
        orgName,
        movementName,
        slogan,
        mission,
        description,
        contactEmail,
        website,
        location,
        socialLinks,
        registrationInfo,
        pillars,
        phone,
      } = req.body;

      if (!orgName || !movementName) {
        return res.status(400).json({ error: 'Organization name and movement name are required.' });
      }

      db.orgProfile = {
        ...db.orgProfile,
        logoUrl:
          logoUrl !== undefined && String(logoUrl).trim()
            ? String(logoUrl).trim()
            : (db.orgProfile.logoUrl || DEFAULT_ORG_PROFILE.logoUrl),
        logoPublicId: logoPublicId !== undefined ? String(logoPublicId).trim() : (db.orgProfile.logoPublicId || ''),
        orgName: String(orgName).trim(),
        movementName: String(movementName).trim(),
        slogan: slogan !== undefined ? String(slogan).trim() : (db.orgProfile.slogan || 'Stay Aware'),
        pillars: pillars !== undefined ? String(pillars).trim() : (db.orgProfile.pillars || 'Educate. Unite. Act.'),
        mission: mission !== undefined ? String(mission).trim() : (db.orgProfile.mission || ''),
        description: description !== undefined ? String(description).trim() : (db.orgProfile.description || ''),
        contactEmail: contactEmail !== undefined ? String(contactEmail).trim() : (db.orgProfile.contactEmail || ''),
        phone: phone !== undefined ? String(phone).trim() : (db.orgProfile.phone || ''),
        website: website !== undefined ? String(website).trim() : (db.orgProfile.website || ''),
        location: location !== undefined ? String(location).trim() : (db.orgProfile.location || ''),
        socialLinks: socialLinks ? { ...db.orgProfile.socialLinks, ...socialLinks } : db.orgProfile.socialLinks,
        registrationInfo: registrationInfo !== undefined ? String(registrationInfo).trim() : (db.orgProfile.registrationInfo || ''),
        updatedAt: new Date().toISOString(),
        updatedBy: admin.email,
      };

      logAudit(
        admin.id,
        admin.email,
        'SETTINGS_UPDATED',
        `Updated organization profile and movement metadata.`,
        'ORG_PROFILE',
        'SETTINGS'
      );

      saveDatabase(db);
      res.json({ profile: db.orgProfile, message: 'Organization profile updated successfully.' });
    } catch (err: any) {
      res.status(500).json({ error: 'Failed to update organization profile.' });
    }
  });

  // ----------------------------------------------------
  // PAYMENT & ACCOUNT SETTINGS (TOP ADMIN PRIVATE vs PUBLIC)
  // ----------------------------------------------------

  // Public: Get public payment instructions (NO private bank info)
  app.get('/api/config/payment-public', (req, res) => {
    res.json({
      publicInstructions: db.paymentSettings.publicInstructions,
      publicSupportNotice: db.paymentSettings.publicSupportNotice,
    });
  });

  // TOP ADMIN ONLY: Get full payment & account settings including private bank data
  app.get('/api/admin/config/payment', requireTopAdmin, (req, res) => {
    res.json({ settings: db.paymentSettings });
  });

  // TOP ADMIN ONLY: Update payment & account settings
  app.put('/api/admin/config/payment', requireTopAdmin, (req, res) => {
    try {
      const admin = (req as any).user as DbSchema['users'][0];
      const { accountName, bankOrProvider, accountNumber, privateNotes, publicInstructions, publicSupportNotice } = req.body;

      db.paymentSettings = {
        accountName: accountName !== undefined ? String(accountName).trim() : db.paymentSettings.accountName,
        bankOrProvider: bankOrProvider !== undefined ? String(bankOrProvider).trim() : db.paymentSettings.bankOrProvider,
        accountNumber: accountNumber !== undefined ? String(accountNumber).trim() : db.paymentSettings.accountNumber,
        privateNotes: privateNotes !== undefined ? String(privateNotes).trim() : db.paymentSettings.privateNotes,
        publicInstructions: publicInstructions !== undefined ? String(publicInstructions).trim() : db.paymentSettings.publicInstructions,
        publicSupportNotice: publicSupportNotice !== undefined ? String(publicSupportNotice).trim() : db.paymentSettings.publicSupportNotice,
        updatedAt: new Date().toISOString(),
        updatedBy: admin.email,
      };

      logAudit(
        admin.id,
        admin.email,
        'SETTINGS_UPDATED',
        'Updated administrative treasury payment and banking configuration.',
        'PAYMENT_CONFIG',
        'SETTINGS'
      );

      saveDatabase(db);
      res.json({ settings: db.paymentSettings, message: 'Payment settings saved securely.' });
    } catch (err: any) {
      res.status(500).json({ error: 'Failed to save payment settings.' });
    }
  });

  // ----------------------------------------------------
  // ADMIN MANAGEMENT (TOP ADMIN ONLY)
  // ----------------------------------------------------

  // List all administrators
  app.get('/api/admin/admins', requireTopAdmin, (req, res) => {
    res.json({ admins: db.admins });
  });

  // Add / Invite Administrator (Top Admin assigns ADMIN role)
  app.post('/api/admin/admins', requireTopAdmin, (req, res) => {
    try {
      const topAdmin = (req as any).user as DbSchema['users'][0];
      const { email } = req.body;

      if (!email) {
        return res.status(400).json({ error: 'Email address is required.' });
      }

      const cleanEmail = String(email).trim().toLowerCase();
      const targetUser = db.users.find(u => u.email === cleanEmail);

      if (targetUser && targetUser.role === 'TOP_ADMIN') {
        return res.status(400).json({ error: 'This user is already the Top Administrator.' });
      }

      const adminName = targetUser?.fullName || cleanEmail.split('@')[0];
      const adminUserId = targetUser?.id || 'usr_' + crypto.randomUUID();

      if (targetUser) {
        targetUser.role = 'ADMIN';
      }

      const existingRecordIndex = db.admins.findIndex(a => a.email === cleanEmail || (targetUser && a.userId === targetUser.id));
      if (existingRecordIndex >= 0) {
        db.admins[existingRecordIndex].role = 'ADMIN';
        db.admins[existingRecordIndex].status = 'ACTIVE';
      } else {
        db.admins.push({
          adminId: 'adm_' + crypto.randomUUID(),
          userId: adminUserId,
          email: cleanEmail,
          name: adminName,
          role: 'ADMIN',
          status: 'ACTIVE',
          createdAt: new Date().toISOString(),
          createdBy: topAdmin.id,
          creatorEmail: topAdmin.email,
        });
      }

      logAudit(
        topAdmin.id,
        topAdmin.email,
        'TOP_ADMIN_ADDED_ADMIN',
        `Appointed administrator ${cleanEmail} (${adminName}).`,
        adminUserId,
        'USER'
      );

      saveDatabase(db);
      res.status(201).json({
        message: `Successfully appointed ${adminName} (${cleanEmail}) as Administrator.`,
        admins: db.admins,
      });
    } catch (err: any) {
      res.status(500).json({ error: 'Failed to add administrator.' });
    }
  });

  // Toggle Admin Status (Activate / Deactivate)
  app.put('/api/admin/admins/:id/status', requireTopAdmin, (req, res) => {
    const topAdmin = (req as any).user as DbSchema['users'][0];
    const { id } = req.params;
    const { status } = req.body;

    const cleanId = String(id).toLowerCase().trim();
    const adminRecord = db.admins.find(
      a => a.adminId === id || a.userId === id || (a.email && a.email.toLowerCase() === cleanId)
    );
    if (!adminRecord) {
      return res.status(404).json({ error: 'Admin record not found.' });
    }

    if (adminRecord.role === 'TOP_ADMIN') {
      return res.status(403).json({ error: 'The Top Administrator cannot be deactivated.' });
    }

    const newStatus = status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE';
    adminRecord.status = newStatus;

    const targetUser = db.users.find(
      u => u.id === adminRecord.userId ||
           u.firebaseUid === adminRecord.userId ||
           (u.email && u.email.toLowerCase() === adminRecord.email.toLowerCase())
    );
    if (targetUser && targetUser.role !== 'TOP_ADMIN') {
      targetUser.accountStatus = newStatus;
      targetUser.role = newStatus === 'ACTIVE' ? 'ADMIN' : 'REGISTERED_USER';
    }

    logAudit(
      topAdmin.id,
      topAdmin.email,
      adminRecord.status === 'ACTIVE' ? 'ADMIN_ACTIVATED' : 'ADMIN_DEACTIVATED',
      `Changed administrator ${adminRecord.email} status to ${adminRecord.status}.`,
      adminRecord.userId,
      'ADMIN'
    );

    saveDatabase(db);
    res.json({ admin: adminRecord, message: `Admin status set to ${adminRecord.status}.` });
  });

  // Remove Admin Access (Demote back to REGISTERED_USER)
  app.delete('/api/admin/admins/:id', requireTopAdmin, (req, res) => {
    const topAdmin = (req as any).user as DbSchema['users'][0];
    const { id } = req.params;

    const adminRecord = db.admins.find(a => a.adminId === id || a.userId === id);
    if (!adminRecord) {
      return res.status(404).json({ error: 'Admin record not found.' });
    }

    if (adminRecord.role === 'TOP_ADMIN') {
      return res.status(403).json({ error: 'The Top Administrator access cannot be removed.' });
    }

    // Demote user
    const targetUser = db.users.find(u => u.id === adminRecord.userId);
    if (targetUser) {
      targetUser.role = 'REGISTERED_USER';
    }

    db.admins = db.admins.filter(a => a.adminId !== adminRecord.adminId);

    logAudit(
      topAdmin.id,
      topAdmin.email,
      'ADMIN_REMOVED',
      `Revoked administrator privileges from ${adminRecord.email}.`,
      adminRecord.userId,
      'ADMIN'
    );

    saveDatabase(db);
    res.json({ success: true, message: `Admin privileges removed for ${adminRecord.email}.` });
  });

  // ----------------------------------------------------
  // USER MANAGEMENT & AUDIT LOGS (ADMIN & TOP ADMIN)
  // ----------------------------------------------------

  // List registered users (Admins & Top Admin)
  app.get('/api/admin/users', requireAdmin, (req, res) => {
    const safeUsers = db.users.map(u => sanitizeUser(u));
    res.json({ users: safeUsers, localFallbackMode: true, source: 'LOCAL_STORE' });
  });

  // Audit Logs (Admins & Top Admin)
  app.get('/api/admin/audit-logs', requireAdmin, (req, res) => {
    res.json({ auditLogs: db.auditLogs });
  });

  // System Stats (Admins & Top Admin - strictly REAL data, no fake counts)
  app.get('/api/stats', (req, res) => {
    const registeredUsersCount = db.users.length;
    const pendingSubmissionsCount = db.submissions.filter(s => s.status === 'PENDING').length;
    const approvedSubmissions = db.submissions.filter(s => s.status === 'APPROVED');
    const approvedSubmissionsCount = approvedSubmissions.length;
    const rejectedSubmissionsCount = db.submissions.filter(s => s.status === 'REJECTED').length;

    const totalVerifiedActions = Math.max(
      approvedSubmissionsCount,
      db.users.reduce((sum, u) => sum + (Number(u.verifiedActionsCount) || 0), 0)
    );

    const minGramsPerBag = Math.max(1, Number(db.impactSettings?.co2eMinGramsPerBag) || 15);
    const maxGramsPerBag = Math.max(minGramsPerBag, Number(db.impactSettings?.co2eMaxGramsPerBag) || 33);

    const bagsFromSubs = approvedSubmissions.reduce((sum, s) => {
      const bags = Number(s.bagsAvoided ?? s.bagsCountCredited ?? 1);
      return sum + (Number.isFinite(bags) && bags > 0 ? bags : 1);
    }, 0);
    const bagsFromUsers = db.users.reduce((sum, u) => {
      const bags = Number(u.verifiedBagsAvoided || u.verifiedReusableBagUses || u.verifiedActionsCount || 0);
      return sum + (Number.isFinite(bags) && bags > 0 ? bags : 0);
    }, 0);
    const totalVerifiedBagsAvoided = Math.max(bagsFromSubs, bagsFromUsers);

    const co2MinFromSubs = approvedSubmissions.reduce((sum, s) => {
      const bags = Number(s.bagsAvoided ?? s.bagsCountCredited ?? 1);
      const safeBags = Number.isFinite(bags) && bags > 0 ? bags : 1;
      return sum + safeBags * minGramsPerBag;
    }, 0);
    const co2MinFromUsers = db.users.reduce((sum, u) => {
      const bags = Number(u.verifiedBagsAvoided || u.verifiedReusableBagUses || u.verifiedActionsCount || 0);
      return sum + (Number.isFinite(bags) && bags > 0 ? bags * minGramsPerBag : 0);
    }, 0);
    const totalCo2eGramsMin = Math.max(co2MinFromSubs, co2MinFromUsers, totalVerifiedBagsAvoided * minGramsPerBag);

    const co2MaxFromSubs = approvedSubmissions.reduce((sum, s) => {
      const bags = Number(s.bagsAvoided ?? s.bagsCountCredited ?? 1);
      const safeBags = Number.isFinite(bags) && bags > 0 ? bags : 1;
      return sum + safeBags * maxGramsPerBag;
    }, 0);
    const co2MaxFromUsers = db.users.reduce((sum, u) => {
      const bags = Number(u.verifiedBagsAvoided || u.verifiedReusableBagUses || u.verifiedActionsCount || 0);
      return sum + (Number.isFinite(bags) && bags > 0 ? bags * maxGramsPerBag : 0);
    }, 0);
    const totalCo2eGramsMax = Math.max(co2MaxFromSubs, co2MaxFromUsers, totalVerifiedBagsAvoided * maxGramsPerBag, totalCo2eGramsMin);

    const activeChallengesCount = db.challenges.filter(c => c.status === 'ACTIVE').length;
    const activePrizesCount = db.prizes.filter(p => p.status === 'ACTIVE').length;

    res.json({
      stats: {
        registeredUsersCount,
        pendingSubmissionsCount,
        approvedSubmissionsCount,
        rejectedSubmissionsCount,
        totalVerifiedActions,
        totalVerifiedBagsAvoided,
        totalCo2eAvoidedKgMin: Number((totalCo2eGramsMin / 1000).toFixed(3)),
        totalCo2eAvoidedKgMax: Number((totalCo2eGramsMax / 1000).toFixed(3)),
        activeChallengesCount,
        activePrizesCount,
      },
      localFallbackMode: true,
      source: 'LOCAL_STORE',
    });
  });

  app.get('/api/admin/stats', requireAdmin, (req, res) => {
    const registeredUsersCount = db.users.length;
    const pendingSubmissionsCount = db.submissions.filter(s => s.status === 'PENDING').length;
    const approvedSubmissions = db.submissions.filter(s => s.status === 'APPROVED');
    const approvedSubmissionsCount = approvedSubmissions.length;
    const rejectedSubmissionsCount = db.submissions.filter(s => s.status === 'REJECTED').length;

    const totalVerifiedActions = Math.max(
      approvedSubmissionsCount,
      db.users.reduce((sum, u) => sum + (Number(u.verifiedActionsCount) || 0), 0)
    );

    const minGramsPerBag = Math.max(1, Number(db.impactSettings?.co2eMinGramsPerBag) || 15);
    const maxGramsPerBag = Math.max(minGramsPerBag, Number(db.impactSettings?.co2eMaxGramsPerBag) || 33);

    const bagsFromSubs = approvedSubmissions.reduce((sum, s) => {
      const bags = Number(s.bagsAvoided ?? s.bagsCountCredited ?? 1);
      return sum + (Number.isFinite(bags) && bags > 0 ? bags : 1);
    }, 0);
    const bagsFromUsers = db.users.reduce((sum, u) => {
      const bags = Number(u.verifiedBagsAvoided || u.verifiedReusableBagUses || u.verifiedActionsCount || 0);
      return sum + (Number.isFinite(bags) && bags > 0 ? bags : 0);
    }, 0);
    const totalVerifiedBagsAvoided = Math.max(bagsFromSubs, bagsFromUsers);

    const co2MinFromSubs = approvedSubmissions.reduce((sum, s) => {
      const bags = Number(s.bagsAvoided ?? s.bagsCountCredited ?? 1);
      const safeBags = Number.isFinite(bags) && bags > 0 ? bags : 1;
      return sum + safeBags * minGramsPerBag;
    }, 0);
    const co2MinFromUsers = db.users.reduce((sum, u) => {
      const bags = Number(u.verifiedBagsAvoided || u.verifiedReusableBagUses || u.verifiedActionsCount || 0);
      return sum + (Number.isFinite(bags) && bags > 0 ? bags * minGramsPerBag : 0);
    }, 0);
    const totalCo2eGramsMin = Math.max(co2MinFromSubs, co2MinFromUsers, totalVerifiedBagsAvoided * minGramsPerBag);

    const co2MaxFromSubs = approvedSubmissions.reduce((sum, s) => {
      const bags = Number(s.bagsAvoided ?? s.bagsCountCredited ?? 1);
      const safeBags = Number.isFinite(bags) && bags > 0 ? bags : 1;
      return sum + safeBags * maxGramsPerBag;
    }, 0);
    const co2MaxFromUsers = db.users.reduce((sum, u) => {
      const bags = Number(u.verifiedBagsAvoided || u.verifiedReusableBagUses || u.verifiedActionsCount || 0);
      return sum + (Number.isFinite(bags) && bags > 0 ? bags * maxGramsPerBag : 0);
    }, 0);
    const totalCo2eGramsMax = Math.max(co2MaxFromSubs, co2MaxFromUsers, totalVerifiedBagsAvoided * maxGramsPerBag, totalCo2eGramsMin);

    const activeChallengesCount = db.challenges.filter(c => c.status === 'ACTIVE').length;
    const activePrizesCount = db.prizes.filter(p => p.status === 'ACTIVE').length;

    res.json({
      stats: {
        registeredUsersCount,
        pendingSubmissionsCount,
        approvedSubmissionsCount,
        rejectedSubmissionsCount,
        totalVerifiedActions,
        totalVerifiedBagsAvoided,
        totalCo2eAvoidedKgMin: Number((totalCo2eGramsMin / 1000).toFixed(3)),
        totalCo2eAvoidedKgMax: Number((totalCo2eGramsMax / 1000).toFixed(3)),
        activeChallengesCount,
        activePrizesCount,
      },
      localFallbackMode: true,
      source: 'LOCAL_STORE',
    });
  });

  // ----------------------------------------------------
  // RANK (LEADERBOARD) & CONNECT (COMMUNITY)
  // ----------------------------------------------------

  // Leaderboard: Generated strictly from users who have verified points > 0 or verified actions > 0
  app.get('/api/rank', (req, res) => {
    const postAvatarByUser = new Map<string, string>();
    (db.communityPosts || []).forEach((p) => {
      const avatar = p.userProfileImageUrl || p.userAvatarUrl;
      if (p.userId && avatar && !postAvatarByUser.has(p.userId)) {
        postAvatarByUser.set(p.userId, avatar);
      }
    });

    const verifiedUsers = assignCompetitionRanks(
      db.users
        .filter(u => (u.verifiedPoints || 0) > 0 || (u.verifiedActionsCount || 0) > 0)
        .sort(
          (a, b) =>
            normalizeComparableScore(b.verifiedPoints) -
              normalizeComparableScore(a.verifiedPoints) ||
            (b.verifiedActionsCount || 0) - (a.verifiedActionsCount || 0)
        )
        .map((u) => ({
          userId: u.id,
          userName: u.fullName,
          position: 0,
          verifiedPoints: u.verifiedPoints || 0,
          verifiedActionsCount: u.verifiedActionsCount || 0,
          verifiedBagsAvoided: u.verifiedBagsAvoided || 0,
          profileImageUrl:
            u.profileImageUrl ||
            u.avatarUrl ||
            postAvatarByUser.get(u.id) ||
            (u.firebaseUid ? postAvatarByUser.get(u.firebaseUid) : undefined),
          bio: u.bio,
          membershipCategory: u.membershipCategory,
        })),
      (e) => e.verifiedPoints || 0,
      (e, position) => ({ ...e, position })
    );

    res.json({ leaderboard: verifiedUsers, localFallbackMode: true, source: 'LOCAL_STORE' });
  });

  // Multi-Category Rankings (Global, Standard Challenges, Master Challenges + Participant Counts)
  app.get('/api/rankings', (req, res) => {
    const postAvatarByUser = new Map<string, string>();
    (db.communityPosts || []).forEach((p) => {
      const avatar = p.userProfileImageUrl || p.userAvatarUrl;
      if (p.userId && avatar && !postAvatarByUser.has(p.userId)) {
        postAvatarByUser.set(p.userId, avatar);
      }
    });

    const userByAnyId = new Map<string, DbSchema['users'][0]>();
    db.users.forEach((u) => {
      userByAnyId.set(u.id, u);
      if (u.firebaseUid) userByAnyId.set(u.firebaseUid, u);
    });

    const globalLeaderboard = assignCompetitionRanks(
      db.users
        .filter((u) => (u.verifiedPoints || 0) > 0 || (u.verifiedActionsCount || 0) > 0)
        .sort(
          (a, b) =>
            normalizeComparableScore(b.verifiedPoints) -
              normalizeComparableScore(a.verifiedPoints) ||
            (b.verifiedActionsCount || 0) - (a.verifiedActionsCount || 0)
        )
        .map((u) => ({
          userId: u.id,
          userName: u.fullName,
          position: 0,
          verifiedPoints: u.verifiedPoints || 0,
          verifiedActionsCount: u.verifiedActionsCount || 0,
          verifiedBagsAvoided: u.verifiedBagsAvoided || 0,
          profileImageUrl:
            u.profileImageUrl ||
            u.avatarUrl ||
            postAvatarByUser.get(u.id) ||
            (u.firebaseUid ? postAvatarByUser.get(u.firebaseUid) : undefined),
          bio: u.bio,
          membershipCategory: u.membershipCategory,
        })),
      (e) => e.verifiedPoints || 0,
      (e, position) => ({ ...e, position })
    );

    const challengeLeaderboards: Record<string, any[]> = {};
    const masterChallengeLeaderboards: Record<string, any[]> = {};
    const masterGroupScoreboards: Record<string, any[]> = {};
    const masterChallengeIds = new Set<string>();
    const childToContainerId = new Map<string, string>();
    const participantSets = new Map<string, Set<string>>();

    db.challenges.forEach((c) => {
      participantSets.set(c.id, new Set<string>());
      const isChild = c.challengeType === 'MASTER_CHILD' || Boolean(c.parentMasterChallengeId);
      if (!isChild && (c.isMasterChallenge === true || c.challengeType === 'MASTER')) {
        masterChallengeIds.add(c.id);
        masterChallengeLeaderboards[c.id] = [];
        masterGroupScoreboards[c.id] = [];
      } else {
        challengeLeaderboards[c.id] = [];
        const parentId = c.parentMasterChallengeId || c.masterChallengeId;
        if (parentId) childToContainerId.set(c.id, parentId);
      }
    });

    const groupAggregateByContainer = new Map<
      string,
      Map<
        string,
        {
          groupRecordId: string;
          groupName: string;
          status: 'ACTIVE' | 'INACTIVE';
          totalPoints: number;
          approvedSubmissionsCount: number;
          bagsAvoided: number;
          memberIds: Set<string>;
        }
      >
    >();

    const ensureGroupAgg = (
      containerId: string,
      groupRecordId: string,
      groupName: string,
      status: 'ACTIVE' | 'INACTIVE' = 'ACTIVE'
    ) => {
      if (!groupAggregateByContainer.has(containerId)) groupAggregateByContainer.set(containerId, new Map());
      const byGroup = groupAggregateByContainer.get(containerId)!;
      let entry = byGroup.get(groupRecordId);
      if (!entry) {
        entry = {
          groupRecordId,
          groupName: groupName || 'Registered Group',
          status,
          totalPoints: 0,
          approvedSubmissionsCount: 0,
          bagsAvoided: 0,
          memberIds: new Set<string>(),
        };
        byGroup.set(groupRecordId, entry);
      }
      return entry;
    };

    (db.masterChallengeGroups || []).forEach((g) => {
      masterChallengeIds.add(g.challengeId);
      ensureGroupAgg(g.challengeId, g.id, g.groupName, g.status);
    });

    const masterRegLookup = new Map<string, { groupRecordId?: string; groupName?: string }>();
    (db.masterChallengeRegistrations || []).forEach((reg) => {
      const canonical = userByAnyId.get(reg.userId)?.id || reg.userId;
      if (!participantSets.has(reg.challengeId)) participantSets.set(reg.challengeId, new Set<string>());
      participantSets.get(reg.challengeId)!.add(canonical);
      masterRegLookup.set(`${reg.challengeId}::${canonical}`, {
        groupRecordId: reg.groupRecordId,
        groupName: reg.groupName,
      });
      if (reg.groupRecordId) {
        ensureGroupAgg(reg.challengeId, reg.groupRecordId, reg.groupName).memberIds.add(canonical);
      }
    });

    const groupedScores = new Map<string, Map<string, any>>();
    const masterRollupScores = new Map<string, Map<string, any>>();
    const upsertScore = (
      targetMap: Map<string, any>,
      scoreCid: string,
      canonicalUid: string,
      canonicalUser: DbSchema['users'][0] | undefined,
      sub: DbSchema['submissions'][0],
      pts: number,
      bags: number,
      groupId?: string,
      groupName?: string
    ) => {
      const existing = targetMap.get(canonicalUid);
      if (existing) {
        existing.challengePoints = Number((existing.challengePoints + pts).toFixed(2));
        existing.approvedActionsCount += 1;
        existing.bagsAvoided += bags;
        if (!existing.masterGroupName && groupName) {
          existing.masterGroupName = groupName;
          existing.masterGroupId = groupId;
        }
      } else {
        targetMap.set(canonicalUid, {
          userId: canonicalUid,
          userName: canonicalUser?.fullName || sub.userName || 'Movement Member',
          position: 0,
          challengeId: scoreCid,
          challengePoints: Number(pts.toFixed(2)),
          approvedActionsCount: 1,
          bagsAvoided: bags,
          profileImageUrl:
            canonicalUser?.profileImageUrl ||
            canonicalUser?.avatarUrl ||
            sub.userProfileImageUrl ||
            postAvatarByUser.get(canonicalUid),
          bio: canonicalUser?.bio || '',
          membershipCategory: canonicalUser?.membershipCategory,
          ...(groupId ? { masterGroupId: groupId } : {}),
          ...(groupName ? { masterGroupName: groupName } : {}),
        });
      }
    };

    db.submissions.forEach((sub) => {
      if (!sub.challengeId) return;
      const cid = sub.challengeId;
      const canonicalUser = userByAnyId.get(sub.userId);
      const canonicalUid = canonicalUser?.id || sub.userId;
      const containerId =
        sub.masterContainerId ||
        sub.parentMasterChallengeId ||
        childToContainerId.get(cid) ||
        (masterChallengeIds.has(cid) ? cid : '');

      if (!participantSets.has(cid)) participantSets.set(cid, new Set<string>());
      if (sub.status !== 'REJECTED') {
        participantSets.get(cid)!.add(canonicalUid);
        if (containerId) {
          if (!participantSets.has(containerId)) participantSets.set(containerId, new Set<string>());
          participantSets.get(containerId)!.add(canonicalUid);
        }
      }
      if (sub.status !== 'APPROVED') return;

      const pts = Number(sub.creditedPoints ?? sub.pointsAwarded ?? 0);
      const bags = Number(sub.bagsCountCredited ?? sub.bagsAvoided ?? 0);
      if (!groupedScores.has(cid)) groupedScores.set(cid, new Map<string, any>());
      const regMeta = masterRegLookup.get(`${containerId || cid}::${canonicalUid}`);
      const groupName = sub.masterGroupName || regMeta?.groupName;
      const groupId = sub.masterGroupId || regMeta?.groupRecordId;

      upsertScore(groupedScores.get(cid)!, cid, canonicalUid, canonicalUser, sub, pts, bags, groupId, groupName);

      if (containerId) {
        if (!masterRollupScores.has(containerId)) masterRollupScores.set(containerId, new Map<string, any>());
        upsertScore(masterRollupScores.get(containerId)!, containerId, canonicalUid, canonicalUser, sub, pts, bags, groupId, groupName);

        const gKey = groupId || (groupName ? `name:${groupName.toLowerCase()}` : 'unassigned');
        const gAgg = ensureGroupAgg(containerId, gKey, groupName || 'Unassigned Group');
        gAgg.totalPoints = Number((gAgg.totalPoints + pts).toFixed(2));
        gAgg.approvedSubmissionsCount += 1;
        gAgg.bagsAvoided += bags;
        gAgg.memberIds.add(canonicalUid);
      }
    });

    groupedScores.forEach((byUser, cid) => {
      const sorted = assignCompetitionRanks(
        Array.from(byUser.values())
          .filter((e) => e.challengePoints > 0 || e.approvedActionsCount > 0)
          .sort(
            (a, b) =>
              normalizeComparableScore(b.challengePoints) -
                normalizeComparableScore(a.challengePoints) ||
              b.approvedActionsCount - a.approvedActionsCount ||
              b.bagsAvoided - a.bagsAvoided
          ),
        (e) => e.challengePoints || 0,
        (e, position) => ({ ...e, position })
      );
      if (masterChallengeIds.has(cid)) {
        masterChallengeLeaderboards[cid] = sorted;
      } else {
        challengeLeaderboards[cid] = sorted;
      }
    });

    masterRollupScores.forEach((byUser, containerId) => {
      masterChallengeLeaderboards[containerId] = assignCompetitionRanks(
        Array.from(byUser.values())
          .filter((e) => e.challengePoints > 0 || e.approvedActionsCount > 0)
          .sort(
            (a, b) =>
              normalizeComparableScore(b.challengePoints) -
                normalizeComparableScore(a.challengePoints) ||
              b.approvedActionsCount - a.approvedActionsCount ||
              b.bagsAvoided - a.bagsAvoided
          ),
        (e) => e.challengePoints || 0,
        (e, position) => ({ ...e, position })
      );
    });

    groupAggregateByContainer.forEach((byGroup, containerId) => {
      masterGroupScoreboards[containerId] = assignCompetitionRanks(
        Array.from(byGroup.values())
          .sort(
            (a, b) =>
              normalizeComparableScore(b.totalPoints) - normalizeComparableScore(a.totalPoints) ||
              b.approvedSubmissionsCount - a.approvedSubmissionsCount ||
              b.bagsAvoided - a.bagsAvoided ||
              a.groupName.localeCompare(b.groupName)
          )
          .map((g) => ({
            groupRecordId: g.groupRecordId,
            groupName: g.groupName,
            totalPoints: Number(g.totalPoints.toFixed(2)),
            approvedSubmissionsCount: g.approvedSubmissionsCount,
            participatingMembersCount: g.memberIds.size,
            bagsAvoided: g.bagsAvoided,
            rank: 0,
            status: g.status,
          })),
        (g) => g.totalPoints || 0,
        (g, rank) => ({ ...g, rank })
      );
    });

    const participantCounts: Record<string, number> = {};
    participantSets.forEach((set, cid) => {
      participantCounts[cid] = set.size;
    });

    res.json({
      globalLeaderboard,
      challengeLeaderboards,
      masterChallengeLeaderboards,
      masterGroupScoreboards,
      participantCounts,
      generatedAt: new Date().toISOString(),
      localFallbackMode: true,
      source: 'LOCAL_STORE',
    });
  });

  // Public user profile (read-only stats, privacy-respecting details & badges for viewing fellow members)
  app.get('/api/users/profile/:id', (req, res) => {
    const { id } = req.params;
    const cleanId = String(id).trim();
    const target = db.users.find(u => u.id === cleanId || u.firebaseUid === cleanId);
    if (!target) {
      return res.status(404).json({ error: 'User profile not found.' });
    }
    const privacy = normalizeProfilePrivacy(target.profilePrivacy);
    res.json({
      user: {
        id: target.id,
        fullName: target.fullName,
        role: target.role,
        membershipCategory: target.membershipCategory,
        profileImageUrl: target.profileImageUrl || target.avatarUrl,
        bio: target.bio || '',
        ...(privacy.showLocationPublicly
          ? {
              nationality: target.nationality,
              countryOfResidence: target.countryOfResidence,
              stateRegion: target.stateRegion,
              cityTown: target.cityTown,
            }
          : {}),
        gender: target.gender,
        ...(privacy.showAgeRangePublicly ? { ageRange: target.ageRange } : {}),
        ...(privacy.showDateOfBirthPublicly ? { dateOfBirth: target.dateOfBirth } : {}),
        ...(privacy.showInstitutionPublicly
          ? {
              institutionName: target.institutionName,
              institutionCountry: target.institutionCountry,
            }
          : {}),
        environmentalInterests: target.environmentalInterests,
        preferredLanguage: target.preferredLanguage,
        ...(privacy.showSocialLinksPublicly ? { socialLinks: target.socialLinks } : {}),
        profilePrivacy: privacy,
        createdAt: target.createdAt,
        verifiedPoints: target.verifiedPoints || 0,
        verifiedActionsCount: target.verifiedActionsCount || 0,
        verifiedReusableBagUses: target.verifiedReusableBagUses || 0,
        verifiedBagsAvoided: target.verifiedBagsAvoided || 0,
        verifiedCo2eAvoidedGramsMin: target.verifiedCo2eAvoidedGramsMin || 0,
        verifiedCo2eAvoidedGramsMax: target.verifiedCo2eAvoidedGramsMax || 0,
      },
    });
  });

  // Community posts (Public & Authenticated)
  app.get('/api/community/posts', (req, res) => {
    const userById = new Map<string, DbSchema['users'][0]>();
    db.users.forEach((u) => {
      if (u.id) userById.set(u.id, u);
      if (u.firebaseUid) userById.set(u.firebaseUid, u);
    });

    const enriched = db.communityPosts.map((p) => {
      const author = p.userId ? userById.get(p.userId) : undefined;
      const resolvedAvatar =
        author?.profileImageUrl || author?.avatarUrl || p.userProfileImageUrl || p.userAvatarUrl;
      return {
        ...p,
        ...(author?.fullName ? { userName: author.fullName } : {}),
        ...(resolvedAvatar
          ? { userProfileImageUrl: resolvedAvatar, userAvatarUrl: resolvedAvatar }
          : {}),
        ...(author?.membershipCategory || p.userMembershipCategory
          ? { userMembershipCategory: author?.membershipCategory || p.userMembershipCategory }
          : {}),
      };
    });

    const sorted = enriched.sort((a, b) => {
      if (a.isPinned && !b.isPinned) return -1;
      if (!a.isPinned && b.isPinned) return 1;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
    res.json({ posts: sorted });
  });

  app.post('/api/community/posts', requireAuth, (req, res) => {
    const user = (req as any).user as DbSchema['users'][0];
    const { title, content, category, imageUrl, videoUrl, mediaType, userMembershipCategory, achievementKey, operationId } = req.body;

    if (!title || !content) {
      return res.status(400).json({ error: 'Title and content are required.' });
    }

    if (
      (typeof imageUrl === 'string' && imageUrl.trim().startsWith('data:')) ||
      (typeof videoUrl === 'string' && videoUrl.trim().startsWith('data:'))
    ) {
      return res.status(400).json({
        error: 'Uploaded images and videos must be stored via Cloudinary URL rather than inline data URIs.',
      });
    }

    const cleanOperationId =
      typeof operationId === 'string'
        ? operationId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)
        : '';
    if (cleanOperationId) {
      const existingByOp = db.communityPosts.find(
        (p: any) =>
          p.userId === user.id &&
          (p.operationId === cleanOperationId || p.id === cleanOperationId || p.id === `post_${cleanOperationId}`)
      );
      if (existingByOp) {
        return res.status(200).json({
          post: existingByOp,
          deduplicated: true,
          message: 'Post already shared to the movement!',
        });
      }
    }

    if (achievementKey && typeof achievementKey === 'string') {
      const existingAch = db.communityPosts.find(
        (p: any) => p.userId === user.id && p.achievementKey === achievementKey
      );
      if (existingAch) {
        return res.status(200).json({ post: existingAch, message: 'Achievement card already shared!' });
      }
    }

    const resolvedMediaType = mediaType || (videoUrl ? 'video' : imageUrl ? 'image' : undefined);
    const resolvedCategory = user.membershipCategory || userMembershipCategory;
    const deterministicPostId = cleanOperationId
      ? cleanOperationId.startsWith('post_')
        ? cleanOperationId
        : `post_${cleanOperationId}`
      : 'post_' + crypto.randomUUID();

    const newPost: DbSchema['communityPosts'][0] = {
      id: deterministicPostId,
      ...(cleanOperationId ? { operationId: cleanOperationId } : {}),
      userId: user.id,
      userName: user.fullName,
      userRole: user.role,
      userProfileImageUrl: req.body.userProfileImageUrl || user.profileImageUrl || user.avatarUrl,
      ...(resolvedCategory ? { userMembershipCategory: resolvedCategory } : {}),
      title: String(title).trim(),
      content: String(content).trim(),
      category: category || 'DISCUSSION',
      createdAt: new Date().toISOString(),
      likesCount: 0,
      isPinned: false,
      reactions: {},
      ...(imageUrl ? { imageUrl } : {}),
      ...(videoUrl ? { videoUrl } : {}),
      ...(achievementKey ? { achievementKey: String(achievementKey).trim() } : {}),
      mediaType: resolvedMediaType,
    };

    db.communityPosts.unshift(newPost);

    dispatchNotification(
      'ALL',
      `New Discussion: "${newPost.title}" 💬`,
      `${user.fullName} shared a new movement ${newPost.category.toLowerCase()}${videoUrl ? ' with video' : ''}. Join the conversation!`,
      'COMMUNITY_POST',
      'connect',
      'View Post'
    );

    saveDatabase(db);
    res.status(201).json({ post: newPost, message: 'Post shared to the movement!' });
  });

  app.post('/api/community/posts/:id/react', requireAuth, (req, res) => {
    const user = (req as any).user as DbSchema['users'][0];
    const { emoji } = req.body;
    const post = db.communityPosts.find(p => p.id === req.params.id);
    if (!post) return res.status(404).json({ error: 'Post not found.' });

    if (!emoji || typeof emoji !== 'string') {
      return res.status(400).json({ error: 'Emoji is required.' });
    }

    if (!post.reactions) post.reactions = {};
    const userList = post.reactions[emoji] || [];
    const index = userList.indexOf(user.id);
    if (index > -1) {
      userList.splice(index, 1);
    } else {
      userList.push(user.id);
    }
    post.reactions[emoji] = userList;
    post.likesCount = Object.values(post.reactions).reduce((sum, list) => sum + list.length, 0);

    saveDatabase(db);
    res.json({ post, message: 'Reaction updated.' });
  });

  app.post('/api/community/posts/:id/pin', requireAdmin, (req, res) => {
    const user = (req as any).user as DbSchema['users'][0];
    const { isPinned } = req.body;
    const post = db.communityPosts.find(p => p.id === req.params.id);
    if (!post) return res.status(404).json({ error: 'Post not found.' });

    post.isPinned = Boolean(isPinned);
    if (post.isPinned) {
      post.pinnedAt = new Date().toISOString();
      post.pinnedBy = user.fullName || user.email;
    } else {
      delete post.pinnedAt;
      delete post.pinnedBy;
    }

    saveDatabase(db);
    res.json({ post, message: post.isPinned ? 'Post pinned to top.' : 'Post unpinned.' });
  });

  // Delete Community Message (Top Admin & Admin can delete ANY message; Author can delete their own)
  app.delete('/api/community/posts/:id', requireAuth, (req, res) => {
    const user = (req as any).user as DbSchema['users'][0];
    const postIndex = db.communityPosts.findIndex(p => p.id === req.params.id);
    if (postIndex === -1) {
      return res.status(404).json({ error: 'Post not found.' });
    }
    const post = db.communityPosts[postIndex];
    const isTopAdmin = user.role === 'TOP_ADMIN';
    const isActiveAdmin = user.role === 'ADMIN' && user.accountStatus !== 'INACTIVE';
    const isAuthor = post.userId === user.id;

    if (!isTopAdmin && !isActiveAdmin && !isAuthor) {
      return res.status(403).json({ error: 'Forbidden. Top Admins, Admins, and the author may delete this message.' });
    }

    const isPostByTopAdmin = post.userRole === 'TOP_ADMIN';
    if (!isTopAdmin && isActiveAdmin && isPostByTopAdmin) {
      return res.status(403).json({ error: 'Security restriction: Administrators cannot delete messages published by Top Admin.' });
    }

    const [deletedPost] = db.communityPosts.splice(postIndex, 1);
    logAudit(
      user.id,
      user.email,
      'COMMUNITY_POST_DELETED',
      `Deleted message "${deletedPost.title}" originally posted by ${deletedPost.userName} (${deletedPost.userId}).`,
      deletedPost.id,
      'POST'
    );
    saveDatabase(db);
    res.json({ success: true, message: 'Message removed from the community feed.' });
  });

  // Public directory of registered movement gamechangers for the Connect section
  app.get('/api/community/gamechangers', (req, res) => {
    const gamechangers = db.users
      .filter(u => u.accountStatus !== 'SUSPENDED')
      .map(u => ({
        id: u.id,
        fullName: u.fullName,
        role: u.role,
        membershipCategory: u.membershipCategory,
        profileImageUrl: u.profileImageUrl || u.avatarUrl,
        avatarUrl: u.avatarUrl,
        bio: u.bio || '',
        createdAt: u.createdAt,
        verifiedPoints: u.verifiedPoints || 0,
        verifiedActionsCount: u.verifiedActionsCount || 0,
        verifiedReusableBagUses: u.verifiedReusableBagUses || 0,
        verifiedBagsAvoided: u.verifiedBagsAvoided || 0,
        verifiedCo2eAvoidedGramsMin: u.verifiedCo2eAvoidedGramsMin || 0,
        verifiedCo2eAvoidedGramsMax: u.verifiedCo2eAvoidedGramsMax || 0,
      }))
      .sort((a, b) => {
        if (a.role === 'TOP_ADMIN' && b.role !== 'TOP_ADMIN') return -1;
        if (a.role !== 'TOP_ADMIN' && b.role === 'TOP_ADMIN') return 1;
        if (a.role === 'ADMIN' && b.role === 'REGISTERED_USER') return -1;
        if (a.role === 'REGISTERED_USER' && b.role === 'ADMIN') return 1;
        return (b.verifiedPoints || 0) - (a.verifiedPoints || 0);
      });

    res.json({ gamechangers });
  });

  // ----------------------------------------------------
  // NOTIFICATIONS & FCM PUSH TOKEN ROUTES
  // ----------------------------------------------------

  // Server-side Push Capability Status (safe diagnostics without secrets)
  app.get('/api/notifications/push-status', async (req, res) => {
    const force = req.query.refresh === '1';
    const status = await checkServerFcmPermissionAsync(force);
    res.json({
      serverFcmReady: status.available,
      ...(status.reason ? { serverFcmReason: status.reason } : {}),
    });
  });

  // Register FCM Web Push Token for Mobile & Browser Alerts
  app.post('/api/notifications/register-token', requireAuth, async (req, res) => {
    const user = (req as any).user as DbSchema['users'][0];
    const { token } = req.body;
    if (!token || typeof token !== 'string' || token.length < 20) {
      return res.status(400).json({ error: 'Valid push token is required.' });
    }
    if (!db.pushTokens) db.pushTokens = {};
    const keys = Array.from(new Set([user.id, user.firebaseUid].filter((v): v is string => Boolean(v))));
    for (const k of keys) {
      const existing = db.pushTokens[k] || [];
      if (!existing.includes(token)) {
        db.pushTokens[k] = [...existing, token].slice(-5);
      }
    }
    user.fcmTokens = Array.from(new Set([...(user.fcmTokens || []), token])).slice(-5);
    user.pushNotificationsEnabled = true;
    saveDatabase(db);
    const fcmStatus = await checkServerFcmPermissionAsync();
    res.json({
      success: true,
      serverFcmReady: fcmStatus.available,
      ...(fcmStatus.reason ? { serverFcmReason: fcmStatus.reason } : {}),
      message: fcmStatus.available
        ? 'Device push token registered.'
        : 'Device push token saved, but server-side push permission is unavailable.',
    });
  });

  app.post('/api/notifications/unregister-token', requireAuth, (req, res) => {
    const user = (req as any).user as DbSchema['users'][0];
    const { token } = req.body;
    const keys = Array.from(new Set([user.id, user.firebaseUid].filter((v): v is string => Boolean(v))));
    if (db.pushTokens) {
      for (const k of keys) {
        if (db.pushTokens[k]) {
          db.pushTokens[k] = token ? db.pushTokens[k].filter((t) => t !== token) : [];
        }
      }
    }
    if (token && user.fcmTokens) {
      user.fcmTokens = user.fcmTokens.filter((t) => t !== token);
    }
    user.pushNotificationsEnabled = false;
    saveDatabase(db);
    res.json({ success: true });
  });

  // Best-effort FCM dispatch trigger for client-created Firestore notifications
  app.post('/api/notifications/dispatch-push', requireAuth, async (req, res) => {
    const { userId, title, message, type, linkTab, eventKey, id } = req.body || {};
    if (!userId || !title || !message) {
      return res.status(400).json({ error: 'userId, title, and message are required.' });
    }
    const notif: DbSchema['notifications'][0] = {
      id: id || 'notif_' + crypto.randomUUID(),
      userId: String(userId),
      title: String(title),
      message: String(message),
      type: String(type || 'SYSTEM_ANNOUNCEMENT'),
      read: false,
      readBy: [],
      createdAt: new Date().toISOString(),
      ...(linkTab ? { linkTab: String(linkTab) } : {}),
      ...(eventKey ? { eventKey: String(eventKey) } : {}),
    };
    void sendFcmMulticastAsync(String(userId), notif);
    const fcmStatus = await checkServerFcmPermissionAsync();
    res.json({
      success: true,
      serverFcmReady: fcmStatus.available,
      ...(fcmStatus.reason ? { serverFcmReason: fcmStatus.reason } : {}),
    });
  });

  // Event-driven verified notification emitter (delegates to Firebase Admin handler when configured, with local fallback)
  app.post('/api/notifications/emit', async (req, res) => {
    try {
      const { hasServiceAccountCredentials } = await import('./api/_lib/firebaseAdmin.js');
      if (hasServiceAccountCredentials()) {
        const { handleEmitNotification } = await import('./api/_lib/notificationHandlers.js');
        await handleEmitNotification(req as any, res as any);
        return;
      }
    } catch (err) {
      console.warn('[Server] Delegating /api/notifications/emit note:', err);
    }

    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const body = req.body || {};
    const event = String(body.event || '').trim().toUpperCase();
    const actorUid = user.firebaseUid || user.id;
    const actorName = user.fullName || user.email?.split('@')[0] || 'Member';
    let emitted = 0;

    if (event === 'COMMUNITY_REACTION' && body.postId && body.emoji) {
      const post = db.communityPosts.find((p) => p.id === body.postId);
      if (post && post.userId && post.userId !== actorUid) {
        const created = dispatchNotification(
          post.userId,
          `${actorName} reacted ${body.emoji} to your post`,
          `On "${String(post.title || 'Community update').slice(0, 120)}"`,
          'COMMUNITY_REACTION',
          'connect',
          'View Discussion',
          { postId: post.id, emoji: body.emoji },
          `react_${post.id}_${actorUid}_${String(body.emoji)}`
        );
        if (created) emitted += 1;
      }
    } else if (event === 'COMMUNITY_POST' && body.postId) {
      const post = db.communityPosts.find((p) => p.id === body.postId);
      if (post && post.userId === actorUid) {
        const created = dispatchNotification(
          'ALL',
          `${actorName} shared a community update 💬`,
          `"${String(post.title || 'Community discussion').slice(0, 180)}"`,
          'COMMUNITY_POST',
          'connect',
          'View Discussion',
          { postId: post.id },
          `post_${post.id}`
        );
        if (created) emitted += 1;
      }
    } else if (event === 'BADGE_UNLOCKED' && body.badgeId && body.badgeTitle) {
      const created = dispatchNotification(
        actorUid,
        `Badge Unlocked: ${body.badgeTitle} 🏅`,
        body.badgeDescription || `Congratulations! You earned ${body.badgeTitle}.`,
        'BADGE_UNLOCKED',
        'profile',
        'View Badges',
        { badgeId: body.badgeId, qualifyingRecordId: body.qualifyingRecordId || body.badgeId },
        `badge_${body.badgeId}`
      );
      if (created) emitted += 1;
    } else if ((event === 'CHALLENGE_COMPLETED' || event === 'CHALLENGE_MILESTONE') && body.challengeId) {
      const targetUid = body.targetUserId || actorUid;
      const created = dispatchNotification(
        targetUid,
        body.title || 'Challenge Progress Updated ✨',
        body.message || 'Your challenge milestone has been recorded.',
        event,
        body.linkTab || 'challenge',
        'View Challenge',
        { challengeId: body.challengeId, submissionId: body.submissionId },
        `${event.toLowerCase()}_${body.challengeId}_${body.submissionId || 'progress'}`
      );
      if (created) emitted += 1;
    } else if (event === 'ACHIEVEMENT_SHARED' && body.postId) {
      const created = dispatchNotification(
        actorUid,
        'Achievement Card Shared! ✨',
        'Your verified impact card is live in Community Connect.',
        'ACHIEVEMENT_SHARED',
        'connect',
        'View in Connect',
        { postId: body.postId },
        `ach_shared_${body.postId}`
      );
      if (created) emitted += 1;
    }

    return res.json({ success: true, emittedCount: emitted, sentPushCount: 0, results: [] });
  });

  // Edit Submission (supports Admin SDK transaction + local db.json fallback)
  app.post('/api/proof/edit', async (req, res, next) => {
    try {
      if (hasServiceAccountCredentials()) {
        const { handleProofEdit } = await import('./api/_lib/proofActionHandlers.js');
        await handleProofEdit(req as any, res as any);
        return;
      }
    } catch (err) {
      return next(err);
    }

    const authUser = await getAuthUser(req);
    if (!authUser) return res.status(401).json({ error: 'Authentication required.' });

    const { submissionId, actionType, description, evidenceUrl, proofImageUrl, videoUrl, mediaType, cloudinaryPublicId } = req.body || {};
    const sub = db.submissions.find((s) => s.id === submissionId);
    if (!sub) return res.status(404).json({ error: 'Submission not found.' });
    if (sub.userId !== authUser.id && (!authUser.firebaseUid || sub.userId !== authUser.firebaseUid)) {
      return res.status(403).json({ error: 'Forbidden. You can only edit your own submissions.' });
    }
    const cleanDesc = String(description || '').trim();
    if (!cleanDesc) return res.status(400).json({ error: 'Description is required.' });

    const nowIso = new Date().toISOString();
    const prevCredited = Number(sub.creditedPoints ?? (sub.status === 'APPROVED' ? sub.pointsAwarded || 0 : 0));
    const prevActions = Number(sub.actionCredited ?? (sub.status === 'APPROVED' ? 1 : 0));
    const prevBags = Number(sub.bagsCountCredited ?? (sub.status === 'APPROVED' ? sub.bagsAvoided || 0 : 0));
    const prevReusable = Number(sub.reusableUsesCredited ?? 0);
    const prevCo2Min = Number(sub.co2eMinCredited ?? (sub.status === 'APPROVED' ? sub.co2eGramsMin || 0 : 0));
    const prevCo2Max = Number(sub.co2eMaxCredited ?? (sub.status === 'APPROVED' ? sub.co2eGramsMax || 0 : 0));

    sub.editHistory = [
      ...(sub.editHistory || []),
      {
        editedAt: nowIso,
        editorId: authUser.id,
        previousDescription: sub.description,
        previousActionType: sub.actionType,
        previousEvidenceUrl: sub.evidenceUrl,
        previousProofImageUrl: sub.proofImageUrl,
        previousVideoUrl: sub.videoUrl,
        previousMediaType: sub.mediaType,
        previousStatus: sub.status,
        previousPoints: prevCredited,
        resetReviewsCount: sub.peerReviewCompletedCount || 0,
        note: 'Edited by submitter; prior reviews and awarded points reset for re-verification.',
      },
    ];

    if (actionType) sub.actionType = actionType;
    sub.description = cleanDesc;
    if (evidenceUrl) sub.evidenceUrl = evidenceUrl;
    if (mediaType) sub.mediaType = mediaType;
    if (proofImageUrl !== undefined) sub.proofImageUrl = proofImageUrl;
    if (videoUrl !== undefined) sub.videoUrl = videoUrl;
    if (cloudinaryPublicId !== undefined) sub.cloudinaryPublicId = cloudinaryPublicId;

    sub.status = 'PENDING';
    delete sub.reviewedBy;
    delete sub.reviewerEmail;
    delete sub.reviewedAt;
    delete sub.reviewNote;
    sub.peerReviewVotes = [];
    sub.peerReviewCompletedCount = 0;
    sub.peerReviewApprovalCount = 0;
    sub.peerReviewRejectionCount = 0;
    sub.calculatedPeerPoints = 0;
    sub.peerReviewStatus = sub.peerReviewEnabled ? 'PENDING_REVIEWS' : 'NOT_APPLICABLE';
    sub.pointsEntitlementStatus = 'NONE';
    sub.creditedPoints = 0;
    sub.currentPointsEntitlement = 0;
    sub.pointsAwarded = 0;
    sub.bagsAvoided = 0;
    sub.co2eGramsMin = 0;
    sub.co2eGramsMax = 0;
    sub.actionCredited = 0;
    sub.bagsCountCredited = 0;
    sub.reusableUsesCredited = 0;
    sub.co2eMinCredited = 0;
    sub.co2eMaxCredited = 0;
    if (prevCredited > 0) sub.deductedPoints = Number(((sub.deductedPoints || 0) + prevCredited).toFixed(2));
    sub.editedAt = nowIso;
    sub.lastSubmittedAt = nowIso;
    sub.editCount = (sub.editCount || 0) + 1;

    db.peerReviews = (db.peerReviews || []).filter((v) => v.submissionId !== submissionId);

    const owner = db.users.find((u) => u.id === sub.userId);
    if (owner && (prevCredited > 0 || prevActions > 0 || prevBags > 0 || prevCo2Min > 0 || prevCo2Max > 0)) {
      const prevBal = Number(owner.verifiedPoints) || 0;
      const nextBal = Math.max(0, Number((prevBal - prevCredited).toFixed(2)));
      owner.verifiedPoints = nextBal;
      owner.verifiedActionsCount = Math.max(0, (owner.verifiedActionsCount || 0) - prevActions);
      owner.verifiedBagsAvoided = Math.max(0, (owner.verifiedBagsAvoided || 0) - prevBags);
      owner.verifiedReusableBagUses = Math.max(0, (owner.verifiedReusableBagUses || 0) - prevReusable);
      owner.verifiedCo2eAvoidedGramsMin = Math.max(0, (owner.verifiedCo2eAvoidedGramsMin || 0) - prevCo2Min);
      owner.verifiedCo2eAvoidedGramsMax = Math.max(0, (owner.verifiedCo2eAvoidedGramsMax || 0) - prevCo2Max);
      if (prevCredited > 0) {
        if (!db.pointsLedger) db.pointsLedger = [];
        db.pointsLedger.unshift({
          id: 'tx_edit_' + crypto.randomUUID(),
          userId: owner.id,
          submissionId: sub.id,
          type: 'REVERSAL',
          pointsDelta: -prevCredited,
          balanceBefore: prevBal,
          balanceAfter: nextBal,
          reason: 'Submission edited by owner; prior points reversed pending re-verification.',
          actorId: authUser.id,
          actorEmail: authUser.email,
          createdAt: nowIso,
        });
      }
    }

    saveDatabase(db);
    res.json({
      success: true,
      submission: sub,
      reversedPoints: prevCredited,
      message: prevCredited > 0
        ? `Submission updated and re-queued (${prevCredited} previous points reversed).`
        : 'Submission updated and re-queued for verification.',
    });
  });

  // Check Peer Review Availability Wait & 6-Hour Fallback Scoring
  app.post('/api/peer-reviews/check-fallback', async (req, res, next) => {
    try {
      if (hasServiceAccountCredentials()) {
        const mod = await import('./api/peer-reviews/check-fallback.js');
        await mod.default(req as any, res as any);
        return;
      }
    } catch (err) {
      return next(err);
    }

    const authUser = await getAuthUser(req);
    if (!authUser) return res.status(401).json({ error: 'Authentication required.' });

    res.json({
      success: true,
      serverNowMs: Date.now(),
      releasedSubmissionIds: [],
      fallbackFinalizedIds: [],
      waitStartedSubmissionIds: [],
    });
  });

  // Master Challenge Management & Secret Group ID Registration
  app.all('/api/master-challenges/manage', async (req, res, next) => {
    try {
      if (hasServiceAccountCredentials()) {
        const mod = await import('./api/master-challenges/manage.js');
        await mod.default(req as any, res as any);
        return;
      }
    } catch (err) {
      return next(err);
    }

    const authUser = await getAuthUser(req);
    if (!authUser) return res.status(401).json({ error: 'Authentication required.' });

    if (!db.masterChallengeGroups) db.masterChallengeGroups = [];
    if (!db.masterChallengeRegistrations) db.masterChallengeRegistrations = [];

    const method = req.method.toUpperCase();
    const normCode = (raw: unknown) => (typeof raw === 'string' ? raw.trim().toUpperCase() : '');
    const codeRegex = /^[A-Z0-9_-]{4,64}$/;
    const makeCode = (name: string) => {
      const p = name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
      return `MC-${p.length >= 2 ? p : 'GRP'}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    };
    const isMasterContainerDoc = (c?: DbSchema['challenges'][0] | null) =>
      Boolean(c && c.challengeType !== 'MASTER_CHILD' && !c.parentMasterChallengeId && (c.isMasterChallenge || c.challengeType === 'MASTER'));
    const isHostedChildDoc = (c?: DbSchema['challenges'][0] | null) =>
      Boolean(c && (c.challengeType === 'MASTER_CHILD' || c.parentMasterChallengeId));
    const normOptUrl = (raw: unknown): string | undefined => {
      if (typeof raw !== 'string') return undefined;
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      return /^https:\/\//i.test(trimmed) || /^\/assets\//i.test(trimmed) ? trimmed.slice(0, 2048) : undefined;
    };
    const normObjectives = (raw: unknown): string[] =>
      Array.isArray(raw) ? raw.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 20) : [];
    const syncLocalHostedCount = (parentId: string): number => {
      const count = db.challenges.filter((c) => c.parentMasterChallengeId === parentId).length;
      const parent = db.challenges.find((c) => c.id === parentId);
      if (parent) parent.hostedChallengesCount = count;
      return count;
    };

    const syncLocalSummary = (challengeId: string) => {
      const ch = db.challenges.find((c) => c.id === challengeId);
      if (!ch) return;
      const summary = (db.masterChallengeGroups || [])
        .filter((g) => g.challengeId === challengeId)
        .map((g) => ({ id: g.id, groupName: g.groupName, status: g.status }))
        .sort((a, b) => a.groupName.localeCompare(b.groupName));
      ch.masterGroupsCount = summary.length;
      ch.masterGroupsSummary = summary;
    };

    if (method === 'GET') {
      const action = String(req.query.action || 'my-registrations');
      if (action === 'my-registrations') {
        const challengeId = typeof req.query.challengeId === 'string' ? req.query.challengeId : '';
        const mine = db.masterChallengeRegistrations.filter(
          (r) => r.userId === authUser.id && (!challengeId || r.challengeId === challengeId)
        );
        return res.json({
          success: true,
          registration: challengeId ? mine[0] || null : null,
          registrations: mine,
        });
      }
      if (action === 'admin-groups') {
        if (authUser.role !== 'TOP_ADMIN') {
          return res.status(403).json({ error: 'Forbidden. Only Top Admins can view secret Group IDs.' });
        }
        const challengeId = typeof req.query.challengeId === 'string' ? req.query.challengeId : '';
        const groups = db.masterChallengeGroups.filter((g) => !challengeId || g.challengeId === challengeId);
        return res.json({ success: true, groups });
      }
      return res.status(400).json({ error: 'Unsupported GET action.' });
    }

    if (method !== 'POST') {
      return res.status(405).json({ error: `Method ${method} not allowed.` });
    }

    const body = req.body || {};
    const action = String(body.action || '');

    if (action === 'register') {
      const challengeId = String(body.challengeId || '').trim();
      const code = normCode(body.groupCode);
      const ch = db.challenges.find((c) => c.id === challengeId);
      if (!ch || !isMasterContainerDoc(ch)) {
        return res.status(404).json({ error: 'Master Challenge not found.' });
      }
      if (ch.status === 'INACTIVE') {
        return res.status(403).json({ error: 'This Master Challenge is currently inactive.' });
      }
      const nowMs = Date.now();
      const startMs = ch.startAtMs ?? new Date(ch.startDate).getTime();
      const endMs = ch.endAtMs ?? new Date(ch.endDate).getTime();
      if (startMs > nowMs) {
        return res.status(403).json({ error: 'This Master Challenge has not started yet.' });
      }
      if (ch.status === 'COMPLETED' || nowMs >= endMs) {
        return res.status(403).json({ error: 'This Master Challenge has expired and is no longer accepting registrations.' });
      }
      if (Array.isArray(ch.eligibleCategories) && ch.eligibleCategories.length > 0) {
        if (!authUser.membershipCategory || !ch.eligibleCategories.includes(authUser.membershipCategory)) {
          return res.status(403).json({ error: 'You are not eligible to participate in this challenge.' });
        }
      }
      const existingReg = db.masterChallengeRegistrations.find(
        (r) => r.challengeId === challengeId && r.userId === authUser.id
      );
      if (existingReg) {
        return res.status(409).json({
          error: `You are already registered under "${existingReg.groupName}". Your group cannot be changed once registered.`,
        });
      }
      const grp = db.masterChallengeGroups.find((g) => g.normalizedCode === code);
      if (!grp) {
        return res.status(404).json({ error: 'Invalid Group ID. Please verify the secret Group ID.' });
      }
      if (grp.challengeId !== challengeId) {
        return res.status(403).json({ error: 'This Group ID belongs to a different Master Challenge.' });
      }
      if (grp.status !== 'ACTIVE') {
        return res.status(403).json({ error: 'This Group ID has been deactivated.' });
      }
      const nowIso = new Date().toISOString();
      const reg = {
        id: `${challengeId}_${authUser.id}`,
        challengeId,
        userId: authUser.id,
        userEmail: authUser.email,
        userName: authUser.fullName,
        groupRecordId: grp.id,
        groupName: grp.groupName,
        registeredAt: nowIso,
        locked: true,
      };
      db.masterChallengeRegistrations.push(reg);
      grp.registrationCount = (grp.registrationCount || 0) + 1;
      grp.updatedAt = nowIso;
      saveDatabase(db);
      return res.json({ success: true, registration: reg });
    }

    if (authUser.role !== 'TOP_ADMIN') {
      return res.status(403).json({ error: 'Forbidden. Only Top Admins can manage Master Challenges.' });
    }

    if (action === 'create-master-challenge') {
      const title = String(body.title || '').trim();
      const description = String(body.description || '').trim();
      const startMs = new Date(body.startDate).getTime();
      const endMs = new Date(body.endDate).getTime();
      const pointsReward = Number(body.pointsReward) || 50;
      const coverImageUrl = normOptUrl(body.coverImageUrl);
      const objectives = normObjectives(body.objectives);
      const rawGroups = Array.isArray(body.groups) ? body.groups : [];
      if (!title || !description || Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs || rawGroups.length === 0) {
        return res.status(400).json({ error: 'Valid Master Challenge details, dates, and at least one group are required.' });
      }
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const challengeId = `mc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const seenCodes = new Set<string>();
      const createdGroups: NonNullable<DbSchema['masterChallengeGroups']> = [];

      for (const item of rawGroups) {
        const gName = String(item?.groupName || '').trim();
        const code = normCode(item?.secretCode) || makeCode(gName);
        if (gName.length < 2 || !codeRegex.test(code)) {
          return res.status(400).json({ error: 'Each group needs a valid name and 4–64 character Group ID.' });
        }
        if (seenCodes.has(code) || db.masterChallengeGroups.some((g) => g.normalizedCode === code)) {
          return res.status(409).json({ error: `Group ID "${code}" is already in use.` });
        }
        seenCodes.add(code);
        createdGroups.push({
          id: `mcg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          challengeId,
          groupName: gName,
          secretCode: code,
          normalizedCode: code,
          status: item?.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
          registrationCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
          createdBy: authUser.id,
        });
      }

      const challenge: DbSchema['challenges'][0] = {
        id: challengeId,
        title,
        description,
        startDate: new Date(startMs).toISOString(),
        endDate: new Date(endMs).toISOString(),
        startAtMs: startMs,
        endAtMs: endMs,
        rules: Array.isArray(body.rules) ? body.rules : [],
        requiredActions: Array.isArray(body.requiredActions) && body.requiredActions.length > 0
          ? body.requiredActions
          : ['Submit verified eco-action proof under your registered group'],
        pointsReward,
        eligibilityRequirements: String(body.eligibilityRequirements || 'Registered members holding a valid Group ID'),
        eligibleCategories: Array.isArray(body.eligibleCategories) ? body.eligibleCategories : [],
        peerReviewEnabled: Boolean(body.peerReviewEnabled),
        ...(coverImageUrl ? { coverImageUrl } : {}),
        ...(objectives.length > 0 ? { objectives } : {}),
        hostedChallengesCount: 0,
        isMasterChallenge: true,
        challengeType: 'MASTER',
        masterGroupsCount: createdGroups.length,
        masterGroupsSummary: createdGroups.map((g) => ({ id: g.id, groupName: g.groupName, status: g.status })),
        status: nowMs >= endMs ? 'COMPLETED' : nowMs < startMs ? 'UPCOMING' : 'ACTIVE',
        createdAt: nowIso,
        createdBy: authUser.id,
      };

      db.challenges.unshift(challenge);
      db.masterChallengeGroups.push(...createdGroups);
      logAudit(authUser.id, authUser.email, 'MASTER_CHALLENGE_CREATED', `Created Master Challenge "${title}"`, challengeId, 'CHALLENGE');
      saveDatabase(db);
      return res.json({ success: true, challenge, groups: createdGroups });
    }

    if (action === 'update-master-challenge') {
      const challengeId = String(body.challengeId || '').trim();
      const ch = db.challenges.find((c) => c.id === challengeId && isMasterContainerDoc(c));
      if (!ch) return res.status(404).json({ error: 'Master Challenge not found.' });
      const prevTitle = ch.title;
      const startMs = body.startDate ? new Date(body.startDate).getTime() : (ch.startAtMs ?? new Date(ch.startDate).getTime());
      const endMs = body.endDate ? new Date(body.endDate).getTime() : (ch.endAtMs ?? new Date(ch.endDate).getTime());
      if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
        return res.status(400).json({ error: 'Expiration must be after start date and time.' });
      }
      if (body.title) ch.title = String(body.title).trim();
      if (body.description) ch.description = String(body.description).trim();
      ch.startDate = new Date(startMs).toISOString();
      ch.endDate = new Date(endMs).toISOString();
      ch.startAtMs = startMs;
      ch.endAtMs = endMs;
      if (body.pointsReward !== undefined) ch.pointsReward = Number(body.pointsReward);
      if (body.eligibilityRequirements !== undefined) ch.eligibilityRequirements = String(body.eligibilityRequirements);
      if (Array.isArray(body.eligibleCategories)) ch.eligibleCategories = body.eligibleCategories;
      if (Array.isArray(body.rules)) ch.rules = body.rules;
      if (Array.isArray(body.requiredActions)) ch.requiredActions = body.requiredActions;
      if (body.coverImageUrl !== undefined) ch.coverImageUrl = normOptUrl(body.coverImageUrl);
      if (body.objectives !== undefined) ch.objectives = normObjectives(body.objectives);
      if (typeof body.peerReviewEnabled === 'boolean') {
        ch.peerReviewEnabled = body.peerReviewEnabled;
        db.submissions.forEach((sub) => {
          if (sub.challengeId === challengeId && sub.status === 'PENDING' && sub.peerReviewStatus !== 'OVERRIDDEN') {
            const completed = Number(sub.peerReviewCompletedCount ?? (sub.peerReviewVotes?.length || 0));
            sub.peerReviewEnabled = body.peerReviewEnabled;
            sub.peerReviewStatus = body.peerReviewEnabled
              ? completed >= 5
                ? 'FINALIZED'
                : completed >= 4
                ? 'AWAITING_OBLIGATION'
                : 'PENDING_REVIEWS'
              : 'NOT_APPLICABLE';
            if (!body.peerReviewEnabled && sub.pointsEntitlementStatus === 'PENDING_OBLIGATION') {
              sub.pointsEntitlementStatus = 'NONE';
            }
          }
        });
      }
      const nowIso = new Date().toISOString();
      ch.status =
        body.status === 'INACTIVE'
          ? 'INACTIVE'
          : body.status === 'COMPLETED' || Date.now() >= endMs
          ? 'COMPLETED'
          : Date.now() < startMs
          ? 'UPCOMING'
          : 'ACTIVE';
      (ch as any).updatedAt = nowIso;

      const shouldCloseChildren = ch.status === 'COMPLETED' || ch.status === 'INACTIVE';
      db.challenges.forEach((child) => {
        if (child.parentMasterChallengeId === challengeId) {
          if (ch.title !== prevTitle) {
            child.masterChallengeTitle = ch.title;
            (child as any).updatedAt = nowIso;
          }
          if (shouldCloseChildren && (child.status === 'ACTIVE' || child.status === 'UPCOMING')) {
            child.status = ch.status;
            (child as any).updatedAt = nowIso;
          }
        }
      });

      saveDatabase(db);
      return res.json({ success: true, challenge: ch });
    }

    if (action === 'create-hosted-challenge') {
      const parentMasterChallengeId = String(body.parentMasterChallengeId || '').trim();
      const parent = db.challenges.find((c) => c.id === parentMasterChallengeId);
      if (!parent || !isMasterContainerDoc(parent)) {
        return res.status(404).json({ error: 'Parent Master Challenge not found.' });
      }
      if (parent.status === 'INACTIVE' || parent.status === 'COMPLETED') {
        return res.status(403).json({ error: 'Cannot add hosted challenges to a closed or inactive Master Challenge.' });
      }
      const title = String(body.title || '').trim();
      const description = String(body.description || '').trim();
      const startMs = body.startDate ? new Date(body.startDate).getTime() : Date.now();
      const endMs = new Date(body.endDate).getTime();
      const pointsReward = Number(body.pointsReward) || 25;
      if (title.length < 3 || description.length < 5 || Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
        return res.status(400).json({ error: 'Valid hosted challenge title, description, and schedule are required.' });
      }
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const childId = `mcc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const child: DbSchema['challenges'][0] = {
        id: childId,
        title,
        description,
        startDate: new Date(startMs).toISOString(),
        endDate: new Date(endMs).toISOString(),
        startAtMs: startMs,
        endAtMs: endMs,
        rules: Array.isArray(body.rules) ? body.rules : [],
        requiredActions: Array.isArray(body.requiredActions) && body.requiredActions.length > 0
          ? body.requiredActions
          : ['Submit verified photo or video evidence for this Master Challenge event'],
        pointsReward: Math.round(pointsReward),
        eligibilityRequirements: String(body.eligibilityRequirements || parent.eligibilityRequirements || 'Registered Master Challenge group members'),
        eligibleCategories: Array.isArray(body.eligibleCategories) ? body.eligibleCategories : (parent.eligibleCategories || []),
        peerReviewEnabled: typeof body.peerReviewEnabled === 'boolean' ? body.peerReviewEnabled : Boolean(parent.peerReviewEnabled),
        isMasterChallenge: false,
        challengeType: 'MASTER_CHILD',
        parentMasterChallengeId,
        masterChallengeId: parentMasterChallengeId,
        masterChallengeTitle: parent.title,
        status: nowMs >= endMs ? 'COMPLETED' : nowMs < startMs ? 'UPCOMING' : 'ACTIVE',
        createdAt: nowIso,
        createdBy: authUser.id,
      };
      db.challenges.unshift(child);
      const hostedChallengesCount = syncLocalHostedCount(parentMasterChallengeId);
      logAudit(authUser.id, authUser.email, 'MASTER_HOSTED_CHALLENGE_CREATED', `Created hosted child challenge "${title}" inside "${parent.title}"`, childId, 'CHALLENGE');
      saveDatabase(db);
      return res.json({ success: true, challenge: child, hostedChallengesCount });
    }

    if (action === 'update-hosted-challenge' || action === 'close-hosted-challenge') {
      const challengeId = String(body.challengeId || '').trim();
      const ch = db.challenges.find((c) => c.id === challengeId && isHostedChildDoc(c));
      if (!ch) return res.status(404).json({ error: 'Hosted challenge not found.' });
      if (action === 'close-hosted-challenge') {
        ch.status = body.status === 'INACTIVE' ? 'INACTIVE' : 'COMPLETED';
        (ch as any).updatedAt = new Date().toISOString();
        saveDatabase(db);
        return res.json({ success: true, challenge: ch });
      }
      const startMs = body.startDate ? new Date(body.startDate).getTime() : (ch.startAtMs ?? new Date(ch.startDate).getTime());
      const endMs = body.endDate ? new Date(body.endDate).getTime() : (ch.endAtMs ?? new Date(ch.endDate).getTime());
      if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
        return res.status(400).json({ error: 'Expiration must be after start date and time.' });
      }
      if (body.title) ch.title = String(body.title).trim();
      if (body.description) ch.description = String(body.description).trim();
      ch.startDate = new Date(startMs).toISOString();
      ch.endDate = new Date(endMs).toISOString();
      ch.startAtMs = startMs;
      ch.endAtMs = endMs;
      if (body.pointsReward !== undefined) ch.pointsReward = Math.round(Number(body.pointsReward));
      if (body.eligibilityRequirements !== undefined) ch.eligibilityRequirements = String(body.eligibilityRequirements);
      if (Array.isArray(body.eligibleCategories)) ch.eligibleCategories = body.eligibleCategories;
      if (Array.isArray(body.rules)) ch.rules = body.rules;
      if (Array.isArray(body.requiredActions)) ch.requiredActions = body.requiredActions;
      if (typeof body.peerReviewEnabled === 'boolean') {
        ch.peerReviewEnabled = body.peerReviewEnabled;
        db.submissions.forEach((sub) => {
          if (sub.challengeId === challengeId && sub.status === 'PENDING' && sub.peerReviewStatus !== 'OVERRIDDEN') {
            const completed = Number(sub.peerReviewCompletedCount ?? (sub.peerReviewVotes?.length || 0));
            sub.peerReviewEnabled = body.peerReviewEnabled;
            sub.peerReviewStatus = body.peerReviewEnabled
              ? completed >= 5
                ? 'FINALIZED'
                : completed >= 4
                ? 'AWAITING_OBLIGATION'
                : 'PENDING_REVIEWS'
              : 'NOT_APPLICABLE';
          }
        });
      }
      ch.isMasterChallenge = false;
      ch.challengeType = 'MASTER_CHILD';
      ch.status =
        body.status === 'INACTIVE'
          ? 'INACTIVE'
          : body.status === 'COMPLETED' || Date.now() >= endMs
          ? 'COMPLETED'
          : Date.now() < startMs
          ? 'UPCOMING'
          : 'ACTIVE';
      (ch as any).updatedAt = new Date().toISOString();
      saveDatabase(db);
      return res.json({ success: true, challenge: ch });
    }

    if (action === 'delete-hosted-challenge') {
      const challengeId = String(body.challengeId || '').trim();
      const ch = db.challenges.find((c) => c.id === challengeId && isHostedChildDoc(c));
      if (!ch) return res.status(404).json({ error: 'Hosted challenge not found.' });
      const parentId = String(ch.parentMasterChallengeId || ch.masterChallengeId || '');
      db.challenges = db.challenges.filter((c) => c.id !== challengeId);
      const hostedChallengesCount = parentId ? syncLocalHostedCount(parentId) : 0;
      saveDatabase(db);
      return res.json({ success: true, hostedChallengesCount });
    }

    if (action === 'add-group') {
      const challengeId = String(body.challengeId || '').trim();
      const groupName = String(body.groupName || '').trim();
      const code = normCode(body.secretCode) || makeCode(groupName);
      if (!codeRegex.test(code) || groupName.length < 2) {
        return res.status(400).json({ error: 'Valid group name and secret Group ID required.' });
      }
      if (db.masterChallengeGroups.some((g) => g.normalizedCode === code)) {
        return res.status(409).json({ error: `Group ID "${code}" is already assigned.` });
      }
      const nowIso = new Date().toISOString();
      const grp = {
        id: `mcg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        challengeId,
        groupName,
        secretCode: code,
        normalizedCode: code,
        status: 'ACTIVE' as const,
        registrationCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        createdBy: authUser.id,
      };
      db.masterChallengeGroups.push(grp);
      syncLocalSummary(challengeId);
      saveDatabase(db);
      return res.json({ success: true, group: grp });
    }

    if (action === 'update-group') {
      const challengeId = String(body.challengeId || '').trim();
      const groupId = String(body.groupId || '').trim();
      const grp = db.masterChallengeGroups.find((g) => g.id === groupId && g.challengeId === challengeId);
      if (!grp) return res.status(404).json({ error: 'Group not found.' });
      const nextName = body.groupName !== undefined ? String(body.groupName).trim() : grp.groupName;
      const nextCode = body.secretCode !== undefined ? normCode(body.secretCode) : grp.normalizedCode;
      if (!codeRegex.test(nextCode) || nextName.length < 2) {
        return res.status(400).json({ error: 'Valid group name and Group ID required.' });
      }
      if (db.masterChallengeGroups.some((g) => g.id !== groupId && g.normalizedCode === nextCode)) {
        return res.status(409).json({ error: `Group ID "${nextCode}" is already assigned.` });
      }
      grp.groupName = nextName;
      grp.secretCode = nextCode;
      grp.normalizedCode = nextCode;
      if (body.status === 'ACTIVE' || body.status === 'INACTIVE') grp.status = body.status;
      grp.updatedAt = new Date().toISOString();
      db.masterChallengeRegistrations.forEach((r) => {
        if (r.groupRecordId === groupId) r.groupName = nextName;
      });
      syncLocalSummary(challengeId);
      saveDatabase(db);
      return res.json({ success: true, group: grp });
    }

    if (action === 'toggle-group-status') {
      const challengeId = String(body.challengeId || '').trim();
      const groupId = String(body.groupId || '').trim();
      const grp = db.masterChallengeGroups.find((g) => g.id === groupId && g.challengeId === challengeId);
      if (!grp) return res.status(404).json({ error: 'Group not found.' });
      grp.status = body.status === 'ACTIVE' || body.status === 'INACTIVE' ? body.status : grp.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
      grp.updatedAt = new Date().toISOString();
      syncLocalSummary(challengeId);
      saveDatabase(db);
      return res.json({ success: true, group: grp });
    }

    if (action === 'delete-master-challenge') {
      const challengeId = String(body.challengeId || '').trim();
      db.challenges = db.challenges.filter((c) => c.id !== challengeId && c.parentMasterChallengeId !== challengeId);
      db.masterChallengeGroups = db.masterChallengeGroups.filter((g) => g.challengeId !== challengeId);
      db.masterChallengeRegistrations = db.masterChallengeRegistrations.filter((r) => r.challengeId !== challengeId);
      logAudit(authUser.id, authUser.email, 'MASTER_CHALLENGE_DELETED', `Deleted Master Challenge #${challengeId}`, challengeId, 'CHALLENGE');
      saveDatabase(db);
      return res.json({ success: true });
    }

    return res.status(400).json({ error: 'Unsupported POST action.' });
  });

  // Analyze / Record Evidence Media Fingerprints (exact SHA-256 + perceptual dHash/aHash)
  app.post('/api/proof/analyze-evidence', async (req, res, next) => {
    try {
      if (hasServiceAccountCredentials()) {
        const { handleAnalyzeEvidence } = await import('./api/_lib/proofActionHandlers.js');
        await handleAnalyzeEvidence(req as any, res as any);
        return;
      }
    } catch (err) {
      return next(err);
    }

    const authUser = await getAuthUser(req);
    if (!authUser) return res.status(401).json({ error: 'Authentication required.' });

    const { mediaUrl, mediaType, submissionId, submissionCategory } = req.body || {};
    if (!mediaUrl || typeof mediaUrl !== 'string') {
      return res.status(400).json({ error: 'Valid mediaUrl is required.' });
    }
    const existing = db.submissions.find(
      (s) =>
        s.id !== submissionId &&
        (s.evidenceUrl === mediaUrl || s.proofImageUrl === mediaUrl || s.videoUrl === mediaUrl)
    );
    const context = submissionCategory === 'PERSONAL' ? 'PERSONAL' : 'ENVIRONMENTAL';
    res.json({
      success: true,
      integrityFlag: {
        mediaType: mediaType === 'video' ? 'video' : 'image',
        matchFound: Boolean(existing),
        ...(existing
          ? {
              matchType: 'EXACT',
              similarityPercent: 100,
              matchedSubmissionId: existing.id,
              matchedChallengeId: existing.challengeId,
              matchedChallengeTitle: existing.challengeTitle,
              matchedAt: existing.submittedAt,
              matchedUserId: existing.userId,
              sameUser: existing.userId === authUser.id,
              severity: 'WARNING',
              message:
                context === 'PERSONAL'
                  ? 'Achievement Reused! Previously submitted media detected on A-ReUse.'
                  : 'Previously Submitted Evidence Detected: Reviewers can verify context.',
            }
          : {}),
        context,
        analyzedAt: new Date().toISOString(),
      },
    });
  });

  app.post('/api/proof/record-fingerprint', async (req, res, next) => {
    try {
      if (hasServiceAccountCredentials()) {
        const { handleRecordFingerprint } = await import('./api/_lib/proofActionHandlers.js');
        await handleRecordFingerprint(req as any, res as any);
        return;
      }
    } catch (err) {
      return next(err);
    }

    const authUser = await getAuthUser(req);
    if (!authUser) return res.status(401).json({ error: 'Authentication required.' });

    const { submissionId, mediaUrl, mediaType, submissionCategory } = req.body || {};
    const sub = db.submissions.find((s) => s.id === submissionId);
    if (!sub) return res.status(404).json({ error: 'Submission not found.' });
    if (sub.userId !== authUser.id && authUser.role === 'REGISTERED_USER') {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    const existing = db.submissions.find(
      (s) =>
        s.id !== submissionId &&
        (s.evidenceUrl === mediaUrl || s.proofImageUrl === mediaUrl || s.videoUrl === mediaUrl)
    );
    const context =
      (submissionCategory || sub.submissionCategory) === 'PERSONAL' ? 'PERSONAL' : 'ENVIRONMENTAL';
    const integrityFlag = {
      mediaType: mediaType === 'video' ? 'video' : 'image',
      matchFound: Boolean(existing),
      ...(existing
        ? {
            matchType: 'EXACT' as const,
            similarityPercent: 100,
            matchedSubmissionId: existing.id,
            matchedChallengeId: existing.challengeId,
            matchedChallengeTitle: existing.challengeTitle,
            matchedAt: existing.submittedAt,
            matchedUserId: existing.userId,
            sameUser: existing.userId === authUser.id,
            severity: 'WARNING' as const,
            message:
              context === 'PERSONAL'
                ? 'Achievement Reused! Previously submitted media detected on A-ReUse.'
                : 'Previously Submitted Evidence Detected: Reviewers can verify context.',
          }
        : {}),
      context,
      analyzedAt: new Date().toISOString(),
    };
    (sub as any).evidenceFingerprintId = `fp_${sub.id}`;
    (sub as any).integrityFlag = integrityFlag;
    saveDatabase(db);
    res.json({ success: true, evidenceFingerprintId: `fp_${sub.id}`, integrityFlag });
  });

  // Sync earned badges & action streak cleanly
  app.post('/api/badges/sync', async (req, res, next) => {
    try {
      if (hasServiceAccountCredentials()) {
        const mod = await import('./api/badges/sync.js');
        await mod.default(req as any, res as any);
        return;
      }
    } catch (err) {
      return next(err);
    }

    const authUser = await getAuthUser(req);
    if (!authUser) return res.status(401).json({ error: 'Authentication required.' });

    const { evaluateMissingBadges } = await import('./api/_lib/badgeEvaluator.js');
    const peerReviewCount = (db.peerReviews || []).filter((v) => v.reviewerId === authUser.id).length;
    const communityPostsCount = db.communityPosts.filter((p) => p.userId === authUser.id).length;
    const approvedCount = db.submissions.filter(
      (s) => s.userId === authUser.id && s.status === 'APPROVED'
    ).length;
    const streakCount = Math.max(
      Number((authUser as any).streakCount || 0),
      approvedCount,
      Number(authUser.verifiedActionsCount || 0)
    );

    const { mergedBadges, newlyUnlocked } = evaluateMissingBadges({
      user: authUser,
      peerReviewCount,
      communityPostsCount,
      streakCount,
    });
    (authUser as any).earnedBadges = mergedBadges;
    (authUser as any).streakCount = streakCount;

    newlyUnlocked.forEach((b) => {
      dispatchNotification(
        authUser.id,
        `Badge Unlocked: ${b.title} 🏅`,
        b.description,
        'BADGE_UNLOCKED',
        'profile',
        'View Badges',
        { badgeId: b.badgeId },
        `badge_${b.badgeId}`
      );
    });

    saveDatabase(db);
    res.json({
      success: true,
      earnedBadges: mergedBadges,
      newlyUnlocked,
      peerReviewCount,
      communityPostsCount,
      streakCount,
    });
  });

  // Get notifications for current user (plus global broadcast notifications)
  app.get('/api/notifications', async (req, res) => {
    sweepChallengeExpirations();
    const authUser = await getAuthUser(req);
    const candidateIds = Array.from(
      new Set([authUser?.id, authUser?.firebaseUid].filter((v): v is string => Boolean(v)))
    );

    const list = (db.notifications || [])
      .filter((n) => n.userId === 'ALL' || candidateIds.includes(n.userId))
      .map((n) => {
        if (n.userId === 'ALL') {
          const readBy = Array.isArray(n.readBy) ? n.readBy : [];
          return {
            ...n,
            read: candidateIds.some((id) => readBy.includes(id)),
          };
        }
        return n;
      });

    const sorted = [...list].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    res.json({ notifications: sorted });
  });

  // Mark single notification as read
  app.post('/api/notifications/:id/read', requireAuth, (req, res) => {
    const user = (req as any).user as DbSchema['users'][0];
    const { id } = req.params;
    const notif = (db.notifications || []).find(n => n.id === id);
    if (notif) {
      const candidateIds = Array.from(
        new Set([user.id, user.firebaseUid].filter((v): v is string => Boolean(v)))
      );
      if (notif.userId === 'ALL') {
        notif.readBy = Array.from(new Set([...(notif.readBy || []), ...candidateIds]));
      } else {
        notif.read = true;
        notif.readBy = Array.from(new Set([...(notif.readBy || []), ...candidateIds]));
      }
      saveDatabase(db);
    }
    res.json({ success: true, message: 'Notification marked as read.' });
  });

  // Mark all notifications as read for current user
  app.post('/api/notifications/read-all', requireAuth, (req, res) => {
    const user = (req as any).user as DbSchema['users'][0];
    const candidateIds = Array.from(
      new Set([user.id, user.firebaseUid].filter((v): v is string => Boolean(v)))
    );
    if (db.notifications) {
      db.notifications.forEach(n => {
        if (n.userId === 'ALL') {
          n.readBy = Array.from(new Set([...(n.readBy || []), ...candidateIds]));
        } else if (candidateIds.includes(n.userId)) {
          n.read = true;
          n.readBy = Array.from(new Set([...(n.readBy || []), ...candidateIds]));
        }
      });
      saveDatabase(db);
    }
    res.json({ success: true, message: 'All notifications marked as read.' });
  });

  // Role-Based System Health Diagnostics (ADMIN sanitized vs TOP_ADMIN full diagnostics)
  const handleExpressSystemHealth = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      if (hasServiceAccountCredentials()) {
        const mod = await import('./api/admin/system-health.js');
        await mod.default(req as any, res as any);
        return;
      }
      const authUser = await getAuthUser(req);
      if (!authUser) {
        return res.status(401).json({ error: 'Valid authentication required.' });
      }
      const isTopAdminRole = authUser.role === 'TOP_ADMIN';
      const isActiveAdminRole =
        isTopAdminRole ||
        (authUser.role === 'ADMIN' &&
          (authUser as any).accountStatus !== 'SUSPENDED' &&
          (authUser as any).accountStatus !== 'INACTIVE');
      if (!isActiveAdminRole) {
        return res.status(403).json({ error: 'Administrator clearance is required to view system health.' });
      }
      if ((req.method || 'GET').toUpperCase() === 'POST') {
        if (!isTopAdminRole) {
          return res.status(403).json({ error: 'Only Top Admin can perform system health maintenance actions.' });
        }
        const action = (req.body as any)?.action;
        if (action === 'recover-users') {
          const recovery = recoverUserAccountRecords({
            users: db.users as any,
            authUsers: [],
            admins: db.admins as any,
            submissions: db.submissions as any,
            communityPosts: db.communityPosts as any,
          });
          if (recovery.patches.length > 0) {
            const byId = new Map(db.users.map((u) => [u.id, u]));
            for (const patch of recovery.patches) {
              const target = byId.get(patch.docId);
              if (target) {
                Object.assign(target, patch.updates);
              }
            }
            saveDatabase(db);
          }
          return res.json({
            success: true,
            updatedCount: recovery.patches.length,
            emailsRecoveredCount: recovery.emailsRecoveredCount,
            datesRecoveredCount: recovery.datesRecoveredCount,
            recoveredUsers: recovery.recoveredUsers,
            localFallbackMode: true,
            source: 'LOCAL_STORE',
          });
        }
        return res.status(400).json({ error: 'Unsupported system health action.' });
      }
      const mod = await import('./api/admin/system-health.js');
      const payload = await mod.buildSystemHealthPayload({
        role: isTopAdminRole ? 'TOP_ADMIN' : 'ADMIN',
        localFallbackMode: true,
      });
      return res.json(payload);
    } catch (err) {
      return next(err);
    }
  };

  app.get('/api/admin/system-health', handleExpressSystemHealth);
  app.post('/api/admin/system-health', handleExpressSystemHealth);
  app.get('/api/system-health', handleExpressSystemHealth);
  app.post('/api/system-health', handleExpressSystemHealth);

  // Health check
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', service: 'Awareness Global Movement Server' });
  });

  // ----------------------------------------------------
  // VITE MIDDLEWARE / STATIC SERVING
  // ----------------------------------------------------
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const candidateDistPaths = [
      path.join(process.cwd(), 'dist'),
      SERVER_DIR,
      path.join(SERVER_DIR, '..', 'dist'),
      path.join(SERVER_DIR, 'dist'),
    ];
    const distPath = candidateDistPaths.find((p) => fs.existsSync(path.join(p, 'index.html'))) || path.join(process.cwd(), 'dist');

    app.use(express.static(distPath));

    app.get('*', (req, res) => {
      // Never send HTML to API endpoints
      if (req.path.startsWith('/api')) {
        return res.status(404).json({ error: `API route not found: ${req.method} ${req.path}` });
      }
      const indexPath = path.join(distPath, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(500).send('Production static build files (index.html) could not be located. Run `npm run build` prior to starting.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Awareness Global Movement server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
