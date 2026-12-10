import { readSafeJson, writeSafeJson } from '../services/firebase/safeStorage';
import {
  Challenge,
  ChallengeLeaderboardEntry,
  CommunityPost,
  LeaderboardEntry,
  MasterChallengeRegistration,
  OrganizationProfile,
  PeerReviewQueueItem,
  Prize,
  ProofSubmission,
} from '../types';

const PUBLIC_SNAPSHOT_KEY = 'areuse_snapshot_public_v1';
const USER_SNAPSHOT_KEY_PREFIX = 'areuse_snapshot_user_v1_';

export interface PublicOfflineSnapshot {
  challenges?: Challenge[];
  prizes?: Prize[];
  leaderboard?: LeaderboardEntry[];
  challengeLeaderboards?: Record<string, ChallengeLeaderboardEntry[]>;
  masterChallengeLeaderboards?: Record<string, ChallengeLeaderboardEntry[]>;
  participantCounts?: Record<string, number>;
  communityPosts?: CommunityPost[];
  orgProfile?: OrganizationProfile;
  savedAt?: string;
}

export interface UserOfflineSnapshot {
  userSubmissions?: ProofSubmission[];
  masterRegistrations?: MasterChallengeRegistration[];
  peerQueueItems?: PeerReviewQueueItem[];
  savedAt?: string;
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

export function readPublicSnapshot(): PublicOfflineSnapshot | null {
  const data = readSafeJson<PublicOfflineSnapshot>(PUBLIC_SNAPSHOT_KEY);
  if (!data || typeof data !== 'object') return null;
  return data;
}

export function writePublicSnapshot(partial: Partial<PublicOfflineSnapshot>): void {
  const existing = readPublicSnapshot() || {};
  const next: PublicOfflineSnapshot = {
    ...existing,
    savedAt: new Date().toISOString(),
  };

  if (partial.challenges !== undefined) {
    next.challenges = partial.challenges.slice(0, 60);
  }
  if (partial.prizes !== undefined) {
    next.prizes = partial.prizes.slice(0, 40);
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
  if (partial.participantCounts !== undefined) {
    next.participantCounts = partial.participantCounts;
  }
  if (partial.communityPosts !== undefined) {
    next.communityPosts = partial.communityPosts.slice(0, 40).map((post) => ({
      ...post,
      imageUrl: sanitizeMediaUrl(post.imageUrl),
      userProfileImageUrl: sanitizeMediaUrl(post.userProfileImageUrl),
      userAvatarUrl: sanitizeMediaUrl(post.userAvatarUrl),
    }));
  }
  if (partial.orgProfile !== undefined) {
    next.orgProfile = {
      ...partial.orgProfile,
      logoUrl: sanitizeMediaUrl(partial.orgProfile.logoUrl) || '',
    };
  }

  writeSafeJson(PUBLIC_SNAPSHOT_KEY, next);
}

export function readUserSnapshot(uid: string): UserOfflineSnapshot | null {
  if (!uid) return null;
  const data = readSafeJson<UserOfflineSnapshot>(`${USER_SNAPSHOT_KEY_PREFIX}${uid}`);
  if (!data || typeof data !== 'object') return null;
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
    next.userSubmissions = partial.userSubmissions.slice(0, 60).map((sub) => ({
      ...sub,
      proofImageUrl: sanitizeMediaUrl(sub.proofImageUrl),
      evidenceUrl: sanitizeMediaUrl(sub.evidenceUrl) || sub.evidenceUrl,
      userProfileImageUrl: sanitizeMediaUrl(sub.userProfileImageUrl),
    }));
  }
  if (partial.masterRegistrations !== undefined) {
    next.masterRegistrations = partial.masterRegistrations.slice(0, 30);
  }
  if (partial.peerQueueItems !== undefined) {
    next.peerQueueItems = partial.peerQueueItems.slice(0, 40).map((item) => ({
      ...item,
      submission: {
        ...item.submission,
        proofImageUrl: sanitizeMediaUrl(item.submission.proofImageUrl),
        evidenceUrl: sanitizeMediaUrl(item.submission.evidenceUrl) || item.submission.evidenceUrl,
        userProfileImageUrl: sanitizeMediaUrl(item.submission.userProfileImageUrl),
      },
    }));
  }

  writeSafeJson(key, next);
}
