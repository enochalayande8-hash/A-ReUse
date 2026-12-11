import { CommunityPost } from '../types';

export const CONNECT_FEED_PAGE_SIZE = 25;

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
