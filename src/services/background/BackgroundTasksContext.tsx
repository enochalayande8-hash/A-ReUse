import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  Challenge,
  CommunityPost,
  ProofSubmission,
  SubmissionCategory,
  User,
  MasterChallengeRegistration,
} from '../../types';
import { api } from '../api';
import { auth } from '../firebase/firebaseConfig';
import {
  addCommunityPostToFirestore,
  createNotificationInFirestore,
  createSubmissionInFirestore,
  fetchAdminsFromFirestore,
  fetchMyMasterChallengeRegistrationsFromFirestore,
  invalidateFirestoreCache,
} from '../firebase/firestoreService';
import {
  INELIGIBLE_CHALLENGE_MESSAGE,
  isChallengeActive,
  isMasterChallenge,
} from '../../utils/challengeUtils';
import {
  compressImageFile,
  compressVideoIfNeeded,
  dataUrlToBlob,
} from '../../utils/mediaCompression';
import { CheckCircle2, AlertCircle, Loader2, X, ArrowUpRight } from 'lucide-react';

export type BackgroundTaskStage =
  | 'compressing'
  | 'uploading'
  | 'publishing'
  | 'completed'
  | 'failed';

export interface BackgroundTask {
  id: string;
  kind: 'connect_post' | 'proof_submit' | 'profile_photo';
  originTab: 'connect' | 'proof' | 'profile';
  title: string;
  stage: BackgroundTaskStage;
  progress: number;
  detail: string;
  error?: string;
  createdAt: number;
}

export interface ConnectPostTaskInput {
  title: string;
  content: string;
  category: 'CAMPAIGN' | 'DISCUSSION' | 'ACHIEVEMENT' | 'INITIATIVE';
  imageBlob?: Blob | null;
  imageDataUrl?: string | null;
  videoFile?: File | null;
  user: User;
  onPostCreatedOptimistic?: (post: CommunityPost) => void;
  onCompletedRefresh?: () => void;
}

export interface ProofSubmissionTaskInput {
  actionType: string;
  description: string;
  submissionCategory: SubmissionCategory;
  challenge: Challenge | null;
  evidenceType: 'image' | 'video';
  evidenceUrl: string;
  imageBlob?: Blob | null;
  imageDataUrl?: string | null;
  videoFile?: File | null;
  user: User;
  onCompletedRefresh?: () => void;
}

export interface ProfilePhotoTaskInput {
  file: File;
  user: User;
  applyImmediateSave: boolean;
  updateProfile: (
    fullNameOrUpdates?: string,
    profileImageUrl?: string,
    bio?: string
  ) => Promise<void>;
  onUrlReady?: (url: string) => void;
  onSuccessMessage?: (msg: string) => void;
  onErrorMessage?: (msg: string) => void;
}

interface BackgroundTasksContextValue {
  tasks: BackgroundTask[];
  activeTasksCount: number;
  startConnectPostPublish: (input: ConnectPostTaskInput) => string;
  startProofSubmission: (input: ProofSubmissionTaskInput) => string;
  startProfilePhotoUpload: (input: ProfilePhotoTaskInput) => string;
  dismissTask: (taskId: string) => void;
}

const BackgroundTasksContext = createContext<BackgroundTasksContextValue | undefined>(undefined);

const isSafeRemoteMediaUrl = (url?: string | null): boolean => {
  if (!url || typeof url !== 'string') return false;
  return /^https?:\/\//i.test(url.trim());
};

