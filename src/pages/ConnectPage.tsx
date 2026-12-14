import React, { useState, useEffect, useRef } from 'react';
import { CommunityPost, ConnectComment, User } from '../types';
import { useAuth } from '../services/auth/AuthContext';
import { useBackgroundTasks } from '../services/background/BackgroundTasksContext';
import { api } from '../services/api';
import {
  toggleReactionInFirestore,
  togglePinInFirestore,
  deleteCommunityPostFromFirestore,
  fetchRegisteredUsersFromFirestore,
  fetchPostCommentsFromFirestore,
  addPostCommentInFirestore,
  deletePostCommentInFirestore,
  createNotificationInFirestore,
} from '../services/firebase/firestoreService';
import { compressImageFile, dataUrlToBlob } from '../utils/mediaCompression';
import { getUserBadges } from '../utils/badgeUtils';
import { mergeCommunityPostsPage } from '../utils/connectUtils';
import {
  clearConnectDraft,
  getCachedCategory,
  getUserActionQueue,
  isDeviceOnline,
  processSingleQueuedAction,
  readConnectDraft,
  removeQueuedAction,
  sanitizeUsersForPublicDirectory,
  saveConnectDraft,
  setCachedCategory,
  shouldFetchCategory,
  StoredQueueItem,
  subscribeActionQueue,
  subscribeSyncStatus,
} from '../services/localFirst';
import { EmptyState } from '../components/EmptyState';
import { ImageModal } from '../components/ImageModal';
import { UserProfileModal } from '../components/UserProfileModal';
import { MembershipBadgeIcon } from '../components/MembershipBadgeIcon';
import { UserAvatar } from '../components/UserAvatar';
import {
  MessageSquare,
  Send,
  PlusCircle,
  Clock,
  User as UserIcon,
  ShieldCheck,
  AlertCircle,
  CheckCircle2,
  Tag,
  Pin,
  Image as ImageIcon,
  X,
  Crown,
  Trash2,
  Lock,
  Sparkles,
  Video,
  Users,
  Search,
  Play,
  CornerDownRight,
  WifiOff,
  RefreshCw,
} from 'lucide-react';

interface ConnectPageProps {
  isActive?: boolean;
  posts?: CommunityPost[];
  isDataUnavailable?: boolean;
  hasMorePosts?: boolean;
  isLoadingMorePosts?: boolean;
  onLoadMorePosts?: () => Promise<void> | void;
  onPostCreated: () => void;
  onNavigateToAuth: () => void;
}

const REACTION_EMOJIS = ['👍', '❤️', '🌱', '👏', '🔥'] as const;

