import { readSafeJson, removeSafeKey, writeSafeJson } from '../services/firebase/safeStorage';
import {
  AppearanceConfig,
  Challenge,
  ChallengeLeaderboardEntry,
  CommunityPost,
  LeaderboardEntry,
  MasterChallengeRegistration,
  MasterGroupScoreboardEntry,
  OrganizationProfile,
  PeerReviewQueueItem,
  Prize,
  ProofSubmission,
} from '../types';
import { normalizeAppearanceConfig } from './appearancePresets';

const PUBLIC_SNAPSHOT_KEY = 'areuse_snapshot_public_v1';
const USER_SNAPSHOT_KEY_PREFIX = 'areuse_snapshot_user_v1_';
const MASTER_REGS_KEY_PREFIX = 'areuse_master_regs_';
const ONBOARDING_SNAPSHOT_KEY_PREFIX = 'agm_verified_onboarding_';

export const PUBLIC_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
export const USER_SNAPSHOT_TTL_MS = 12 * 60 * 60 * 1000;

export interface PublicOfflineSnapshot {
  challenges?: Challenge[];
  prizes?: Prize[];
  leaderboard?: LeaderboardEntry[];
  challengeLeaderboards?: Record<string, ChallengeLeaderboardEntry[]>;
  masterChallengeLeaderboards?: Record<string, ChallengeLeaderboardEntry[]>;
  masterGroupScoreboards?: Record<string, MasterGroupScoreboardEntry[]>;
  participantCounts?: Record<string, number>;
  communityPosts?: CommunityPost[];
  orgProfile?: OrganizationProfile;
  appearance?: AppearanceConfig;
  savedAt?: string;
}

export interface UserOfflineSnapshot {
  userSubmissions?: ProofSubmission[];
  masterRegistrations?: MasterChallengeRegistration[];
  peerQueueItems?: PeerReviewQueueItem[];
  savedAt?: string;
}

function isSnapshotExpired(savedAt: unknown, ttlMs: number): boolean {
  if (typeof savedAt !== 'string' || !savedAt.trim()) return true;
  const savedMs = Date.parse(savedAt);
  if (!Number.isFinite(savedMs)) return true;
  return Date.now() - savedMs > ttlMs;
}

function sanitizeMediaUrl(url?: string): string | undefined {
  if (typeof url !== 'string') return url;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('blob:') || trimmed.startsWith('data:video/')) {
    return undefined;
  }
  if (trimmed.startsWith('data:image/') && trimmed.length > 24 * 1024) {
    return undefined;
  }
  return url;
}

function sanitizeChallengeBoardMap(
  boards?: Record<string, ChallengeLeaderboardEntry[]>,
  maxChallenges = 15,
  maxEntriesPerChallenge = 40
): Record<string, ChallengeLeaderboardEntry[]> | undefined {
  if (!boards) return undefined;
  const result: Record<string, ChallengeLeaderboardEntry[]> = {};
  for (const [cid, list] of Object.entries(boards).slice(0, maxChallenges)) {
    if (!Array.isArray(list)) continue;
    result[cid] = list.slice(0, maxEntriesPerChallenge).map((entry) => ({
      ...entry,
      profileImageUrl: sanitizeMediaUrl(entry.profileImageUrl),
    }));
  }
  return result;
}

