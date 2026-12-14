import { CommunityPost } from '../types';

export const CONNECT_FEED_PAGE_SIZE = 25;
export const CONNECT_CACHE_MAX_POSTS = 40;
export const CONNECT_DELTA_CHECK_COOLDOWN_MS = 30_000;
export const CONNECT_FULL_RECONCILE_INTERVAL_MS = 20 * 60 * 1000;
const MAX_FUTURE_TIMESTAMP_DRIFT_MS = 15 * 60 * 1000;

/**
 * Merges and deduplicates Connect community posts while preserving pinned-first,
 * chronological-descending ordering. Incoming posts enrich/replace earlier entries
 * for matching IDs (preserving resolved author avatars/categories when missing).
 */
export function mergeCommunityPostsPage(
  existingPosts: CommunityPost[],
  incomingPosts: CommunityPost[]
): CommunityPost[] {
  const byId = new Map<string, CommunityPost>();

  for (const post of existingPosts || []) {
    if (!post?.id) continue;
    byId.set(post.id, post);
  }

  for (const post of incomingPosts || []) {
    if (!post?.id) continue;
    const prev = byId.get(post.id);
    if (!prev) {
      byId.set(post.id, post);
    } else {
      const resolvedAvatar =
        post.userProfileImageUrl ||
        post.userAvatarUrl ||
        prev.userProfileImageUrl ||
        prev.userAvatarUrl;
      byId.set(post.id, {
        ...prev,
        ...post,
        ...(resolvedAvatar
          ? { userProfileImageUrl: resolvedAvatar, userAvatarUrl: resolvedAvatar }
          : {}),
        userMembershipCategory: post.userMembershipCategory || prev.userMembershipCategory,
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (a.isPinned && !b.isPinned) return -1;
    if (!a.isPinned && b.isPinned) return 1;
    return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
  });
}

/**
 * Computes the highest valid post creation ISO timestamp for incremental Connect delta syncs.
 * Never fabricates `new Date().toISOString()` when empty, and clamps rogue future device clocks
 * so one far-future post cannot block detection of subsequent real posts.
 */
export function computeConnectHighWaterTimestamp(
  posts: CommunityPost[],
  existingHighWater?: string | null,
  nowMs = Date.now()
): string {
  const maxAllowedMs = nowMs + MAX_FUTURE_TIMESTAMP_DRIFT_MS;
  let bestMs = 0;
  let bestIso = '';

  const consider = (raw?: string | null) => {
    if (!raw || typeof raw !== 'string') return;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms) || ms <= 0 || ms > maxAllowedMs) return;
    if (ms > bestMs) {
      bestMs = ms;
      bestIso = raw;
    }
  };

  consider(existingHighWater);
  for (const post of posts || []) {
    consider(post?.createdAt);
  }

  return bestIso;
}

/**
 * Checks whether an incremental Connect delta check already ran recently.
 * Uses SyncCheckpointRecord timestamps (not cache item write times) so local optimistic writes
 * like prepending a user's own post do not accidentally suppress background delta checks.
 */
export function isConnectDeltaCooldownActive(
  checkpoint?: { lastSyncedAt?: string; updatedAt?: number } | null,
  nowMs = Date.now(),
  cooldownMs = CONNECT_DELTA_CHECK_COOLDOWN_MS
): boolean {
  if (!checkpoint || cooldownMs <= 0) return false;
  const lastSyncedMs = checkpoint.lastSyncedAt ? Date.parse(checkpoint.lastSyncedAt) : NaN;
  const effectiveMs = Number.isFinite(lastSyncedMs)
    ? lastSyncedMs
    : typeof checkpoint.updatedAt === 'number'
    ? checkpoint.updatedAt
    : 0;
  if (!Number.isFinite(effectiveMs) || effectiveMs <= 0) return false;
  const elapsed = nowMs - effectiveMs;
  return elapsed >= 0 && elapsed < cooldownMs;
}

/**
 * Merges delta posts into cached Connect Page-1 posts, preserving deduplication and bounded storage
 * while ensuring `hasMore` flips true whenever merged posts exceed the cached page-1 slice limit.
 */
export function mergeConnectPage1Delta(
  existingPosts: CommunityPost[],
  deltaPosts: CommunityPost[],
  options?: { existingHasMore?: boolean; maxPosts?: number }
): { posts: CommunityPost[]; hasMore: boolean; trimmedCount: number } {
  const maxPosts = Math.max(1, options?.maxPosts ?? CONNECT_CACHE_MAX_POSTS);
  const merged = mergeCommunityPostsPage(existingPosts, deltaPosts);
  const sliced = merged.slice(0, maxPosts);
  const trimmedCount = Math.max(0, merged.length - sliced.length);
  const hasMore = Boolean(options?.existingHasMore) || trimmedCount > 0;
  return {
    posts: sliced,
    hasMore,
    trimmedCount,
  };
}

/**
 * Derives a Firestore `startAfter(createdAt)` cursor string from cached/displayed Connect posts
 * when the in-memory QueryDocumentSnapshot cursor is absent (e.g. after app/WebView reopen
 * from IndexedDB or incremental delta updates). Prefers the oldest non-pinned post because
 * pinned announcements are queried independently of chronological pagination.
 */
export function getConnectPaginationCursorFromPosts(posts: CommunityPost[]): string | null {
  if (!Array.isArray(posts) || posts.length === 0) return null;

  let oldestNonPinnedIso: string | null = null;
  let oldestNonPinnedMs = Infinity;
  let oldestAnyIso: string | null = null;
  let oldestAnyMs = Infinity;

  for (const post of posts) {
    if (!post?.createdAt || typeof post.createdAt !== 'string') continue;
    const ms = Date.parse(post.createdAt);
    if (!Number.isFinite(ms)) continue;

    if (ms < oldestAnyMs) {
      oldestAnyMs = ms;
      oldestAnyIso = post.createdAt;
    }
    if (!post.isPinned && ms < oldestNonPinnedMs) {
      oldestNonPinnedMs = ms;
      oldestNonPinnedIso = post.createdAt;
    }
  }

  return oldestNonPinnedIso || oldestAnyIso;
}