export const ConnectPage: React.FC<ConnectPageProps> = ({
  isActive = true,
  posts = [],
  isDataUnavailable = false,
  hasMorePosts = false,
  isLoadingMorePosts = false,
  onLoadMorePosts,
  onPostCreated,
  onNavigateToAuth,
}) => {
  const { user, isAuthenticated, isAdmin, isTopAdmin } = useAuth();
  const { tasks: bgTasks, startConnectPostPublish } = useBackgroundTasks();
  const activeConnectTasks = bgTasks.filter(
    (t) =>
      t.kind === 'connect_post' &&
      (t.stage === 'compressing' || t.stage === 'uploading' || t.stage === 'publishing')
  );

  // Local sorted posts state for instant optimistic updates
  const [localPosts, setLocalPosts] = useState<CommunityPost[]>([]);

  // Modal & Form State
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [category, setCategory] = useState<'CAMPAIGN' | 'DISCUSSION' | 'ACHIEVEMENT' | 'INITIATIVE'>('DISCUSSION');
  const [mediaAttachmentType, setMediaAttachmentType] = useState<'none' | 'photo' | 'video'>('none');
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [imageBlob, setImageBlob] = useState<Blob | null>(null);
  const [isCompressing, setIsCompressing] = useState(false);
  const [imageSizeKb, setImageSizeKb] = useState<number | null>(null);
  const [videoPreview, setVideoPreview] = useState<string | null>(null);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoSizeMb, setVideoSizeMb] = useState<number | null>(null);
  const [isVideoUploading, setIsVideoUploading] = useState(false);
  const videoObjectUrlRef = useRef<string | null>(null);

  // Gamechangers Directory State
  const [showGamechangersModal, setShowGamechangersModal] = useState(false);
  const [gamechangers, setGamechangers] = useState<User[]>([]);
  const [isGamechangersLoading, setIsGamechangersLoading] = useState(false);
  const [gamechangerSearch, setGamechangerSearch] = useState('');
  const [gamechangerRoleFilter, setGamechangerRoleFilter] = useState<'ALL' | 'TOP_ADMIN' | 'ADMIN' | 'REGISTERED_USER'>('ALL');

  // Interaction State
  const [modalImagePost, setModalImagePost] = useState<CommunityPost | null>(null);
  const [selectedProfileUser, setSelectedProfileUser] = useState<{ id: string; user?: Partial<User> } | null>(null);
  const [deleteConfirmPost, setDeleteConfirmPost] = useState<CommunityPost | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Status State
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [lastSubmittedTaskId, setLastSubmittedTaskId] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() => isDeviceOnline());
  const [queuedConnectItems, setQueuedConnectItems] = useState<StoredQueueItem[]>([]);
  const [retryingPostOpId, setRetryingPostOpId] = useState<string | null>(null);
  const draftHydratedUidRef = useRef<string>('');
  const justSubmittedRef = useRef<boolean>(false);

  const refreshQueuedPosts = (uid?: string | null) => {
    if (!uid) {
      setQueuedConnectItems([]);
      return;
    }
    void getUserActionQueue(uid).then((items) => {
      setQueuedConnectItems(items.filter((i) => i.kind === 'connect_post' && i.status !== 'SUBMITTED'));
    });
  };

  useEffect(() => {
    const unsubSync = subscribeSyncStatus((snap) => setIsOnline(snap.isOnline));
    const unsubQueue = subscribeActionQueue(() => refreshQueuedPosts(user?.id));
    return () => {
      unsubSync();
      unsubQueue();
    };
  }, [user?.id]);

  // Comments & Replies State
  const [expandedCommentsByPost, setExpandedCommentsByPost] = useState<Record<string, boolean>>({});
  const [commentsByPost, setCommentsByPost] = useState<Record<string, ConnectComment[]>>({});
  const [loadingCommentsByPost, setLoadingCommentsByPost] = useState<Record<string, boolean>>({});
  const [commentDraftByPost, setCommentDraftByPost] = useState<Record<string, string>>({});
  const [replyTargetByPost, setReplyTargetByPost] = useState<Record<string, ConnectComment | null>>({});
  const [submittingCommentByPost, setSubmittingCommentByPost] = useState<Record<string, boolean>>({});

  // Sort & deduplicate posts: Pinned posts first, then chronological descending
  const sortPosts = (rawPosts: CommunityPost[]): CommunityPost[] => {
    return mergeCommunityPostsPage([], rawPosts);
  };

  useEffect(() => {
    if (Array.isArray(posts)) {
      setLocalPosts(sortPosts(posts));
    }
  }, [posts]);

  useEffect(() => {
    setShowCreateModal(false);
    setExpandedCommentsByPost({});
    setCommentsByPost({});
    setCommentDraftByPost({});
    setReplyTargetByPost({});
    setDeleteConfirmPost(null);
    setSelectedProfileUser(null);
    setError(null);
    setSuccessMsg(null);
    refreshQueuedPosts(isAuthenticated ? user?.id : null);

    const uid = isAuthenticated ? user?.id || '' : '';
    if (!uid) {
      draftHydratedUidRef.current = '';
      return;
    }

    if (draftHydratedUidRef.current !== uid) {
      draftHydratedUidRef.current = uid;
      const draft = readConnectDraft(uid);
      if (draft) {
        setTitle(draft.title || '');
        setContent(draft.content || '');
        setCategory(draft.category || 'DISCUSSION');
        setMediaAttachmentType(draft.mediaAttachmentType || 'none');
        if (draft.imagePreview) {
          setImagePreview(draft.imagePreview);
          if (draft.imagePreview.startsWith('data:image/')) {
            try {
              setImageBlob(dataUrlToBlob(draft.imagePreview));
            } catch {
              setImageBlob(null);
            }
          }
        }
      }
    }
  }, [user?.id, isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated || !user?.id || draftHydratedUidRef.current !== user.id) return;
    const hasDraft = Boolean(title.trim() || content.trim() || imagePreview);
    if (hasDraft) {
      justSubmittedRef.current = false;
    } else if (justSubmittedRef.current) {
      return;
    }
    const timer = setTimeout(() => {
      if (!hasDraft) {
        if (!justSubmittedRef.current) {
          clearConnectDraft(user.id);
        }
        return;
      }
      saveConnectDraft({
        uid: user.id,
        title,
        content,
        category,
        mediaAttachmentType,
        imagePreview,
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [isAuthenticated, user?.id, title, content, category, mediaAttachmentType, imagePreview]);

  useEffect(() => {
    return () => {
      if (videoObjectUrlRef.current) {
        URL.revokeObjectURL(videoObjectUrlRef.current);
        videoObjectUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!lastSubmittedTaskId) return;
    const tracked = bgTasks.find((t) => t.id === lastSubmittedTaskId);
    if (!tracked) return;
    if (tracked.stage === 'failed') {
      setSuccessMsg(null);
      setError(tracked.error || 'Failed to publish post media.');
      setLastSubmittedTaskId(null);
    } else if (tracked.stage === 'completed') {
      setLastSubmittedTaskId(null);
    }
  }, [bgTasks, lastSubmittedTaskId]);

  // Load registered gamechangers list (cache-first + incremental delta sync)
  const loadGamechangers = async () => {
    const cachedUsers = await getCachedCategory<User[]>('registeredUsers', {
      allowExpired: true,
    }).catch(() => null);
    if (cachedUsers?.data && cachedUsers.data.length > 0) {
      setGamechangers(sanitizeUsersForPublicDirectory(cachedUsers.data));
      if (!(await shouldFetchCategory('registeredUsers'))) {
        return;
      }
    }

    setIsGamechangersLoading(true);
    try {
      let list: User[] = [];

      // 1. Prefer Firestore incremental delta sync when available
      try {
        list = await fetchRegisteredUsersFromFirestore();
      } catch (fsErr) {
        console.warn('[ConnectPage] Firestore registered users note:', fsErr);
      }

      // 2. Express API fallback if Firestore returned empty
      if (list.length === 0) {
        try {
          const res = await api.getGamechangers();
          if (res && Array.isArray(res.gamechangers) && res.gamechangers.length > 0) {
            list = res.gamechangers;
            void setCachedCategory('registeredUsers', list).catch(() => {});
          }
        } catch {
          // Offline / API unavailable
        }
      }

      if (list.length > 0 || !cachedUsers?.data?.length) {
        setGamechangers(sanitizeUsersForPublicDirectory(list));
      }
    } catch (err) {
      console.warn('[ConnectPage] Error loading gamechangers:', err);
    } finally {
      setIsGamechangersLoading(false);
    }
  };

  // Handle Photo selection with automatic compression for storage sake
  const handlePhotoSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setError(null);
    setIsCompressing(true);

    try {
      const compressed = await compressImageFile(file, 1000, 0.76);
      if (videoObjectUrlRef.current) {
        URL.revokeObjectURL(videoObjectUrlRef.current);
        videoObjectUrlRef.current = null;
      }
      setImagePreview(compressed.dataUrl);
      setImageBlob(compressed.blob);
      setVideoPreview(null);
      setVideoFile(null);
      setVideoSizeMb(null);
      setImageSizeKb(compressed.sizeKb);
    } catch (cErr: any) {
      console.warn('[ConnectPage] Image compression warning:', cErr);
      setError('Unable to compress image. Please choose another image file.');
    } finally {
      setIsCompressing(false);
    }
  };

  const handleRemovePhoto = () => {
    setImagePreview(null);
    setImageBlob(null);
    setImageSizeKb(null);
    if (!videoPreview) setMediaAttachmentType('none');
  };

  // Handle Video selection (MP4, WebM, MOV up to 35MB) with instant zero-copy preview
  const handleVideoSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setError(null);

    const isVideoFile =
      file.type.startsWith('video/') ||
      /\.(mp4|webm|mov|m4v|3gp|ogg|mkv)$/i.test(file.name);
    if (!isVideoFile) {
      setError('Please select a valid video file (MP4, WebM, or MOV).');
      return;
    }

    const sizeMb = file.size / (1024 * 1024);
    if (sizeMb > 35) {
      setError('Video file size exceeds maximum limit of 35MB. Please choose a shorter clip.');
      return;
    }

    if (videoObjectUrlRef.current) {
      URL.revokeObjectURL(videoObjectUrlRef.current);
      videoObjectUrlRef.current = null;
    }
    const objectUrl = URL.createObjectURL(file);
    videoObjectUrlRef.current = objectUrl;

    setVideoSizeMb(Number(sizeMb.toFixed(1)));
    setVideoFile(file);
    setVideoPreview(objectUrl);
    setImagePreview(null);
    setImageBlob(null);
    setImageSizeKb(null);
    setIsVideoUploading(false);
  };

  const handleRemoveVideo = () => {
    if (videoObjectUrlRef.current) {
      URL.revokeObjectURL(videoObjectUrlRef.current);
      videoObjectUrlRef.current = null;
    }
    setVideoPreview(null);
    setVideoFile(null);
    setVideoSizeMb(null);
    if (!imagePreview) setMediaAttachmentType('none');
  };

  // Create new post in global background queue so tab switching never aborts compression/upload/publish
  const handleCreatePost = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      onNavigateToAuth();
      return;
    }
    if (!title.trim() || !content.trim()) {
      setError('Please provide both a title and discussion message.');
      return;
    }

    setError(null);

    const postTitle = title.trim();
    const postContent = content.trim();
    const postCategory = category;
    const attachedImageBlob = imageBlob;
    const attachedImageDataUrl = imagePreview;
    const attachedVideoFile = videoFile;

    const taskId = startConnectPostPublish({
      title: postTitle,
      content: postContent,
      category: postCategory,
      imageBlob: attachedImageBlob,
      imageDataUrl: attachedImageDataUrl,
      videoFile: attachedVideoFile,
      user,
      onPostCreatedOptimistic: (createdPost) => {
        setLocalPosts((prev) =>
          sortPosts([createdPost, ...prev.filter((p) => p.id !== createdPost.id)])
        );
      },
      onCompletedRefresh: () => {
        onPostCreated();
      },
    });
    setLastSubmittedTaskId(taskId);

    // Clear composer & close modal immediately while background compression/upload runs
    justSubmittedRef.current = true;
    if (videoObjectUrlRef.current) {
      URL.revokeObjectURL(videoObjectUrlRef.current);
      videoObjectUrlRef.current = null;
    }
    setTitle('');
    setContent('');
    setImagePreview(null);
    setImageBlob(null);
    setImageSizeKb(null);
    setVideoPreview(null);
    setVideoFile(null);
    setVideoSizeMb(null);
    setMediaAttachmentType('none');
    setShowCreateModal(false);
    setSuccessMsg(
      !isDeviceOnline()
        ? 'Post saved offline — it will publish to Connect automatically once connected.'
        : attachedVideoFile
        ? 'Your post and video are compressing and uploading in the background — feel free to browse other tabs!'
        : 'Publishing your post in the background...'
    );
    setTimeout(() => setSuccessMsg(null), 5000);
  };

  const handleRetryQueuedPost = async (item: StoredQueueItem) => {
    if (!isDeviceOnline()) return;
    setRetryingPostOpId(item.operationId);
    try {
      const ok = await processSingleQueuedAction(item);
      if (ok) {
        onPostCreated();
      }
    } finally {
      setRetryingPostOpId(null);
      refreshQueuedPosts(user?.id);
    }
  };

  // Toggle reaction (Members, Admins, and Top Admin can react)
  const handleToggleReaction = async (postId: string, emoji: string) => {
    if (!isAuthenticated || !user) {
      onNavigateToAuth();
      return;
    }

    const currentUserId = user.id;
    const targetPost = localPosts.find((p) => p.id === postId);
    const alreadyReacted = Boolean(targetPost?.reactions?.[emoji]?.includes(currentUserId));
    const wasAdded = !alreadyReacted;

    // Optimistic local update
    setLocalPosts((prev) =>
      prev.map((p) => {
        if (p.id !== postId) return p;
        const currentReactions: Record<string, string[]> = { ...(p.reactions || {}) };
        const userList = [...(currentReactions[emoji] || [])];
        const uIndex = userList.indexOf(currentUserId);

        if (uIndex > -1) {
          userList.splice(uIndex, 1);
        } else {
          userList.push(currentUserId);
        }
        currentReactions[emoji] = userList;
        const newTotal = Object.values(currentReactions).reduce((sum, list) => sum + list.length, 0);

        return {
          ...p,
          reactions: currentReactions,
          likesCount: newTotal,
        };
      })
    );

    // Sync in Firestore & API, then emit server-verified reaction notification if added on another user's post
    try {
      await toggleReactionInFirestore(postId, emoji, currentUserId);
      api.reactToCommunityPost(postId, emoji).catch(() => {});
      if (wasAdded && targetPost?.userId && targetPost.userId !== currentUserId) {
        api
          .emitNotification({
            event: 'COMMUNITY_REACTION',
            postId,
            emoji,
          })
          .catch(async () => {
            const slug = encodeURIComponent(emoji).replace(/[^a-zA-Z0-9]/g, '');
            await createNotificationInFirestore({
              id: `notif_${targetPost.userId}_react_${postId}_${currentUserId}_${slug}`,
              userId: targetPost.userId,
              actorUid: currentUserId,
              title: `${user.fullName || 'A member'} reacted ${emoji} to your post`,
              message: `On "${targetPost.title || 'Community update'}"`,
              type: 'COMMUNITY_REACTION',
              read: false,
              createdAt: new Date().toISOString(),
              linkTab: 'connect',
              actionLabel: 'View Discussion',
              eventKey: `react_${postId}_${currentUserId}_${slug}`,
              metadata: { postId, emoji },
            }).catch(() => {});
          });
      }
    } catch (err) {
      console.warn('[ConnectPage] Reaction sync note:', err);
    }
  };

  // Toggle & load post comments
  const handleToggleCommentsSection = async (postId: string) => {
    const nextExpanded = !expandedCommentsByPost[postId];
    setExpandedCommentsByPost((prev) => ({ ...prev, [postId]: nextExpanded }));
    if (nextExpanded && !commentsByPost[postId]) {
      setLoadingCommentsByPost((prev) => ({ ...prev, [postId]: true }));
      try {
        const fetched = await fetchPostCommentsFromFirestore(postId);
        setCommentsByPost((prev) => ({ ...prev, [postId]: fetched }));
      } finally {
        setLoadingCommentsByPost((prev) => ({ ...prev, [postId]: false }));
      }
    }
  };

  // Submit a new comment or reply on a community post
  const handleSubmitComment = async (e: React.FormEvent, post: CommunityPost) => {
    e.preventDefault();
    if (!isAuthenticated || !user) {
      onNavigateToAuth();
      return;
    }
    const postId = post.id;
    const draft = (commentDraftByPost[postId] || '').trim();
    if (!draft) return;

    const replyTarget = replyTargetByPost[postId] || null;
    const commentId = `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const nowIso = new Date().toISOString();
    const authorAvatar = user.profileImageUrl || user.avatarUrl;
    const newComment: ConnectComment = {
      id: commentId,
      postId,
      ...(replyTarget ? { parentCommentId: replyTarget.id } : {}),
      authorId: user.id,
      authorName: user.fullName || user.email.split('@')[0] || 'Movement Member',
      authorRole: user.role,
      ...(user.membershipCategory ? { authorMembershipCategory: user.membershipCategory } : {}),
      ...(authorAvatar ? { authorProfileImageUrl: authorAvatar } : {}),
      content: draft.slice(0, 2000),
      createdAt: nowIso,
    };

    setSubmittingCommentByPost((prev) => ({ ...prev, [postId]: true }));
    setError(null);
    try {
      const saved = await addPostCommentInFirestore(postId, newComment);
      setCommentsByPost((prev) => ({
        ...prev,
        [postId]: [...(prev[postId] || []), saved],
      }));
      setLocalPosts((prev) =>
        prev.map((p) =>
          p.id === postId
            ? { ...p, commentCount: (commentsByPost[postId]?.length ?? p.commentCount ?? 0) + 1 }
            : p
        )
      );
      setCommentDraftByPost((prev) => ({ ...prev, [postId]: '' }));
      setReplyTargetByPost((prev) => ({ ...prev, [postId]: null }));

      // Emit verified server notifications + FCM push for post owner and parent comment author
      api
        .emitNotification({
          event: 'COMMUNITY_COMMENT',
          postId,
          commentId: saved.id,
        })
        .catch(async () => {
          const snippet = saved.content.slice(0, 140);
          if (post.userId && post.userId !== user.id) {
            await createNotificationInFirestore({
              id: `notif_${post.userId}_comment_${postId}_${saved.id}`,
              userId: post.userId,
              actorUid: user.id,
              title: `${saved.authorName} commented on your post 💬`,
              message: `"${snippet}"`,
              type: 'COMMUNITY_COMMENT',
              read: false,
              createdAt: nowIso,
              linkTab: 'connect',
              actionLabel: 'View Comment',
              eventKey: `comment_${postId}_${saved.id}`,
              metadata: { postId, commentId: saved.id },
            }).catch(() => {});
          }
          if (
            replyTarget?.authorId &&
            replyTarget.authorId !== user.id &&
            replyTarget.authorId !== post.userId
          ) {
            await createNotificationInFirestore({
              id: `notif_${replyTarget.authorId}_reply_${postId}_${saved.id}`,
              userId: replyTarget.authorId,
              actorUid: user.id,
              title: `${saved.authorName} replied to your comment 💬`,
              message: `"${snippet}"`,
              type: 'COMMUNITY_REPLY',
              read: false,
              createdAt: nowIso,
              linkTab: 'connect',
              actionLabel: 'View Reply',
              eventKey: `reply_${postId}_${saved.id}`,
              metadata: { postId, commentId: saved.id, parentCommentId: replyTarget.id },
            }).catch(() => {});
          }
        });
    } catch (err: any) {
      setError(err?.message || 'Unable to save comment. Please try again.');
    } finally {
      setSubmittingCommentByPost((prev) => ({ ...prev, [postId]: false }));
    }
  };

  const handleDeleteComment = async (postId: string, comment: ConnectComment) => {
    if (!user) return;
    const isCommentByTopAdmin = comment.authorRole === 'TOP_ADMIN';
    if (!isTopAdmin && isAdmin && isCommentByTopAdmin) {
      setError('Admins cannot delete comments published by Top Admin.');
      return;
    }
    const canDeleteCmt = isTopAdmin || (isAdmin && !isCommentByTopAdmin) || user.id === comment.authorId;
    if (!canDeleteCmt) return;

    const ok = await deletePostCommentInFirestore(postId, comment.id);
    if (ok) {
      setCommentsByPost((prev) => ({
        ...prev,
        [postId]: (prev[postId] || []).filter(
          (c) => c.id !== comment.id && c.parentCommentId !== comment.id
        ),
      }));
    }
  };

  // Toggle pin status (Admins and Top Admin can pin/unpin)
  const handleTogglePin = async (postId: string, targetPinned: boolean) => {
    if (!isAdmin && !isTopAdmin) return;

    // Optimistic update
    setLocalPosts((prev) => {
      const updated = prev.map((p) =>
        p.id === postId
          ? {
              ...p,
              isPinned: targetPinned,
              pinnedAt: targetPinned ? new Date().toISOString() : undefined,
              pinnedBy: targetPinned ? (user?.fullName || user?.email || 'Admin') : undefined,
            }
          : p
      );
      return sortPosts(updated);
    });

    try {
      await togglePinInFirestore(postId, targetPinned, user);
      api.pinCommunityPost(postId, targetPinned).catch(() => {});
    } catch (err) {
      console.warn('[ConnectPage] Pin sync note:', err);
    }
  };

  // Delete message: Top Admin can delete any message; Admin can delete any message EXCEPT Top Admin messages
  const handleConfirmDelete = async () => {
    if (!deleteConfirmPost) return;

    // Strict rule check: Top Admin and admin can delete, but admin cannot delete Top Admin message
    const isPostByTopAdmin = deleteConfirmPost.userRole === 'TOP_ADMIN';
    if (!isTopAdmin && isAdmin && isPostByTopAdmin) {
      setError('Administrative restriction: Admins cannot delete messages published by Top Admin.');
      setDeleteConfirmPost(null);
      return;
    }

    setIsDeleting(true);
    setError(null);

    const targetId = deleteConfirmPost.id;
    try {
      // 1. Optimistic removal from state
      setLocalPosts((prev) => prev.filter((p) => p.id !== targetId));

      // 2. Delete from Firestore
      await deleteCommunityPostFromFirestore(targetId).catch((fsErr) => {
        console.warn('[ConnectPage] Firestore delete note:', fsErr);
      });

      // 3. Delete from Backend API
      await api.deleteCommunityPost(targetId).catch((apiErr) => {
        console.warn('[ConnectPage] API delete note:', apiErr);
      });

      setSuccessMsg('Message removed from community feed.');
      setDeleteConfirmPost(null);
      onPostCreated();
      setTimeout(() => setSuccessMsg(null), 3000);
    } catch (err: any) {
      setError(err.message || 'Failed to delete message.');
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div className="space-y-6 animate-fadeIn pb-8 max-w-4xl mx-auto">
      {/* Header */}
      <div className="border-b border-[#eadfce] pb-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#46705b] mb-1">
              <MessageSquare className="w-3.5 h-3.5 text-[#46705b]" />
              <span>Community Connect & Discussions</span>
            </div>
            <h1 className="font-serif-heading text-2xl sm:text-3xl font-bold text-[#40281d] tracking-tight">
              Connect & Share
            </h1>
            <p className="text-xs sm:text-sm text-[#78675e] mt-1 max-w-xl leading-relaxed">
              Peer discussions, habit-building tips, and grassroots encouragement. Tap any member&apos;s name or photo to view their verified impact badges and stats!
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
            {/* Gamechangers Button */}
            <button
              onClick={() => {
                setShowGamechangersModal(true);
                loadGamechangers();
              }}
              className="px-3.5 py-2.5 rounded-xl bg-[#e2a72e] hover:bg-[#d49924] text-[#40281d] text-xs font-extrabold transition-all flex items-center gap-2 shadow-xs cursor-pointer active:scale-98"
              title="View all registered movement champions and their verified profiles"
            >
              <Users className="w-4 h-4 text-[#40281d]" />
              <span>Gamechangers</span>
              <span className="px-1.5 py-0.2 rounded-full text-[9px] font-black bg-[#40281d] text-[#e2a72e]">
                Roster
              </span>
            </button>

            {isAuthenticated ? (
              <button
                onClick={() => {
                  setShowCreateModal(true);
                  setError(null);
                  setSuccessMsg(null);
                }}
                className="px-4 py-2.5 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] transition-all flex items-center gap-2 shadow-xs cursor-pointer active:scale-98"
              >
                <PlusCircle className="w-4 h-4 text-[#e2a72e]" />
                <span>Share Discussion</span>
              </button>
            ) : (
              <button
                onClick={onNavigateToAuth}
                className="px-4 py-2 rounded-xl bg-[#fbf7ed] border border-[#eadfce] text-xs font-bold text-[#40281d] hover:bg-white cursor-pointer shadow-2xs"
              >
                Log In to Post & React
              </button>
            )}
          </div>
        </div>
      </div>

      {!isOnline && (
        <div className="p-3 rounded-xl bg-[#fbf7ed] border border-[#e8ce82] text-xs text-[#5c463b] flex items-center gap-2">
          <WifiOff className="w-4 h-4 text-[#8b6508] shrink-0" />
          <span>Offline — showing saved discussions. New posts are saved locally and sync when connected.</span>
        </div>
      )}

      {queuedConnectItems.length > 0 && (
        <div className="p-4 rounded-2xl bg-[#fbf7ed] border border-[#e8ce82] space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-[#694c03] flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-[#8b6508]" />
            <span>Saved Offline Posts ({queuedConnectItems.length})</span>
          </h3>
          <div className="space-y-2">
            {queuedConnectItems.map((item) => (
              <div
                key={item.operationId}
                className="p-3 rounded-xl bg-white border border-[#eadfce] flex flex-col sm:flex-row sm:items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-bold text-[#40281d] truncate">{item.title}</span>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#f4df9e]/70 text-[#694c03] border border-[#e8ce82]">
                      {item.statusLabel}
                    </span>
                  </div>
                  {item.lastError && (
                    <p className="text-[11px] text-rose-700 mt-0.5">{item.lastError}</p>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {item.status !== 'NEEDS_ATTENTION' && (
                    <button
                      type="button"
                      disabled={!isOnline || retryingPostOpId === item.operationId}
                      onClick={() => void handleRetryQueuedPost(item)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#40281d] text-[#fffdf8] text-[11px] font-bold disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${retryingPostOpId === item.operationId ? 'animate-spin' : ''}`}
                      />
                      <span>Retry</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void removeQueuedAction(item.operationId)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#eadfce] text-[11px] font-semibold text-[#78675e] hover:text-rose-700 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>Discard</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Global alert feedback */}
      {activeConnectTasks.length > 0 && (
        <div className="space-y-2 animate-fadeIn">
          {activeConnectTasks.map((task) => (
            <div
              key={task.id}
              className="p-3 rounded-xl bg-[#fef9ec] border border-[#e8ce82] text-xs text-[#40281d] space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold truncate">{task.title}</span>
                <span className="text-[11px] font-semibold text-[#8b6508] shrink-0">
                  {task.detail}
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[#eadfce] overflow-hidden">
                <div
                  className="h-full bg-[#e2a72e] transition-all duration-200 rounded-full"
                  style={{ width: `${Math.max(5, Math.min(100, task.progress))}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      {successMsg && (
        <div className="p-3 rounded-xl bg-[#dce8d8] border border-[#c4d9bf] text-xs text-[#365646] flex items-center gap-2 animate-fadeIn">
          <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {error && (
        <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center gap-2 animate-fadeIn">
          <AlertCircle className="w-4 h-4 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Post Creation Modal */}
      {showCreateModal && (
        <div className="app-card p-5 sm:p-6 border-2 border-[#e2a72e]/60 space-y-4 shadow-md animate-fadeIn">
          <div className="flex items-center justify-between border-b border-[#eadfce] pb-3">
            <h3 className="font-serif-heading text-base font-bold text-[#40281d] flex items-center gap-2">
              <MessageSquare className="w-4 h-4 text-[#e2a72e]" />
              <span>Share a Post with the Movement</span>
            </h3>
            <div className="flex items-center gap-3">
              {(title.trim() || content.trim() || imagePreview) && (
                <button
                  type="button"
                  onClick={() => {
                    setTitle('');
                    setContent('');
                    handleRemovePhoto();
                    handleRemoveVideo();
                    if (user?.id) clearConnectDraft(user.id);
                  }}
                  className="text-xs text-rose-700 hover:underline cursor-pointer"
                >
                  Discard Draft
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setShowCreateModal(false);
                }}
                className="text-xs text-[#78675e] hover:text-[#40281d] cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>

          <form onSubmit={handleCreatePost} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  Title
                </label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Tips for keeping reusable bags accessible in your car or purse"
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                  Category
                </label>
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value as any)}
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] font-semibold focus:border-[#e2a72e] focus:outline-hidden"
                >
                  <option value="DISCUSSION">Discussion & Advice</option>
                  <option value="CAMPAIGN">Campaign & Tips</option>
                  <option value="ACHIEVEMENT">Milestone & Stories</option>
                  <option value="INITIATIVE">Community Initiative</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-bold text-[#40281d] uppercase mb-1">
                Discussion Message
              </label>
              <textarea
                rows={3}
                required
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder="Share your practical experience, ask questions, or encourage fellow members in reducing plastic bags..."
                className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden resize-none"
              />
            </div>

            {/* Photo & Video Media Attachment Controls */}
            <div className="space-y-3 pt-1">
              {mediaAttachmentType === 'none' && !imagePreview && !videoPreview ? (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setMediaAttachmentType('photo')}
                    className="px-3 py-2 rounded-xl bg-[#fbf7ed] border border-[#eadfce] text-xs font-semibold text-[#5c463b] hover:bg-white hover:border-[#e2a72e] flex items-center gap-1.5 transition-all cursor-pointer shadow-2xs"
                  >
                    <ImageIcon className="w-3.5 h-3.5 text-[#e2a72e]" />
                    <span>Attach Photo</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setMediaAttachmentType('video')}
                    className="px-3 py-2 rounded-xl bg-[#fbf7ed] border border-[#eadfce] text-xs font-semibold text-[#5c463b] hover:bg-white hover:border-[#46705b] flex items-center gap-1.5 transition-all cursor-pointer shadow-2xs"
                  >
                    <Video className="w-3.5 h-3.5 text-[#46705b]" />
                    <span>Attach Video Clip</span>
                  </button>
                </div>
              ) : mediaAttachmentType === 'photo' || imagePreview ? (
                /* Photo Attachment Box */
                <div className="p-4 rounded-2xl bg-[#FFFDF8] border-2 border-[#eadfce] space-y-3 animate-fadeIn">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-[#40281d] flex items-center gap-1.5">
                      <ImageIcon className="w-4 h-4 text-[#e2a72e]" />
                      <span>Attach Photo to Discussion</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        handleRemovePhoto();
                        setMediaAttachmentType('none');
                      }}
                      className="text-xs text-[#78675e] hover:text-[#40281d] cursor-pointer"
                    >
                      Remove Photo
                    </button>
                  </div>

                  <input
                    type="file"
                    accept="image/*"
                    onChange={handlePhotoSelect}
                    className="block w-full text-xs text-[#78675e] file:mr-3 file:py-1.5 file:px-3 file:rounded-xl file:border-0 file:text-xs file:font-semibold file:bg-[#40281d] file:text-[#fffdf8] hover:file:bg-[#523325] file:cursor-pointer"
                  />

                  {isCompressing && (
                    <p className="text-[11px] text-[#8b6508] animate-pulse">
                      Optimizing photo for mobile speed...
                    </p>
                  )}

                  {imagePreview && (
                    <div className="relative inline-block mt-2">
                      <img
                        src={imagePreview}
                        alt="Preview"
                        className="w-32 h-32 object-cover rounded-xl border border-[#eadfce]"
                      />
                      <button
                        type="button"
                        onClick={handleRemovePhoto}
                        className="absolute -top-2 -right-2 p-1 rounded-full bg-[#40281d] text-white hover:bg-red-700 transition-colors shadow-xs"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                /* Video Attachment Box */
                <div className="p-4 rounded-2xl bg-[#FFFDF8] border-2 border-[#46705b]/40 space-y-3 animate-fadeIn">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-[#40281d] flex items-center gap-1.5">
                      <Video className="w-4 h-4 text-[#46705b]" />
                      <span>Attach Video Clip to Discussion</span>
                      {videoSizeMb && (
                        <span className="text-[10px] font-bold text-[#46705b] bg-[#eaf2ec] px-2 py-0.5 rounded-full">
                          {videoSizeMb} MB
                        </span>
                      )}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        handleRemoveVideo();
                        setMediaAttachmentType('none');
                      }}
                      className="text-xs text-[#78675e] hover:text-[#40281d] cursor-pointer"
                    >
                      Remove Video
                    </button>
                  </div>

                  <input
                    type="file"
                    accept="video/mp4,video/webm,video/quicktime,video/ogg,video/x-m4v,video/*"
                    onChange={handleVideoSelect}
                    className="block w-full text-xs text-[#78675e] file:mr-3 file:py-1.5 file:px-3 file:rounded-xl file:border-0 file:text-xs file:font-semibold file:bg-[#46705b] file:text-[#fffdf8] hover:file:bg-[#365646] file:cursor-pointer"
                  />
                  <p className="text-[10px] text-[#78675e]">
                    Accepts MP4, WebM, MOV clips up to 35MB.
                  </p>

                  {isVideoUploading && (
                    <p className="text-[11px] text-[#46705b] animate-pulse">
                      Processing video clip for playback...
                    </p>
                  )}

                  {videoPreview && (
                    <div className="relative mt-2 rounded-xl overflow-hidden bg-black max-w-sm">
                      <video
                        controls
                        playsInline
                        src={videoPreview}
                        className="w-full max-h-48 object-contain"
                      />
                      <button
                        type="button"
                        onClick={handleRemoveVideo}
                        className="absolute top-2 right-2 p-1 rounded-full bg-black/80 text-white hover:bg-red-700 transition-colors shadow-xs"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#eadfce]">
              <button
                type="button"
                onClick={() => {
                  setShowCreateModal(false);
                  handleRemovePhoto();
                  handleRemoveVideo();
                }}
                className="px-3.5 py-2 rounded-xl text-xs font-semibold text-[#78675e] hover:text-[#40281d] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isLoading || isCompressing || isVideoUploading}
                className="px-4 py-2 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] disabled:opacity-50 transition-all flex items-center gap-1.5 cursor-pointer shadow-xs"
              >
                <Send className="w-3.5 h-3.5 text-[#e2a72e]" />
                <span>{isLoading ? 'Publishing...' : 'Publish to Movement'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Posts List or Zero-Data Empty State */}
      {localPosts.length === 0 ? (
        <EmptyState
          icon={MessageSquare}
          title={
            isDataUnavailable
              ? 'Community Feed Temporarily Unavailable'
              : 'No Community Discussions Yet'
          }
          description={
            isDataUnavailable
              ? 'Community discussions could not be loaded right now because database capacity was temporarily reached. Your saved profile and points remain safe.'
              : 'Be the first to share an update, tip, or question with fellow environmental movement members. Discussions help unite and educate people around single-use plastic reduction.'
          }
          actionLabel={isAuthenticated ? 'Start First Discussion' : 'Log In to Post'}
          onAction={isAuthenticated ? () => setShowCreateModal(true) : onNavigateToAuth}
        />
      ) : (
        <div className="space-y-4">
          {localPosts.map((post) => {
            const hasUserReacted = (emoji: string) =>
              Boolean(user && post.reactions?.[emoji]?.includes(user.id));

            const isPostByTopAdmin = post.userRole === 'TOP_ADMIN';
            const isAuthor = user?.id === post.userId;

            // Permission rule: Top Admin and admin can delete any message,
            // BUT admin CANNOT delete Top Admin message
            const canDelete =
              isTopAdmin ||
              (isAdmin && !isPostByTopAdmin) ||
              isAuthor;

            const isBlockedAdminFromTopAdminPost = !isTopAdmin && isAdmin && isPostByTopAdmin;

            return (
              <div
                key={post.id || Math.random().toString()}
                className={`app-card p-4 sm:p-5 border transition-all ${
                  post.isPinned
                    ? 'border-[#e2a72e] bg-[#FFFDF5] shadow-xs'
                    : 'border-[#eadfce]'
                }`}
              >
                {/* Pinned Banner */}
                {post.isPinned && (
                  <div className="mb-3 px-3 py-1.5 rounded-xl bg-[#fef9ec] border border-[#e2a72e]/50 text-[#8b6508] text-xs font-bold flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <Pin className="w-3.5 h-3.5 text-[#e2a72e] fill-[#e2a72e]" />
                      <span>Pinned Announcement</span>
                      {post.pinnedBy && (
                        <span className="text-[11px] font-normal text-[#8b6508]/80 hidden sm:inline">
                          • Pinned by {post.pinnedBy}
                        </span>
                      )}
                    </div>

                    {(isAdmin || isTopAdmin) && (
                      <button
                        type="button"
                        onClick={() => handleTogglePin(post.id, false)}
                        className="text-[11px] font-semibold text-[#8b6508] hover:text-[#523325] underline cursor-pointer"
                      >
                        Unpin
                      </button>
                    )}
                  </div>
                )}

                {/* Post Author & Header Info */}
                <div className="flex items-center justify-between mb-2">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedProfileUser({
                        id: post.userId,
                        user: {
                          id: post.userId,
                          fullName: post.userName,
                          role: post.userRole,
                          membershipCategory: post.userMembershipCategory,
                          profileImageUrl: post.userProfileImageUrl || post.userAvatarUrl,
                        },
                      })
                    }
                    className="flex items-center gap-2.5 text-left group focus:outline-none cursor-pointer"
                    title={`View ${post.userName}'s profile, badges, and stats`}
                  >
                    {/* User Avatar with Image Support */}
                    <UserAvatar
                      src={post.userProfileImageUrl || post.userAvatarUrl}
                      alt={post.userName || 'Movement Member'}
                      fallbackText={post.userName}
                      defaultInitial="M"
                      imgClassName="w-9 h-9 rounded-full object-cover border border-[#eadfce] group-hover:border-[#e2a72e] transition-colors"
                      fallbackClassName="w-9 h-9 rounded-full bg-[#f4df9e]/70 border border-[#e8ce82] flex items-center justify-center text-xs font-bold text-[#8b6508] font-serif-heading group-hover:border-[#e2a72e] transition-colors"
                    />

                    <div>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-bold text-[#40281d] group-hover:text-[#8b6508] group-hover:underline transition-colors">
                          {post.userName || 'Movement Member'}
                        </span>
                        <MembershipBadgeIcon category={post.userMembershipCategory} size="sm" />
                        {post.userRole === 'TOP_ADMIN' && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded-full bg-[#D4AF37]/20 text-[#8b6508] text-[9px] font-bold border border-[#D4AF37]/40">
                            <Crown className="w-2.5 h-2.5 text-[#8b6508]" />
                            <span>Top Admin</span>
                          </span>
                        )}
                        {post.userRole === 'ADMIN' && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded-full bg-[#dce8d8] text-[#365646] text-[9px] font-bold border border-[#c4d9bf]">
                            <ShieldCheck className="w-2.5 h-2.5 text-[#46705b]" />
                            <span>Admin</span>
                          </span>
                        )}
                      </div>
                      <span className="text-[10px] text-[#78675e] block">
                        {post.createdAt ? new Date(post.createdAt).toLocaleDateString(undefined, { dateStyle: 'medium' }) : 'Recent'}
                      </span>
                    </div>
                  </button>

                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#fbf7ed] text-[#5c463b] border border-[#eadfce]">
                      <Tag className="w-2.5 h-2.5 text-[#e2a72e]" />
                      <span>{post.category || 'General'}</span>
                    </span>

                    {/* Admin Pin action button for unpinned posts */}
                    {!post.isPinned && (isAdmin || isTopAdmin) && (
                      <button
                        type="button"
                        onClick={() => handleTogglePin(post.id, true)}
                        className="px-2 py-0.5 rounded-lg text-[10px] font-bold bg-[#fbf7ed] text-[#8b6508] border border-[#eadfce] hover:border-[#e2a72e] hover:bg-white transition-all cursor-pointer flex items-center gap-1"
                        title="Pin this message to the top of feed"
                      >
                        <Pin className="w-3 h-3 text-[#e2a72e]" />
                        <span>Pin</span>
                      </button>
                    )}

                    {/* Message Deletion Action: Top Admin & Admin can delete any message, but admin cannot delete Top Admin message */}
                    {canDelete ? (
                      <button
                        type="button"
                        onClick={() => setDeleteConfirmPost(post)}
                        className="p-1 rounded-lg text-[#78675e] hover:text-red-700 hover:bg-red-50 transition-colors cursor-pointer"
                        title={
                          isTopAdmin
                            ? 'Delete message (Top Admin authority)'
                            : isAdmin
                            ? 'Delete message (Admin moderation)'
                            : 'Delete your message'
                        }
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    ) : isBlockedAdminFromTopAdminPost ? (
                      <span
                        className="p-1 text-[#b5a79f] cursor-not-allowed"
                        title="Administrators cannot delete Top Admin messages"
                      >
                        <Lock className="w-3 h-3 text-[#b5a79f]" />
                      </span>
                    ) : null}
                  </div>
                </div>

                {/* Post Content */}
                <h3 className="font-serif-heading text-base font-bold text-[#40281d] leading-snug mb-1">
                  {post.title}
                </h3>

                <p className="text-xs text-[#5c463b] leading-relaxed whitespace-pre-line mb-3">
                  {post.content}
                </p>

                {/* Attached Video Display */}
                {post.videoUrl && (
                  <div className="mb-3">
                    <div className="rounded-2xl overflow-hidden border border-[#eadfce] bg-black shadow-xs">
                      <video
                        controls
                        playsInline
                        preload="metadata"
                        src={post.videoUrl}
                        className="w-full max-h-80 object-contain mx-auto"
                      />
                    </div>
                    <span className="text-[10px] text-[#78675e] mt-1 flex items-center gap-1">
                      <Video className="w-3 h-3 text-[#46705b]" />
                      <span>Verified Movement Video Clip</span>
                    </span>
                  </div>
                )}

                {/* Attached Photo Display */}
                {post.imageUrl && (
                  <div className="mb-3">
                    <img
                      src={post.imageUrl}
                      alt={post.title}
                      loading="lazy"
                      decoding="async"
                      onClick={() => setModalImagePost(post)}
                      className="w-full max-h-72 object-cover rounded-xl border border-[#eadfce] cursor-pointer hover:opacity-95 transition-opacity"
                    />
                    <span className="text-[10px] text-[#8D6E63] mt-1 block">
                      Click photo to inspect full size
                    </span>
                  </div>
                )}

                {/* Reactable Messages Section */}
                <div className="pt-2.5 border-t border-[#eadfce]/70 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {REACTION_EMOJIS.map((emoji) => {
                      const count = post.reactions?.[emoji]?.length || 0;
                      const userReacted = hasUserReacted(emoji);

                      return (
                        <button
                          key={emoji}
                          type="button"
                          onClick={() => handleToggleReaction(post.id, emoji)}
                          className={`px-2.5 py-1 rounded-full text-xs font-semibold flex items-center gap-1 transition-all cursor-pointer active:scale-105 ${
                            userReacted
                              ? 'bg-[#dce8d8] text-[#365646] border border-[#a3c99b] shadow-2xs font-bold ring-1 ring-[#46705b]/30'
                              : count > 0
                              ? 'bg-[#fbf7ed] text-[#5c463b] border border-[#eadfce] hover:bg-white'
                              : 'bg-[#fbf7ed]/60 text-[#78675e] border border-[#eadfce]/70 hover:bg-white hover:text-[#40281d]'
                          }`}
                          title={
                            userReacted
                              ? `You reacted with ${emoji} (click to remove)`
                              : isAuthenticated
                              ? `Click to react with ${emoji}`
                              : 'Log in to react'
                          }
                        >
                          <span className="text-sm">{emoji}</span>
                          {count > 0 && <span className="text-[11px] font-bold">{count}</span>}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex items-center gap-2">
                    {post.likesCount > 0 && (
                      <span className="text-[11px] text-[#78675e] font-medium">
                        {post.likesCount} {post.likesCount === 1 ? 'reaction' : 'reactions'}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => handleToggleCommentsSection(post.id)}
                      className={`px-2.5 py-1 rounded-full text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer border ${
                        expandedCommentsByPost[post.id]
                          ? 'bg-[#40281d] text-[#fffdf8] border-[#40281d]'
                          : 'bg-[#fbf7ed] text-[#5c463b] border-[#eadfce] hover:bg-white hover:border-[#e2a72e]'
                      }`}
                    >
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>
                        Comments
                        {(commentsByPost[post.id]?.length ?? post.commentCount ?? 0) > 0
                          ? ` (${commentsByPost[post.id]?.length ?? post.commentCount})`
                          : ''}
                      </span>
                    </button>
                  </div>
                </div>

                {/* Expandable Comments & Replies Thread */}
                {expandedCommentsByPost[post.id] && (
                  <div className="mt-3 pt-3 border-t border-[#eadfce] space-y-3 animate-fadeIn">
                    {loadingCommentsByPost[post.id] ? (
                      <p className="text-[11px] text-[#78675e]">Loading comments...</p>
                    ) : (
                      (() => {
                        const allComments = commentsByPost[post.id] || [];
                        const topLevel = allComments.filter((c) => !c.parentCommentId);
                        const repliesMap = new Map<string, ConnectComment[]>();
                        allComments
                          .filter((c) => c.parentCommentId)
                          .forEach((rep) => {
                            const key = rep.parentCommentId!;
                            const arr = repliesMap.get(key) || [];
                            arr.push(rep);
                            repliesMap.set(key, arr);
                          });

                        if (allComments.length === 0) {
                          return (
                            <p className="text-[11px] text-[#78675e]">
                              No comments yet. Be the first to encourage or reply!
                            </p>
                          );
                        }

                        const renderCommentRow = (cmt: ConnectComment, isReply = false) => {
                          const canDel =
                            Boolean(user) &&
                            (isTopAdmin ||
                              (isAdmin && cmt.authorRole !== 'TOP_ADMIN') ||
                              user?.id === cmt.authorId);

                          return (
                            <div
                              key={cmt.id}
                              className={`${
                                isReply
                                  ? 'ml-6 pl-3 border-l-2 border-[#eadfce] bg-[#fffdf8]'
                                  : 'bg-[#fbf7ed]/80 border border-[#eadfce]'
                              } rounded-xl p-2.5 space-y-1`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSelectedProfileUser({
                                      id: cmt.authorId,
                                      user: {
                                        id: cmt.authorId,
                                        fullName: cmt.authorName,
                                        role: cmt.authorRole,
                                        membershipCategory: cmt.authorMembershipCategory,
                                        profileImageUrl: cmt.authorProfileImageUrl,
                                      },
                                    })
                                  }
                                  className="flex items-center gap-2 text-left cursor-pointer group"
                                >
                                  {isReply && (
                                    <CornerDownRight className="w-3 h-3 text-[#78675e] shrink-0" />
                                  )}
                                  <UserAvatar
                                    src={cmt.authorProfileImageUrl}
                                    alt={cmt.authorName}
                                    fallbackText={cmt.authorName}
                                    imgClassName="w-6 h-6 rounded-full object-cover border border-[#eadfce]"
                                    fallbackClassName="w-6 h-6 rounded-full bg-[#40281d] text-[#e2a72e] text-[10px] font-bold flex items-center justify-center"
                                  />
                                  <span className="text-[11px] font-bold text-[#40281d] group-hover:underline">
                                    {cmt.authorName}
                                  </span>
                                  <MembershipBadgeIcon category={cmt.authorMembershipCategory} size="sm" />
                                  <span className="text-[10px] text-[#78675e]">
                                    {cmt.createdAt
                                      ? new Date(cmt.createdAt).toLocaleDateString(undefined, {
                                          month: 'short',
                                          day: 'numeric',
                                        })
                                      : 'Now'}
                                  </span>
                                </button>

                                <div className="flex items-center gap-1.5">
                                  {!isReply && isAuthenticated && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setReplyTargetByPost((prev) => ({
                                          ...prev,
                                          [post.id]: cmt,
                                        }))
                                      }
                                      className="text-[10px] font-bold text-[#46705b] hover:underline cursor-pointer"
                                    >
                                      Reply
                                    </button>
                                  )}
                                  {canDel && (
                                    <button
                                      type="button"
                                      onClick={() => handleDeleteComment(post.id, cmt)}
                                      className="text-[#78675e] hover:text-red-700 p-0.5 cursor-pointer"
                                      title="Delete comment"
                                    >
                                      <Trash2 className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                              </div>
                              <p className="text-xs text-[#40281d] leading-relaxed pl-8 whitespace-pre-line">
                                {cmt.content}
                              </p>
                            </div>
                          );
                        };

                        return (
                          <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                            {topLevel.map((cmt) => (
                              <div key={cmt.id} className="space-y-1.5">
                                {renderCommentRow(cmt, false)}
                                {(repliesMap.get(cmt.id) || []).map((rep) => renderCommentRow(rep, true))}
                              </div>
                            ))}
                          </div>
                        );
                      })()
                    )}

                    {/* Comment / Reply Composer */}
                    {isAuthenticated ? (
                      <form onSubmit={(e) => handleSubmitComment(e, post)} className="space-y-1.5">
                        {replyTargetByPost[post.id] && (
                          <div className="flex items-center justify-between px-2.5 py-1 rounded-lg bg-[#f4df9e]/40 text-[11px] text-[#40281d]">
                            <span>
                              Replying to <strong>{replyTargetByPost[post.id]!.authorName}</strong>
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setReplyTargetByPost((prev) => ({ ...prev, [post.id]: null }))
                              }
                              className="text-[10px] font-bold text-[#78675e] hover:text-[#40281d] cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        )}
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            maxLength={2000}
                            value={commentDraftByPost[post.id] || ''}
                            onChange={(e) =>
                              setCommentDraftByPost((prev) => ({
                                ...prev,
                                [post.id]: e.target.value,
                              }))
                            }
                            placeholder={
                              replyTargetByPost[post.id]
                                ? `Write a reply to ${replyTargetByPost[post.id]!.authorName}...`
                                : 'Write a supportive comment or tip...'
                            }
                            className="flex-1 px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                          />
                          <button
                            type="submit"
                            disabled={
                              submittingCommentByPost[post.id] ||
                              !(commentDraftByPost[post.id] || '').trim()
                            }
                            className="px-3.5 py-2 rounded-xl bg-[#40281d] text-[#e2a72e] text-xs font-extrabold hover:bg-[#2C1810] disabled:opacity-50 transition-colors cursor-pointer flex items-center gap-1"
                          >
                            <Send className="w-3 h-3" />
                            <span>{replyTargetByPost[post.id] ? 'Reply' : 'Post'}</span>
                          </button>
                        </div>
                      </form>
                    ) : (
                      <button
                        type="button"
                        onClick={onNavigateToAuth}
                        className="text-[11px] font-bold text-[#46705b] hover:underline cursor-pointer"
                      >
                        Log in to add a comment or reply
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {hasMorePosts && onLoadMorePosts && (
            <div className="pt-2 pb-1 flex justify-center">
              <button
                type="button"
                onClick={() => onLoadMorePosts()}
                disabled={isLoadingMorePosts}
                className="px-5 py-2.5 rounded-xl bg-white hover:bg-[#fbf7ed] border border-[#eadfce] text-xs font-bold text-[#40281d] shadow-2xs disabled:opacity-60 transition-colors cursor-pointer"
              >
                {isLoadingMorePosts ? 'Loading older discussions...' : 'Load Older Discussions'}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteConfirmPost && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-fadeIn"
          onClick={() => setDeleteConfirmPost(null)}
        >
          <div
            className="app-card w-full max-w-md border border-[#eadfce] p-5 sm:p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-3 text-red-700 mb-3">
              <div className="w-10 h-10 rounded-xl bg-red-100 flex items-center justify-center flex-shrink-0">
                <Trash2 className="w-5 h-5 text-red-700" />
              </div>
              <div>
                <h3 className="font-serif-heading text-base font-bold text-[#40281d]">
                  Delete Community Message
                </h3>
                <p className="text-xs text-[#78675e]">This action cannot be undone.</p>
              </div>
            </div>

            <p className="text-xs text-[#5c463b] mb-4 bg-[#fbf7ed] p-3 rounded-xl border border-[#eadfce] leading-relaxed">
              Are you sure you want to remove &quot;{deleteConfirmPost.title}&quot; posted by{' '}
              <strong className="text-[#40281d]">{deleteConfirmPost.userName}</strong>?
            </p>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteConfirmPost(null)}
                disabled={isDeleting}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-[#78675e] hover:text-[#40281d] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={isDeleting}
                className="px-4 py-2 rounded-xl bg-red-700 text-white text-xs font-bold hover:bg-red-800 disabled:opacity-50 transition-all cursor-pointer shadow-xs"
              >
                {isDeleting ? 'Deleting...' : 'Confirm Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Lightbox Image Preview Modal */}
      {modalImagePost && modalImagePost.imageUrl && (
        <ImageModal
          isOpen={!!modalImagePost}
          onClose={() => setModalImagePost(null)}
          imageUrl={modalImagePost.imageUrl}
          title={modalImagePost.title}
          submitterName={modalImagePost.userName}
          actionType={modalImagePost.category}
        />
      )}

      {/* Gamechangers Directory Modal */}
      {showGamechangersModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-fadeIn"
          onClick={() => setShowGamechangersModal(false)}
        >
          <div
            className="app-card w-full max-w-2xl max-h-[85vh] flex flex-col border border-[#eadfce] shadow-2xl bg-[#fffdf8] overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="p-4 sm:p-5 border-b border-[#eadfce] bg-white flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-2xl bg-[#e2a72e]/20 text-[#40281d] flex items-center justify-center border border-[#e2a72e]/40">
                  <Users className="w-5 h-5 text-[#8b6508]" />
                </div>
                <div>
                  <h3 className="font-serif-heading text-lg font-bold text-[#40281d] flex items-center gap-2">
                    <span>Movement Gamechangers</span>
                    <span className="text-[10px] font-extrabold bg-[#40281d] text-[#e2a72e] px-2 py-0.5 rounded-full">
                      {gamechangers.length} registered
                    </span>
                  </h3>
                  <p className="text-[11px] text-[#78675e]">
                    Click any member to inspect their verified profile, badges, and stats
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setShowGamechangersModal(false)}
                className="p-1.5 rounded-xl text-[#78675e] hover:text-[#40281d] hover:bg-[#40281d]/5 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Search & Filter Toolbar */}
            <div className="p-3 sm:px-5 sm:py-3 bg-[#fbf7ed] border-b border-[#eadfce] space-y-2.5">
              <div className="relative">
                <Search className="w-4 h-4 text-[#78675e] absolute left-3 top-2.5" />
                <input
                  type="text"
                  value={gamechangerSearch}
                  onChange={(e) => setGamechangerSearch(e.target.value)}
                  placeholder="Search registered members by name or role..."
                  className="w-full pl-9 pr-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                {(['ALL', 'TOP_ADMIN', 'ADMIN', 'REGISTERED_USER'] as const).map((r) => {
                  const label =
                    r === 'ALL'
                      ? 'All Members'
                      : r === 'TOP_ADMIN'
                      ? 'Top Admin'
                      : r === 'ADMIN'
                      ? 'Admins'
                      : 'Members';
                  const isActive = gamechangerRoleFilter === r;
                  return (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setGamechangerRoleFilter(r)}
                      className={`px-2.5 py-1 rounded-lg font-bold transition-all cursor-pointer ${
                        isActive
                          ? 'bg-[#40281d] text-[#fffdf8] shadow-2xs'
                          : 'bg-white border border-[#eadfce] text-[#78675e] hover:text-[#40281d]'
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Gamechangers Roster List */}
            <div className="flex-1 overflow-y-auto p-4 space-y-2.5 divide-y divide-[#eadfce]/40">
              {isGamechangersLoading ? (
                <div className="py-12 text-center text-xs text-[#78675e]">Loading registered gamechangers...</div>
              ) : gamechangers.length === 0 ? (
                <div className="py-12 text-center text-xs text-[#78675e]">
                  No registered members found yet.
                </div>
              ) : (
                (() => {
                  const filtered = gamechangers.filter((u) => {
                    const matchesSearch =
                      !gamechangerSearch.trim() ||
                      (u.fullName || '').toLowerCase().includes(gamechangerSearch.toLowerCase()) ||
                      (u.email || '').toLowerCase().includes(gamechangerSearch.toLowerCase());
                    const matchesRole =
                      gamechangerRoleFilter === 'ALL' || u.role === gamechangerRoleFilter;
                    return matchesSearch && matchesRole;
                  });

                  if (filtered.length === 0) {
                    return (
                      <div className="py-8 text-center text-xs text-[#78675e]">
                        No members matching your search criteria.
                      </div>
                    );
                  }

                  return filtered.map((member) => {
                    const { earned: unlockedBadges } = getUserBadges(member);

                    return (
                      <div
                        key={member.id}
                        onClick={() => {
                          setSelectedProfileUser({ id: member.id, user: member });
                        }}
                        className="pt-2.5 first:pt-0 p-3 rounded-2xl bg-white hover:bg-[#fff9ea] border border-[#eadfce]/80 hover:border-[#e2a72e] transition-all cursor-pointer flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-2xs group"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          {/* Member Avatar */}
                          <UserAvatar
                            src={member.profileImageUrl || member.avatarUrl || (member as any).photoURL}
                            alt={member.fullName || 'Member'}
                            fallbackText={member.fullName}
                            defaultInitial="M"
                            imgClassName="w-11 h-11 rounded-full object-cover border-2 border-[#e2a72e]/50 shrink-0 group-hover:scale-105 transition-transform"
                            fallbackClassName="w-11 h-11 rounded-full bg-[#40281d] text-[#e2a72e] font-bold text-sm flex items-center justify-center border-2 border-[#e2a72e]/30 shrink-0 group-hover:scale-105 transition-transform"
                          />

                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <h4 className="text-xs font-bold text-[#40281d] group-hover:text-[#8b6508] transition-colors truncate">
                                {member.fullName || 'Movement Champion'}
                              </h4>
                              <MembershipBadgeIcon category={member.membershipCategory} size="sm" />

                              {member.role === 'TOP_ADMIN' && (
                                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded-full bg-[#D4AF37]/20 text-[#8b6508] text-[9px] font-extrabold border border-[#D4AF37]/40">
                                  <Crown className="w-2.5 h-2.5 text-[#8b6508]" />
                                  <span>Top Admin</span>
                                </span>
                              )}
                              {member.role === 'ADMIN' && (
                                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded-full bg-[#dce8d8] text-[#365646] text-[9px] font-extrabold border border-[#c4d9bf]">
                                  <ShieldCheck className="w-2.5 h-2.5 text-[#46705b]" />
                                  <span>Admin</span>
                                </span>
                              )}
                              {member.role === 'REGISTERED_USER' && (
                                <span className="text-[9px] font-bold text-[#78675e] bg-[#fbf7ed] px-1.5 py-0.2 rounded-full border border-[#eadfce]">
                                  Member
                                </span>
                              )}
                            </div>

                            {member.bio ? (
                              <p className="text-[11px] text-[#78675e] truncate max-w-sm mt-0.5">
                                {member.bio}
                              </p>
                            ) : (
                              <p className="text-[10px] text-[#9e8f85] italic mt-0.5">
                                Verified movement participant
                              </p>
                            )}
                          </div>
                        </div>

                        {/* Impact & Badges Summary Pill */}
                        <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-[#fbf7ed] border border-[#eadfce] text-[11px] font-bold text-[#5c463b]">
                            <Sparkles className="w-3.5 h-3.5 text-[#e2a72e]" />
                            <span>{unlockedBadges.length} Badges</span>
                          </span>

                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-[#40281d] text-[#fffdf8] text-[11px] font-extrabold shadow-2xs">
                            <span>{member.verifiedPoints || 0} pts</span>
                          </span>
                        </div>
                      </div>
                    );
                  });
                })()
              )}
            </div>

            {/* Modal Footer */}
            <div className="p-3 bg-white border-t border-[#eadfce] flex items-center justify-between">
              <span className="text-[10px] text-[#78675e]">
                Tap any member card to view their verified stats and badges
              </span>
              <button
                type="button"
                onClick={() => setShowGamechangersModal(false)}
                className="px-3.5 py-1.5 rounded-xl bg-[#fbf7ed] border border-[#eadfce] text-xs font-bold text-[#40281d] hover:bg-white cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* User Profile Modal */}
      {selectedProfileUser && (
        <UserProfileModal
          isOpen={!!selectedProfileUser}
          userId={selectedProfileUser.id}
          initialUser={selectedProfileUser.user}
          onClose={() => setSelectedProfileUser(null)}
        />
      )}
    </div>
  );
};