export const BackgroundTasksProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [tasks, setTasks] = useState<BackgroundTask[]>([]);
  const timersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  const clearAutoDismiss = (id: string) => {
    if (timersRef.current[id]) {
      clearTimeout(timersRef.current[id]);
      delete timersRef.current[id];
    }
  };

  useEffect(() => {
    return () => {
      Object.values(timersRef.current).forEach((t) => clearTimeout(t));
    };
  }, []);

  const scheduleAutoDismiss = useCallback((id: string, delayMs = 6000) => {
    clearAutoDismiss(id);
    timersRef.current[id] = setTimeout(() => {
      setTasks((prev) => prev.filter((t) => t.id !== id));
      delete timersRef.current[id];
    }, delayMs);
  }, []);

  const updateTask = useCallback((id: string, patch: Partial<BackgroundTask>) => {
    setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  const dismissTask = useCallback((taskId: string) => {
    clearAutoDismiss(taskId);
    setTasks((prev) => prev.filter((t) => t.id !== taskId));
  }, []);

  const uploadVideoWithCompression = useCallback(
    async (
      taskId: string,
      videoFile: File,
      folderType: 'community' | 'proof'
    ): Promise<{ url: string; cloudinaryPublicId?: string }> => {
      updateTask(taskId, {
        stage: 'compressing',
        progress: 5,
        detail: 'Preparing video...',
      });

      const compressed = await compressVideoIfNeeded(videoFile, (pct) => {
        updateTask(taskId, {
          stage: 'compressing',
          progress: Math.max(5, Math.min(99, pct)),
          detail: `Compressing video (${pct}%)...`,
        });
      });

      updateTask(taskId, {
        stage: 'uploading',
        progress: 5,
        detail: compressed.wasCompressed
          ? `Uploading compressed video (${compressed.finalSizeMb} MB)...`
          : `Uploading video (${compressed.finalSizeMb} MB)...`,
      });

      try {
        const uploaded = await api.uploadMediaFast(compressed.file, {
          resourceType: 'video',
          folderType,
          onProgress: (pct) => {
            updateTask(taskId, {
              stage: 'uploading',
              progress: pct,
              detail: `Uploading video (${pct}%)...`,
            });
          },
        });
        return { url: uploaded.url, cloudinaryPublicId: uploaded.cloudinaryPublicId };
      } catch (uploadErr: any) {
        throw new Error(
          uploadErr?.message ||
            'Cloudinary video upload failed. Please check your connection and try again.'
        );
      }
    },
    [updateTask]
  );

  const startConnectPostPublish = useCallback(
    (input: ConnectPostTaskInput): string => {
      const taskId = `bg_post_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const initialTask: BackgroundTask = {
        id: taskId,
        kind: 'connect_post',
        originTab: 'connect',
        title: input.title.trim() || 'Community Post',
        stage: input.videoFile ? 'compressing' : input.imageBlob || input.imageDataUrl ? 'uploading' : 'publishing',
        progress: 5,
        detail: input.videoFile
          ? 'Compressing video...'
          : input.imageBlob || input.imageDataUrl
          ? 'Uploading photo...'
          : 'Publishing post...',
        createdAt: Date.now(),
      };

      setTasks((prev) => [initialTask, ...prev.slice(0, 4)]);

      void (async () => {
        try {
          const { title, content, category, imageBlob, imageDataUrl, videoFile, user } = input;
          const activeUserId = auth?.currentUser?.uid || user.id;
          const userAvatar = user.profileImageUrl || user.avatarUrl;

          let attachedVideoUrl: string | undefined;
          let attachedImageUrl: string | undefined = isSafeRemoteMediaUrl(imageDataUrl)
            ? imageDataUrl!.trim()
            : undefined;
          let uploadedCloudinaryPublicId: string | undefined;

          if (videoFile) {
            const vidRes = await uploadVideoWithCompression(taskId, videoFile, 'community');
            if (!isSafeRemoteMediaUrl(vidRes.url)) {
              throw new Error('Cloudinary did not return a valid video URL.');
            }
            attachedVideoUrl = vidRes.url;
            uploadedCloudinaryPublicId = vidRes.cloudinaryPublicId;
          } else if (imageBlob || (imageDataUrl && imageDataUrl.startsWith('data:image/'))) {
            updateTask(taskId, {
              stage: 'uploading',
              progress: 10,
              detail: 'Uploading photo...',
            });
            const blobToUpload = imageBlob || dataUrlToBlob(imageDataUrl!);
            const imgRes = await api.uploadMediaFast(blobToUpload, {
              resourceType: 'image',
              folderType: 'community',
              onProgress: (pct) => {
                updateTask(taskId, {
                  stage: 'uploading',
                  progress: pct,
                  detail: `Uploading photo to Cloudinary (${pct}%)...`,
                });
              },
            });
            if (!isSafeRemoteMediaUrl(imgRes.url)) {
              throw new Error('Cloudinary did not return a valid image URL.');
            }
            attachedImageUrl = imgRes.url;
            uploadedCloudinaryPublicId = imgRes.cloudinaryPublicId;
          }

          updateTask(taskId, {
            stage: 'publishing',
            progress: 96,
            detail: 'Publishing to Connect...',
          });

          const mediaType: 'image' | 'video' | undefined = attachedVideoUrl
            ? 'video'
            : attachedImageUrl
            ? 'image'
            : undefined;

          let createdPost: CommunityPost | null = null;
          try {
            const res = await api.createCommunityPost({
              title: title.trim(),
              content: content.trim(),
              category,
              imageUrl: attachedImageUrl,
              videoUrl: attachedVideoUrl,
              mediaType,
              ...(userAvatar ? { userProfileImageUrl: userAvatar } : {}),
              userMembershipCategory: user.membershipCategory,
            });
            if (res && res.post) {
              const resolvedPostAvatar =
                res.post.userProfileImageUrl || res.post.userAvatarUrl || userAvatar;
              createdPost = {
                ...res.post,
                userId: activeUserId,
                ...(resolvedPostAvatar
                  ? { userProfileImageUrl: resolvedPostAvatar, userAvatarUrl: resolvedPostAvatar }
                  : {}),
                ...(uploadedCloudinaryPublicId ? { cloudinaryPublicId: uploadedCloudinaryPublicId } : {}),
              } as CommunityPost;
              await addCommunityPostToFirestore(createdPost).catch(() => {});
            }
          } catch (apiErr) {
            console.warn('[Background] API post publish fallback to Firestore:', apiErr);
          }

          if (!createdPost) {
            const newPostId = 'post_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
            const newPost: CommunityPost = {
              id: newPostId,
              userId: activeUserId,
              userName: user.fullName || user.email.split('@')[0],
              userRole: user.role,
              userMembershipCategory: user.membershipCategory,
              userProfileImageUrl: userAvatar,
              title: title.trim(),
              content: content.trim(),
              category,
              createdAt: new Date().toISOString(),
              likesCount: 0,
              isPinned: false,
              reactions: {},
              ...(attachedImageUrl ? { imageUrl: attachedImageUrl } : {}),
              ...(attachedVideoUrl ? { videoUrl: attachedVideoUrl } : {}),
              ...(mediaType ? { mediaType } : {}),
              ...(uploadedCloudinaryPublicId ? { cloudinaryPublicId: uploadedCloudinaryPublicId } : {}),
            };
            await addCommunityPostToFirestore(newPost);
            createdPost = newPost;
          }

          if (createdPost) {
            api
              .emitNotification({
                event: 'COMMUNITY_POST',
                postId: createdPost.id,
              })
              .catch(async () => {
                await createNotificationInFirestore({
                  id: `notif_ALL_post_${createdPost!.id}`,
                  userId: 'ALL',
                  actorUid: activeUserId,
                  title: `${createdPost!.userName} shared a community update 💬`,
                  message: `"${createdPost!.title}"`,
                  type: 'COMMUNITY_POST',
                  read: false,
                  readBy: [activeUserId],
                  createdAt: new Date().toISOString(),
                  linkTab: 'connect',
                  actionLabel: 'View Discussion',
                  eventKey: `post_${createdPost!.id}`,
                  metadata: { postId: createdPost!.id },
                });
              });
            input.onPostCreatedOptimistic?.(createdPost);
          }
          input.onCompletedRefresh?.();

          updateTask(taskId, {
            stage: 'completed',
            progress: 100,
            detail: 'Published to Connect!',
          });
          scheduleAutoDismiss(taskId, 6000);
        } catch (err: any) {
          updateTask(taskId, {
            stage: 'failed',
            progress: 0,
            detail: 'Publish failed',
            error: err?.message || 'Unable to publish post.',
          });
        }
      })();

      return taskId;
    },
    [scheduleAutoDismiss, updateTask, uploadVideoWithCompression]
  );

  const startProofSubmission = useCallback(
    (input: ProofSubmissionTaskInput): string => {
      const taskId = `bg_proof_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const isChallengeSubmission = input.submissionCategory === 'CHALLENGE' && Boolean(input.challenge);
      const taskTitle = isChallengeSubmission && input.challenge
        ? input.challenge.title
        : 'Environmental Action Proof';

      const initialTask: BackgroundTask = {
        id: taskId,
        kind: 'proof_submit',
        originTab: 'proof',
        title: taskTitle,
        stage: input.videoFile ? 'compressing' : input.imageBlob || input.imageDataUrl ? 'uploading' : 'publishing',
        progress: 5,
        detail: input.videoFile
          ? 'Compressing video proof...'
          : input.imageBlob || input.imageDataUrl
          ? 'Uploading photo proof...'
          : 'Submitting proof...',
        createdAt: Date.now(),
      };

      setTasks((prev) => [initialTask, ...prev.slice(0, 4)]);

      void (async () => {
        try {
          const {
            actionType,
            description,
            challenge,
            evidenceType,
            evidenceUrl,
            imageBlob,
            imageDataUrl,
            videoFile,
            user,
          } = input;
          const activeUserId = auth?.currentUser?.uid || user.id;

          let finalEvidenceUrl = evidenceUrl.trim();
          let finalVideoUrl: string | undefined;
          let uploadedProofImageUrl: string | undefined;
          let uploadedCloudinaryPublicId: string | undefined;

          if (evidenceType === 'video') {
            if (videoFile) {
              const vidRes = await uploadVideoWithCompression(taskId, videoFile, 'proof');
              if (!isSafeRemoteMediaUrl(vidRes.url)) {
                throw new Error('Cloudinary did not return a valid video URL.');
              }
              finalVideoUrl = vidRes.url;
              finalEvidenceUrl = vidRes.url;
              uploadedCloudinaryPublicId = vidRes.cloudinaryPublicId;
            } else {
              if (!isSafeRemoteMediaUrl(finalEvidenceUrl)) {
                throw new Error('Please upload a video clip or provide a valid HTTPS video URL.');
              }
              finalVideoUrl = finalEvidenceUrl;
            }
          } else if (imageBlob || (imageDataUrl && imageDataUrl.startsWith('data:image/'))) {
            updateTask(taskId, {
              stage: 'uploading',
              progress: 10,
              detail: 'Uploading proof photo...',
            });
            const blobToUpload = imageBlob || dataUrlToBlob(imageDataUrl!);
            const imgRes = await api.uploadMediaFast(blobToUpload, {
              resourceType: 'image',
              folderType: 'proof',
              onProgress: (pct) => {
                updateTask(taskId, {
                  stage: 'uploading',
                  progress: pct,
                  detail: `Uploading proof photo to Cloudinary (${pct}%)...`,
                });
              },
            });
            if (!isSafeRemoteMediaUrl(imgRes.url)) {
              throw new Error('Cloudinary did not return a valid image URL.');
            }
            finalEvidenceUrl = imgRes.url;
            uploadedProofImageUrl = imgRes.url;
            uploadedCloudinaryPublicId = imgRes.cloudinaryPublicId;
          } else if (!isSafeRemoteMediaUrl(finalEvidenceUrl)) {
            throw new Error('Please upload a photo or provide a valid HTTPS image URL.');
          }

          if (!isSafeRemoteMediaUrl(finalEvidenceUrl)) {
            throw new Error('Media must be uploaded to Cloudinary before saving.');
          }

          let masterReg: MasterChallengeRegistration | null = null;
          if (isChallengeSubmission && challenge) {
            if (!isChallengeActive(challenge)) {
              throw new Error(
                isMasterChallenge(challenge)
                  ? 'This Master Challenge has expired or is not currently active.'
                  : 'This challenge is not currently active.'
              );
            }
            if (isMasterChallenge(challenge)) {
              try {
                const regRes = await api.getMyMasterChallengeRegistrations(challenge.id);
                masterReg =
                  regRes.registration ||
                  regRes.registrations?.find((r) => r.challengeId === challenge.id) ||
                  null;
              } catch {
                const regs = await fetchMyMasterChallengeRegistrationsFromFirestore(activeUserId);
                masterReg = regs.find((r) => r.challengeId === challenge.id) || null;
              }
              if (!masterReg) {
                throw new Error(
                  'You must register for this Master Challenge with a valid Secret Group ID before submitting.'
                );
              }
            }
          }

          updateTask(taskId, {
            stage: 'publishing',
            progress: 96,
            detail: 'Submitting for verification...',
          });

          let submissionRecord: ProofSubmission | null = null;
          let successDetail =
            isChallengeSubmission && challenge?.peerReviewEnabled === true
              ? 'Submitted! Entered Peer Review.'
              : 'Proof submitted for review!';

          try {
            const res = await api.submitProof({
              actionType,
              description: description.trim(),
              evidenceUrl: finalEvidenceUrl,
              proofImageUrl: uploadedProofImageUrl,
              videoUrl: finalVideoUrl,
              mediaType: evidenceType,
              cloudinaryPublicId: uploadedCloudinaryPublicId,
              submissionCategory: isChallengeSubmission ? 'CHALLENGE' : 'PERSONAL',
              ...(isChallengeSubmission && challenge
                ? { challengeId: challenge.id, challengeTitle: challenge.title }
                : {}),
            });
            if (res && res.submission) {
              submissionRecord = {
                ...res.submission,
                userId: activeUserId,
                ...(masterReg
                  ? {
                      isMasterChallenge: true,
                      masterGroupId: masterReg.groupRecordId,
                      masterGroupName: masterReg.groupName,
                    }
                  : {}),
              };
              if (res.message) successDetail = res.message;
              await createSubmissionInFirestore(submissionRecord).catch(() => {});
            }
          } catch (apiErr: any) {
            const msg = String(apiErr?.message || '');
            if (
              msg === INELIGIBLE_CHALLENGE_MESSAGE ||
              msg.includes('eligible') ||
              msg.includes('expired') ||
              msg.includes('Secret Group ID')
            ) {
              throw apiErr;
            }
            console.warn('[Background] Proof API fallback to Firestore:', apiErr);
          }

          if (!submissionRecord) {
            const newSubId = 'sub_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
            const newSubmission: ProofSubmission = {
              id: newSubId,
              userId: activeUserId,
              userName: user.fullName || user.email.split('@')[0],
              userEmail: user.email,
              ...(user.profileImageUrl || user.avatarUrl
                ? { userProfileImageUrl: user.profileImageUrl || user.avatarUrl }
                : {}),
              actionType: actionType as any,
              submissionCategory: isChallengeSubmission ? 'CHALLENGE' : 'PERSONAL',
              ...(isChallengeSubmission && challenge
                ? {
                    challengeId: challenge.id,
                    challengeTitle: challenge.title,
                    originalChallengePoints: challenge.pointsReward,
                    ...(masterReg
                      ? {
                          isMasterChallenge: true,
                          masterGroupId: masterReg.groupRecordId,
                          masterGroupName: masterReg.groupName,
                        }
                      : {}),
                    peerReviewEnabled: challenge.peerReviewEnabled === true,
                    peerReviewStatus: challenge.peerReviewEnabled === true
                      ? 'PENDING_REVIEWS'
                      : 'NOT_APPLICABLE',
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
              description: description.trim(),
              evidenceUrl: finalEvidenceUrl,
              proofImageUrl: uploadedProofImageUrl,
              videoUrl: finalVideoUrl,
              mediaType: evidenceType,
              cloudinaryPublicId: uploadedCloudinaryPublicId,
              submittedAt: new Date().toISOString(),
              status: 'PENDING',
              pointsAwarded: 0,
              bagsAvoided: 0,
              co2eGramsMin: 0,
              co2eGramsMax: 0,
              pointsEntitlementStatus: 'NONE',
              creditedPoints: 0,
              deductedPoints: 0,
              currentPointsEntitlement: 0,
            };

            const isPeerReviewChallenge =
              isChallengeSubmission && newSubmission.peerReviewEnabled === true;

            await createSubmissionInFirestore(newSubmission, true);
            await createNotificationInFirestore({
              id: `notif_${newSubmission.userId}_sub_${newSubmission.id}`,
              userId: newSubmission.userId,
              title: isPeerReviewChallenge
                ? 'Challenge Proof Entered Peer Review ⚖️'
                : 'Proof Submitted for Review 📸',
              message: isPeerReviewChallenge
                ? `Your submission for "${newSubmission.challengeTitle || 'challenge'}" is live! Remember to review at least 5 peers' submissions to unlock your points.`
                : newSubmission.submissionCategory === 'PERSONAL'
                ? `Your ${newSubmission.actionType.replace(/_/g, ' ').toLowerCase()} evidence is queued for peer or administrator review.`
                : `Your ${newSubmission.actionType.replace(/_/g, ' ').toLowerCase()} evidence is queued for administrator review.`,
              type: isPeerReviewChallenge ? 'PEER_REVIEW_OBLIGATION' : 'ACTION_SUBMITTED',
              read: false,
              createdAt: new Date().toISOString(),
              linkTab: isPeerReviewChallenge ? 'challenges' : 'proof',
              actionLabel: isPeerReviewChallenge ? 'Review Peers' : 'View Submissions',
              eventKey: `sub_self_${newSubmission.id}`,
              metadata: { submissionId: newSubmission.id },
            });

            if (!isPeerReviewChallenge) {
              const activeAdmins = await fetchAdminsFromFirestore().catch(() => []);
              const notifiedIds = new Set<string>();
              for (const adm of activeAdmins) {
                if (
                  adm.status === 'ACTIVE' &&
                  adm.userId &&
                  adm.userId !== newSubmission.userId &&
                  !notifiedIds.has(adm.userId)
                ) {
                  notifiedIds.add(adm.userId);
                  await createNotificationInFirestore({
                    id: `notif_${adm.userId}_sub_${newSubmission.id}`,
                    userId: adm.userId,
                    title: 'New Proof Submission to Review 📋',
                    message: `${newSubmission.userName} submitted ${newSubmission.actionType.replace(/_/g, ' ').toLowerCase()} proof.`,
                    type: 'ACTION_SUBMITTED',
                    read: false,
                    createdAt: new Date().toISOString(),
                    linkTab: 'admin-reviews',
                    actionLabel: 'Review Proof',
                    eventKey: `sub_admin_${adm.userId}_${newSubmission.id}`,
                    metadata: { submissionId: newSubmission.id },
                  });
                }
              }
            }
            submissionRecord = newSubmission;
          }

          if (submissionRecord) {
            void api
              .recordFingerprint({
                submissionId: submissionRecord.id,
                mediaUrl: finalEvidenceUrl,
                mediaType: evidenceType,
                submissionCategory: submissionRecord.submissionCategory,
                challengeId: submissionRecord.challengeId,
                challengeTitle: submissionRecord.challengeTitle,
                cloudinaryPublicId: uploadedCloudinaryPublicId,
              })
              .then((fpRes) => {
                if (fpRes?.integrityFlag?.matchFound) {
                  input.onCompletedRefresh?.();
                }
              })
              .catch(() => {});
          }

          input.onCompletedRefresh?.();
          updateTask(taskId, {
            stage: 'completed',
            progress: 100,
            detail: successDetail,
          });
          scheduleAutoDismiss(taskId, 6000);
        } catch (err: any) {
          updateTask(taskId, {
            stage: 'failed',
            progress: 0,
            detail: 'Submission failed',
            error: err?.message || 'Failed to submit proof.',
          });
        }
      })();

      return taskId;
    },
    [scheduleAutoDismiss, updateTask, uploadVideoWithCompression]
  );

  const startProfilePhotoUpload = useCallback(
    (input: ProfilePhotoTaskInput): string => {
      const taskId = `bg_avatar_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setTasks((prev) => [
        {
          id: taskId,
          kind: 'profile_photo',
          originTab: 'profile',
          title: 'Profile Photo',
          stage: 'uploading',
          progress: 10,
          detail: 'Optimizing & uploading photo...',
          createdAt: Date.now(),
        },
        ...prev.slice(0, 4),
      ]);

      void (async () => {
        try {
          const compressed = await compressImageFile(input.file, 600, 0.85);
          const uploaded = await api.uploadMediaFast(compressed.blob, {
            resourceType: 'image',
            folderType: 'profile',
            onProgress: (pct) => {
              updateTask(taskId, {
                stage: 'uploading',
                progress: pct,
                detail: `Uploading photo to Cloudinary (${pct}%)...`,
              });
            },
          });
          const finalPhotoUrl = uploaded.url;
          if (!isSafeRemoteMediaUrl(finalPhotoUrl)) {
            throw new Error('Cloudinary did not return a valid profile photo URL.');
          }

          input.onUrlReady?.(finalPhotoUrl);

          if (input.applyImmediateSave) {
            updateTask(taskId, {
              stage: 'publishing',
              progress: 96,
              detail: 'Saving profile picture...',
            });
            await input.updateProfile(input.user.fullName, finalPhotoUrl, input.user.bio);
            invalidateFirestoreCache('registeredUsers');
            invalidateFirestoreCache('leaderboard');
            invalidateFirestoreCache('communityPosts');
            input.onSuccessMessage?.('Profile picture updated successfully!');
          }

          updateTask(taskId, {
            stage: 'completed',
            progress: 100,
            detail: 'Profile photo updated!',
          });
          scheduleAutoDismiss(taskId, 4000);
        } catch (err: any) {
          const errMsg = err?.message || 'Failed to upload profile photo.';
          input.onErrorMessage?.(errMsg);
          updateTask(taskId, {
            stage: 'failed',
            progress: 0,
            detail: 'Upload failed',
            error: errMsg,
          });
        }
      })();

      return taskId;
    },
    [scheduleAutoDismiss, updateTask]
  );

  const activeTasksCount = tasks.filter(
    (t) => t.stage === 'compressing' || t.stage === 'uploading' || t.stage === 'publishing'
  ).length;

  return (
    <BackgroundTasksContext.Provider
      value={{
        tasks,
        activeTasksCount,
        startConnectPostPublish,
        startProofSubmission,
        startProfilePhotoUpload,
        dismissTask,
      }}
    >
      {children}
    </BackgroundTasksContext.Provider>
  );
};

export const useBackgroundTasks = () => {
  const ctx = useContext(BackgroundTasksContext);
  if (!ctx) {
    throw new Error('useBackgroundTasks must be used within a BackgroundTasksProvider');
  }
  return ctx;
};

export const BackgroundTaskToaster: React.FC<{
  onNavigateTab: (tab: string) => void;
}> = ({ onNavigateTab }) => {
  const { tasks, dismissTask } = useBackgroundTasks();

  if (tasks.length === 0) return null;

  return (
    <div className="fixed bottom-20 lg:bottom-5 right-3 sm:right-5 z-40 w-[calc(100vw-1.5rem)] max-w-xs sm:max-w-sm space-y-2 pointer-events-none">
      {tasks.map((task) => {
        const isActive =
          task.stage === 'compressing' ||
          task.stage === 'uploading' ||
          task.stage === 'publishing';
        const isFailed = task.stage === 'failed';
        const isDone = task.stage === 'completed';

        return (
          <div
            key={task.id}
            className={`pointer-events-auto rounded-2xl p-3 shadow-lg border backdrop-blur-xs transition-all ${
              isFailed
                ? 'bg-red-50/95 border-red-200 text-red-900'
                : isDone
                ? 'bg-[#f4f8f3]/95 border-[#c4d9bf] text-[#2f4d3e]'
                : 'bg-[#fffdf8]/95 border-[#e8ce82] text-[#40281d]'
            }`}
          >
            <div className="flex items-start gap-2.5">
              <div className="mt-0.5 shrink-0">
                {isActive && <Loader2 className="w-4 h-4 text-[#8b6508] animate-spin" />}
                {isDone && <CheckCircle2 className="w-4 h-4 text-[#46705b]" />}
                {isFailed && <AlertCircle className="w-4 h-4 text-red-600" />}
              </div>

              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-bold truncate">{task.title}</p>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => onNavigateTab(task.originTab)}
                      className="text-[10px] font-bold px-1.5 py-0.5 rounded-lg bg-black/5 hover:bg-black/10 flex items-center gap-0.5 cursor-pointer"
                      title="Go to section"
                    >
                      <span>View</span>
                      <ArrowUpRight className="w-2.5 h-2.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => dismissTask(task.id)}
                      className="p-0.5 rounded-lg hover:bg-black/10 cursor-pointer"
                      aria-label="Dismiss"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <p className="text-[11px] opacity-85 mt-0.5 truncate">
                  {isFailed ? task.error || task.detail : task.detail}
                </p>

                {isActive && (
                  <div className="mt-2 h-1.5 w-full rounded-full bg-[#eadfce] overflow-hidden">
                    <div
                      className="h-full bg-[#e2a72e] transition-all duration-200 rounded-full"
                      style={{ width: `${Math.max(5, Math.min(100, task.progress))}%` }}
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};