function sanitizeCachedSubmission(sub: ProofSubmission, includeReviewNote: boolean): ProofSubmission {
  const safeEvidenceUrl = sanitizeMediaUrl(sub.evidenceUrl) || '';
  return {
    id: sub.id,
    userId: sub.userId,
    userName: sub.userName,
    userEmail: '',
    userProfileImageUrl: sanitizeMediaUrl(sub.userProfileImageUrl),
    actionType: sub.actionType,
    submissionCategory: sub.submissionCategory,
    challengeId: sub.challengeId,
    challengeTitle: sub.challengeTitle,
    originalChallengePoints: sub.originalChallengePoints,
    description: sub.description,
    evidenceUrl: safeEvidenceUrl,
    proofImageUrl: sanitizeMediaUrl(sub.proofImageUrl),
    videoUrl: sanitizeMediaUrl(sub.videoUrl),
    mediaType: sub.mediaType,
    cloudinaryPublicId: sub.cloudinaryPublicId,
    submittedAt: sub.submittedAt,
    status: sub.status,
    ...(includeReviewNote && sub.reviewedAt ? { reviewedAt: sub.reviewedAt } : {}),
    ...(includeReviewNote && sub.reviewNote ? { reviewNote: sub.reviewNote } : {}),
    pointsAwarded: sub.pointsAwarded,
    bagsAvoided: sub.bagsAvoided,
    co2eGramsMin: sub.co2eGramsMin,
    co2eGramsMax: sub.co2eGramsMax,
    peerReviewEnabled: sub.peerReviewEnabled,
    peerReviewStatus: sub.peerReviewStatus,
    peerReviewCompletedCount: sub.peerReviewCompletedCount,
    peerReviewApprovalCount: sub.peerReviewApprovalCount,
    peerReviewRejectionCount: sub.peerReviewRejectionCount,
    creditedPoints: sub.creditedPoints,
    bagsCountCredited: sub.bagsCountCredited,
    isMasterChallenge: sub.isMasterChallenge,
    masterGroupId: sub.masterGroupId,
    masterGroupName: sub.masterGroupName,
  };
}

export function sanitizeMasterRegistrationsForCache(
  regs: MasterChallengeRegistration[]
): MasterChallengeRegistration[] {
  return (Array.isArray(regs) ? regs : []).slice(0, 30).map((reg) => ({
    id: reg.id,
    challengeId: reg.challengeId,
    userId: reg.userId,
    groupRecordId: reg.groupRecordId,
    groupName: reg.groupName,
    registeredAt: reg.registeredAt,
    locked: Boolean(reg.locked),
  }));
}

export function readPublicSnapshot(): PublicOfflineSnapshot | null {
  const data = readSafeJson<PublicOfflineSnapshot>(PUBLIC_SNAPSHOT_KEY);
  if (!data || typeof data !== 'object') return null;
  if (isSnapshotExpired(data.savedAt, PUBLIC_SNAPSHOT_TTL_MS)) {
    removeSafeKey(PUBLIC_SNAPSHOT_KEY);
    return null;
  }
  return data;
}

