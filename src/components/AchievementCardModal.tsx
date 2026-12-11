import React, { useEffect, useState } from 'react';
import { CommunityPost, User } from '../types';
import { Modal } from './Modal';
import { api } from '../services/api';
import { auth } from '../services/firebase/firebaseConfig';
import {
  addCommunityPostToFirestore,
  fetchCommunityPostsFromFirestore,
} from '../services/firebase/firestoreService';
import { prependCommunityPostInLocalCache } from '../services/localFirst';
import { generateAchievementCardPng } from '../utils/achievementCard';
import {
  Download,
  Share2,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Award,
} from 'lucide-react';

interface AchievementCardModalProps {
  isOpen: boolean;
  onClose: () => void;
  user: User;
  headline: string;
  subtitle: string;
  achievementKey: string;
  highlightBadge?: string;
  challengeTitle?: string;
  earnedBadgesCount?: number;
  streakCount?: number;
  onSharedToConnect?: (post: CommunityPost) => void;
}

export const AchievementCardModal: React.FC<AchievementCardModalProps> = ({
  isOpen,
  onClose,
  user,
  headline,
  subtitle,
  achievementKey,
  highlightBadge,
  challengeTitle,
  earnedBadgesCount,
  streakCount,
  onSharedToConnect,
}) => {
  const [cardDataUrl, setCardDataUrl] = useState<string | null>(null);
  const [cardBlob, setCardBlob] = useState<Blob | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [confirmShareOpen, setConfirmShareOpen] = useState(false);
  const [isSharing, setIsSharing] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setIsGenerating(true);
    setShareFeedback(null);
    setConfirmShareOpen(false);

    generateAchievementCardPng({
      user,
      headline,
      subtitle,
      highlightBadge,
      challengeTitle,
      earnedBadgesCount,
      streakCount,
    })
      .then((res) => {
        if (cancelled) return;
        setCardDataUrl(res.dataUrl);
        setCardBlob(res.blob);
      })
      .catch((err) => {
        if (cancelled) return;
        setShareFeedback({
          type: 'error',
          text: err?.message || 'Unable to generate achievement card.',
        });
      })
      .finally(() => {
        if (!cancelled) setIsGenerating(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    isOpen,
    user,
    headline,
    subtitle,
    highlightBadge,
    challengeTitle,
    earnedBadgesCount,
    streakCount,
  ]);

  const handleDownload = () => {
    if (!cardDataUrl) return;
    const link = document.createElement('a');
    link.href = cardDataUrl;
    const safeName = (user.fullName || 'member')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-');
    link.download = `a-reuse-achievement-${safeName}.png`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleConfirmShareToConnect = async () => {
    if (!cardBlob) return;
    setIsSharing(true);
    setShareFeedback(null);

    try {
      const activeUid = auth?.currentUser?.uid || user.id;
      const scopedKey = `${activeUid}_${achievementKey}`;

      // Deduplicate against already shared Connect posts (cached/delta first)
      const recentPosts = await fetchCommunityPostsFromFirestore(false).catch(() => []);
      const existing = recentPosts.find(
        (p) => p.userId === activeUid && p.achievementKey === scopedKey
      );
      if (existing) {
        setShareFeedback({
          type: 'success',
          text: 'This achievement card was already shared to Connect!',
        });
        setConfirmShareOpen(false);
        return;
      }

      const uploaded = await api.uploadMediaFast(cardBlob, {
        resourceType: 'image',
        folderType: 'community',
      });

      const title = `${headline}`;
      const content = `${subtitle}${challengeTitle ? ` — ${challengeTitle}` : ''}. Verified Impact on A-ReUse: ${user.verifiedPoints || 0} pts, ${user.verifiedBagsAvoided || 0} plastic bags avoided!`;
      const userAvatar = user.profileImageUrl || user.avatarUrl;

      let createdPost: CommunityPost | null = null;
      try {
        const res = await api.createCommunityPost({
          title,
          content,
          category: 'ACHIEVEMENT',
          imageUrl: uploaded.url,
          mediaType: 'image',
          ...(userAvatar ? { userProfileImageUrl: userAvatar } : {}),
          userMembershipCategory: user.membershipCategory,
          achievementKey: scopedKey,
        });
        if (res?.post) {
          createdPost = {
            ...res.post,
            userId: activeUid,
            achievementKey: scopedKey,
            ...(uploaded.cloudinaryPublicId
              ? { cloudinaryPublicId: uploaded.cloudinaryPublicId }
              : {}),
          };
          await addCommunityPostToFirestore(createdPost);
        }
      } catch {
        // Fallback to direct Firestore publish
      }

      if (!createdPost) {
        createdPost = {
          id: `post_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          userId: activeUid,
          userName: user.fullName || user.email.split('@')[0],
          userRole: user.role,
          userMembershipCategory: user.membershipCategory,
          ...(userAvatar ? { userProfileImageUrl: userAvatar, userAvatarUrl: userAvatar } : {}),
          title,
          content,
          category: 'ACHIEVEMENT',
          createdAt: new Date().toISOString(),
          likesCount: 0,
          isPinned: false,
          reactions: {},
          imageUrl: uploaded.url,
          mediaType: 'image',
          achievementKey: scopedKey,
          ...(uploaded.cloudinaryPublicId
            ? { cloudinaryPublicId: uploaded.cloudinaryPublicId }
            : {}),
        };
        await addCommunityPostToFirestore(createdPost);
      }

      await prependCommunityPostInLocalCache(createdPost).catch(() => {});
      void api
        .emitNotification({
          event: 'ACHIEVEMENT_SHARED',
          postId: createdPost.id,
        })
        .catch(() => {});

      onSharedToConnect?.(createdPost);
      setConfirmShareOpen(false);
      setShareFeedback({
        type: 'success',
        text: 'Achievement Card posted to Connect!',
      });
    } catch (err: any) {
      setShareFeedback({
        type: 'error',
        text: err?.message || 'Unable to post achievement card to Connect.',
      });
    } finally {
      setIsSharing(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Verified Achievement Card"
      subtitle="Download as PNG or share your verified environmental impact in Community Connect"
      maxWidth="xl"
    >
      <div className="space-y-4">
        {shareFeedback && (
          <div
            className={`p-3 rounded-xl text-xs flex items-center gap-2 border ${
              shareFeedback.type === 'success'
                ? 'bg-[#dce8d8] border-[#c4d9bf] text-[#365646]'
                : 'bg-red-50 border-red-200 text-red-700'
            }`}
          >
            {shareFeedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-[#46705b] shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
            )}
            <span>{shareFeedback.text}</span>
          </div>
        )}

        <div className="rounded-2xl overflow-hidden border border-[#eadfce] bg-[#fbf7ed] flex items-center justify-center min-h-[200px]">
          {isGenerating ? (
            <div className="py-12 flex flex-col items-center gap-2 text-xs text-[#78675e]">
              <Loader2 className="w-6 h-6 text-[#e2a72e] animate-spin" />
              <span>Rendering achievement card...</span>
            </div>
          ) : cardDataUrl ? (
            <img
              src={cardDataUrl}
              alt="A-ReUse Achievement Card"
              className="w-full h-auto block"
            />
          ) : (
            <div className="py-10 text-xs text-[#78675e]">Card preview unavailable.</div>
          )}
        </div>

        {confirmShareOpen && (
          <div className="p-3.5 rounded-2xl bg-[#fbf7ed] border border-[#e2a72e] space-y-2.5">
            <div className="flex items-start gap-2 text-xs text-[#40281d]">
              <Award className="w-4 h-4 text-[#8b6508] shrink-0 mt-0.5" />
              <div>
                <strong>Post Achievement Card to Connect?</strong>
                <p className="text-[11px] text-[#5c463b] mt-0.5">
                  Your card image and verified stats will be published in the Community Connect feed as an Achievement post.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={isSharing}
                onClick={() => setConfirmShareOpen(false)}
                className="px-3 py-1.5 rounded-xl text-xs font-semibold text-[#78675e] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isSharing}
                onClick={handleConfirmShareToConnect}
                className="px-4 py-1.5 rounded-xl bg-[#46705b] hover:bg-[#365646] disabled:opacity-50 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                {isSharing ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Sharing...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Confirm &amp; Post</span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2 border-t border-[#eadfce]">
          <button
            type="button"
            disabled={!cardDataUrl || isGenerating}
            onClick={handleDownload}
            className="px-4 py-2 rounded-xl border border-[#eadfce] bg-[#fbf7ed] hover:bg-white disabled:opacity-50 text-xs font-bold text-[#40281d] flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-[#8b6508]" />
            <span>Download PNG</span>
          </button>

          <button
            type="button"
            disabled={!cardBlob || isGenerating || isSharing}
            onClick={() => setConfirmShareOpen(true)}
            className="px-4 py-2 rounded-xl bg-[#40281d] hover:bg-[#523325] disabled:opacity-50 text-[#fffdf8] text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <Share2 className="w-3.5 h-3.5 text-[#e2a72e]" />
            <span>Post to Connect</span>
          </button>
        </div>
      </div>
    </Modal>
  );
};