export function writePublicSnapshot(partial: Partial<PublicOfflineSnapshot>): void {
  const existing = readPublicSnapshot() || {};
  const next: PublicOfflineSnapshot = {
    ...existing,
    savedAt: new Date().toISOString(),
  };

  if (partial.challenges !== undefined) {
    if (partial.challenges.length > 0 || !existing.challenges?.length) {
      next.challenges = partial.challenges.slice(0, 60);
    }
  }
  if (partial.prizes !== undefined) {
    if (partial.prizes.length > 0 || !existing.prizes?.length) {
      next.prizes = partial.prizes.slice(0, 40);
    }
  }
  if (partial.leaderboard !== undefined) {
    next.leaderboard = partial.leaderboard.slice(0, 100).map((entry) => ({
      ...entry,
      profileImageUrl: sanitizeMediaUrl(entry.profileImageUrl),
    }));
  }
  if (partial.challengeLeaderboards !== undefined) {
    next.challengeLeaderboards = sanitizeChallengeBoardMap(partial.challengeLeaderboards, 15, 40);
  }
  if (partial.masterChallengeLeaderboards !== undefined) {
    next.masterChallengeLeaderboards = sanitizeChallengeBoardMap(
      partial.masterChallengeLeaderboards,
      10,
      40
    );
  }
  if (partial.masterGroupScoreboards !== undefined) {
    const sanitizedGroups: Record<string, MasterGroupScoreboardEntry[]> = {};
    for (const [mid, list] of Object.entries(partial.masterGroupScoreboards).slice(0, 15)) {
      if (!Array.isArray(list)) continue;
      sanitizedGroups[mid] = list.slice(0, 40);
    }
    next.masterGroupScoreboards = sanitizedGroups;
  }
  if (partial.participantCounts !== undefined) {
    next.participantCounts = partial.participantCounts;
  }
  if (partial.communityPosts !== undefined) {
    next.communityPosts = partial.communityPosts.slice(0, 40).map((post) => {
      const safePinnedBy =
        typeof post.pinnedBy === 'string' && post.pinnedBy.includes('@')
          ? 'Administrator'
          : post.pinnedBy;
      return {
        ...post,
        reactions: {},
        ...(safePinnedBy !== undefined ? { pinnedBy: safePinnedBy } : {}),
        imageUrl: sanitizeMediaUrl(post.imageUrl),
        userProfileImageUrl: sanitizeMediaUrl(post.userProfileImageUrl),
        userAvatarUrl: sanitizeMediaUrl(post.userAvatarUrl),
      };
    });
  }
  if (partial.orgProfile !== undefined) {
    next.orgProfile = {
      ...partial.orgProfile,
      logoUrl: sanitizeMediaUrl(partial.orgProfile.logoUrl) || '',
    };
  }
  if (partial.appearance !== undefined) {
    next.appearance = normalizeAppearanceConfig(partial.appearance);
  }

  writeSafeJson(PUBLIC_SNAPSHOT_KEY, next);
}

export function readUserSnapshot(uid: string): UserOfflineSnapshot | null {
  if (!uid) return null;
  const key = `${USER_SNAPSHOT_KEY_PREFIX}${uid}`;
  const data = readSafeJson<UserOfflineSnapshot>(key);
  if (!data || typeof data !== 'object') return null;
  if (isSnapshotExpired(data.savedAt, USER_SNAPSHOT_TTL_MS)) {
    removeSafeKey(key);
    return null;
  }
  return data;
}

export function writeUserSnapshot(uid: string, partial: Partial<UserOfflineSnapshot>): void {
  if (!uid) return;
  const key = `${USER_SNAPSHOT_KEY_PREFIX}${uid}`;
  const existing = readUserSnapshot(uid) || {};
  const next: UserOfflineSnapshot = {
    ...existing,
    savedAt: new Date().toISOString(),
  };

  if (partial.userSubmissions !== undefined) {
    next.userSubmissions = partial.userSubmissions
      .slice(0, 120)
      .map((sub) => sanitizeCachedSubmission(sub, true));
  }
  if (partial.masterRegistrations !== undefined) {
    next.masterRegistrations = sanitizeMasterRegistrationsForCache(partial.masterRegistrations);
  }
  if (partial.peerQueueItems !== undefined) {
    next.peerQueueItems = partial.peerQueueItems.slice(0, 40).map((item) => ({
      ...item,
      submission: sanitizeCachedSubmission(item.submission, false),
    }));
  }

  writeSafeJson(key, next);
}

export function removeUserSnapshot(uid?: string | null): void {
  if (!uid) return;
  removeSafeKey(`${USER_SNAPSHOT_KEY_PREFIX}${uid}`);
  removeSafeKey(`${MASTER_REGS_KEY_PREFIX}${uid}`);
  removeSafeKey(`${ONBOARDING_SNAPSHOT_KEY_PREFIX}${uid}`);
}

export function clearAllUserSnapshots(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (
        key &&
        (key.startsWith(USER_SNAPSHOT_KEY_PREFIX) ||
          key.startsWith(MASTER_REGS_KEY_PREFIX) ||
          key.startsWith(ONBOARDING_SNAPSHOT_KEY_PREFIX))
      ) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((k) => removeSafeKey(k));
  } catch {
    // ignore storage access issues
  }
}
