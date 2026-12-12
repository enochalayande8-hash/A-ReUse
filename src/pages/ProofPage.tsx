import React, { useState, useEffect, useRef } from 'react';
import {
  Challenge,
  MasterChallengeRegistration,
  ProofSubmission,
  SubmissionCategory,
} from '../types';
import { useAuth } from '../services/auth/AuthContext';
import { useBackgroundTasks } from '../services/background/BackgroundTasksContext';
import { api } from '../services/api';
import {
  editSubmissionInFirestore,
  fetchMyMasterChallengeRegistrationsFromFirestore,
} from '../services/firebase/firestoreService';
import { sanitizeMasterRegistrationsForCache } from '../utils/offlineSnapshotCache';
import { compressImageFile, dataUrlToBlob } from '../utils/mediaCompression';
import {
  attachTransientVideoFile,
  clearProofDraft,
  getUserActionQueue,
  isDeviceOnline,
  processSingleQueuedAction,
  readProofDraft,
  removeQueuedAction,
  saveProofDraft,
  StoredQueueItem,
  subscribeActionQueue,
  subscribeSyncStatus,
  updateQueuedActionStatus,
} from '../services/localFirst';
import { EmptyState } from '../components/EmptyState';
import { ImageModal } from '../components/ImageModal';
import { AchievementCardModal } from '../components/AchievementCardModal';
import {
  INELIGIBLE_CHALLENGE_MESSAGE,
  canParticipateOrSubmitChallenge,
  getMasterContainerId,
  isAnyMasterScopeChallenge,
  isChallengeActive,
  isUserEligibleForChallenge,
  formatEligibleCategoriesLabel,
  isMasterChallenge,
  isMasterHostedChildChallenge,
} from '../utils/challengeUtils';
import { getDailyEnvironmentalFact } from '../utils/environmentalEducation';
import {
  UploadCloud,
  CheckCircle2,
  Clock,
  XCircle,
  AlertCircle,
  FileText,
  Image as ImageIcon,
  ShieldAlert,
  Video,
  Film,
  Play,
  Award,
  Scale,
  RotateCcw,
  Pencil,
  X,
  Leaf,
  Share2,
  WifiOff,
  RefreshCw,
  Trash2,
} from 'lucide-react';

interface ProofPageProps {
  isActive?: boolean;
  userSubmissions?: ProofSubmission[];
  challenges?: Challenge[];
  masterRegistrations?: MasterChallengeRegistration[];
  isChallengesUnavailable?: boolean;
  preselectedChallengeId?: string | null;
  onClearPreselectedChallenge?: () => void;
  onSubmissionSuccess: () => void;
  onMasterRegistrationAdded?: (reg: MasterChallengeRegistration) => void;
  onNavigateToAuth: () => void;
}

export const ProofPage: React.FC<ProofPageProps> = ({
  isActive = true,
  userSubmissions = [],
  challenges = [],
  masterRegistrations: propMasterRegistrations,
  isChallengesUnavailable = false,
  preselectedChallengeId,
  onClearPreselectedChallenge,
  onSubmissionSuccess,
  onMasterRegistrationAdded,
  onNavigateToAuth,
}) => {
  const { user, isAuthenticated, refreshUser } = useAuth();
  const { tasks: bgTasks, startProofSubmission } = useBackgroundTasks();
  const activeProofTasks = bgTasks.filter(
    (t) =>
      t.kind === 'proof_submit' &&
      (t.stage === 'compressing' || t.stage === 'uploading' || t.stage === 'publishing')
  );
  const safeSubmissions = Array.isArray(userSubmissions) ? userSubmissions : [];
  const safeChallenges = Array.isArray(challenges) ? challenges : [];
  const activeChallenges = safeChallenges.filter((c) => {
    if (!isChallengeActive(c)) return false;
    if (isMasterHostedChildChallenge(c)) {
      const parentMaster = safeChallenges.find((m) => m.id === getMasterContainerId(c));
      return canParticipateOrSubmitChallenge(c, parentMaster).allowed;
    }
    return true;
  });

  // Form State
  const [submissionCategory, setSubmissionCategory] = useState<SubmissionCategory>(
    preselectedChallengeId ? 'CHALLENGE' : 'PERSONAL'
  );
  const [selectedChallengeId, setSelectedChallengeId] = useState<string>(
    preselectedChallengeId || (activeChallenges[0]?.id ?? '')
  );
  const [actionType, setActionType] = useState('USED_REUSABLE_BAG');
  const [description, setDescription] = useState('');
  const [evidenceType, setEvidenceType] = useState<'image' | 'video'>('image');
  const [evidenceUrl, setEvidenceUrl] = useState('');
  const [filePreview, setFilePreview] = useState<string | null>(null);
  const [imageBlob, setImageBlob] = useState<Blob | null>(null);
  const [videoPreview, setVideoPreview] = useState<string | null>(null);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoSizeMb, setVideoSizeMb] = useState<number | null>(null);
  const videoObjectUrlRef = useRef<string | null>(null);

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [lastSubmittedTaskId, setLastSubmittedTaskId] = useState<string | null>(null);
  const [previewModalSubmission, setPreviewModalSubmission] = useState<ProofSubmission | null>(null);

  // Inline Edit Submission State
  const [editingSubId, setEditingSubId] = useState<string | null>(null);
  const [editActionType, setEditActionType] = useState<ProofSubmission['actionType']>('USED_REUSABLE_BAG');
  const [editDescription, setEditDescription] = useState('');
  const [editMediaType, setEditMediaType] = useState<'image' | 'video'>('image');
  const [editImageBlob, setEditImageBlob] = useState<Blob | null>(null);
  const [editVideoFile, setEditVideoFile] = useState<File | null>(null);
  const [editMediaPreviewName, setEditMediaPreviewName] = useState<string | null>(null);
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [achievementSub, setAchievementSub] = useState<ProofSubmission | null>(null);
  const [masterRegs, setMasterRegs] = useState<MasterChallengeRegistration[]>(
    Array.isArray(propMasterRegistrations) ? propMasterRegistrations : []
  );
  const [inlineGroupCode, setInlineGroupCode] = useState('');
  const [joiningMasterGroup, setJoiningMasterGroup] = useState(false);
  const [masterJoinError, setMasterJoinError] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() => isDeviceOnline());
  const [queuedProofItems, setQueuedProofItems] = useState<StoredQueueItem[]>([]);
  const [retryingOpId, setRetryingOpId] = useState<string | null>(null);
  const draftHydratedUidRef = useRef<string>('');
  const justSubmittedRef = useRef<boolean>(false);
  const ecoFact = getDailyEnvironmentalFact(1);

  const refreshQueueList = (uid?: string | null) => {
    if (!uid) {
      setQueuedProofItems([]);
      return;
    }
    void getUserActionQueue(uid).then((items) => {
      setQueuedProofItems(items.filter((i) => i.kind === 'proof_submit' && i.status !== 'SUBMITTED'));
    });
  };

  useEffect(() => {
    const unsubSync = subscribeSyncStatus((snap) => setIsOnline(snap.isOnline));
    const unsubQueue = subscribeActionQueue(() => refreshQueueList(user?.id));
    return () => {
      unsubSync();
      unsubQueue();
    };
  }, [user?.id]);

  useEffect(() => {
    if (Array.isArray(propMasterRegistrations)) {
      setMasterRegs(propMasterRegistrations);
    }
  }, [propMasterRegistrations]);

  useEffect(() => {
    setEditingSubId(null);
    setEditError(null);
    setError(null);
    setSuccessMsg(null);
    setInlineGroupCode('');
    setMasterJoinError(null);
    setAchievementSub(null);
    setPreviewModalSubmission(null);
    refreshQueueList(isAuthenticated ? user?.id : null);

    const uid = isAuthenticated ? user?.id || '' : '';
    if (!uid) {
      draftHydratedUidRef.current = '';
      return;
    }

    if (draftHydratedUidRef.current !== uid) {
      draftHydratedUidRef.current = uid;
      const draft = readProofDraft(uid);
      if (draft) {
        if (!preselectedChallengeId) {
          setSubmissionCategory(draft.submissionCategory || 'PERSONAL');
          if (draft.selectedChallengeId) {
            setSelectedChallengeId(draft.selectedChallengeId);
          }
        }
        setActionType(draft.actionType || 'USED_REUSABLE_BAG');
        setDescription(draft.description || '');
        setEvidenceType(draft.evidenceType || 'image');
        setEvidenceUrl(draft.evidenceUrl || '');
        if (draft.imageDataUrl && draft.evidenceType === 'image') {
          setFilePreview(draft.imageDataUrl);
          if (draft.imageDataUrl.startsWith('data:image/')) {
            try {
              setImageBlob(dataUrlToBlob(draft.imageDataUrl));
            } catch {
              setImageBlob(null);
            }
          }
        }
      }
    }
  }, [user?.id, isAuthenticated, preselectedChallengeId]);

  useEffect(() => {
    if (!isAuthenticated || !user?.id || draftHydratedUidRef.current !== user.id) return;
    const hasContent = Boolean(
      description.trim() ||
        evidenceUrl.trim() ||
        filePreview ||
        (submissionCategory === 'CHALLENGE' && selectedChallengeId)
    );
    if (hasContent) {
      justSubmittedRef.current = false;
    } else if (justSubmittedRef.current) {
      return;
    }
    const timer = setTimeout(() => {
      if (!hasContent) {
        if (!justSubmittedRef.current) {
          clearProofDraft(user.id);
        }
        return;
      }
      saveProofDraft({
        uid: user.id,
        submissionCategory,
        selectedChallengeId,
        actionType,
        description,
        evidenceType,
        evidenceUrl,
        imageDataUrl: evidenceType === 'image' ? filePreview : null,
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [
    isAuthenticated,
    user?.id,
    submissionCategory,
    selectedChallengeId,
    actionType,
    description,
    evidenceType,
    evidenceUrl,
    filePreview,
  ]);

  useEffect(() => {
    return () => {
      if (videoObjectUrlRef.current) {
        URL.revokeObjectURL(videoObjectUrlRef.current);
        videoObjectUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (preselectedChallengeId) {
      setSubmissionCategory('CHALLENGE');
      setSelectedChallengeId(preselectedChallengeId);
      setError(null);
    }
  }, [preselectedChallengeId]);

  useEffect(() => {
    if (!lastSubmittedTaskId) return;
    const tracked = bgTasks.find((t) => t.id === lastSubmittedTaskId);
    if (!tracked) return;
    if (tracked.stage === 'failed') {
      setSuccessMsg(null);
      setError(tracked.error || 'Failed to submit proof media.');
      setLastSubmittedTaskId(null);
    } else if (tracked.stage === 'completed') {
      setLastSubmittedTaskId(null);
    }
  }, [bgTasks, lastSubmittedTaskId]);

  useEffect(() => {
    if (!isAuthenticated || !user?.id) {
      setMasterRegs([]);
      return;
    }
    if (!isActive || Array.isArray(propMasterRegistrations) || !isOnline) {
      return;
    }
    let cancelled = false;
    Promise.all([
      api.getMyMasterChallengeRegistrations().catch(() => null),
      fetchMyMasterChallengeRegistrationsFromFirestore(user.id).catch(() => [] as MasterChallengeRegistration[]),
    ]).then(([apiRes, fsRegs]) => {
      if (cancelled) return;
      const merged = new Map<string, MasterChallengeRegistration>();
      (apiRes?.registrations || []).forEach((r) => r?.challengeId && merged.set(r.challengeId, r));
      (fsRegs || []).forEach((r) => r?.challengeId && merged.set(r.challengeId, r));
      setMasterRegs(Array.from(merged.values()));
    });
    return () => {
      cancelled = true;
    };
  }, [isActive, isAuthenticated, user?.id, propMasterRegistrations, isOnline]);

  const selectedChallenge =
    submissionCategory === 'CHALLENGE'
      ? activeChallenges.find((c) => c.id === selectedChallengeId) || activeChallenges[0] || null
      : null;

  const isSelectedMasterScope = isAnyMasterScopeChallenge(selectedChallenge);
  const selectedMasterContainerId = getMasterContainerId(selectedChallenge);
  const parentMasterChallenge =
    isMasterHostedChildChallenge(selectedChallenge) && selectedMasterContainerId
      ? safeChallenges.find((c) => c.id === selectedMasterContainerId) || null
      : null;
  const selectedMasterReg =
    isSelectedMasterScope && selectedMasterContainerId
      ? masterRegs.find((r) => r.challengeId === selectedMasterContainerId) || null
      : null;

  const isEligibleForSelectedChallenge =
    submissionCategory !== 'CHALLENGE' ||
    !selectedChallenge ||
    !isAuthenticated ||
    isUserEligibleForChallenge(user, selectedChallenge);

  const handleJoinMasterChallengeInline = async () => {
    const containerId = getMasterContainerId(selectedChallenge);
    if (!selectedChallenge || !containerId || !inlineGroupCode.trim()) {
      setMasterJoinError('Please enter your institution or group Secret Group ID.');
      return;
    }
    setJoiningMasterGroup(true);
    setMasterJoinError(null);
    try {
      const res = await api.registerForMasterChallenge(containerId, inlineGroupCode.trim());
      if (res?.registration) {
        setMasterRegs((prev) => {
          const next = [
            ...prev.filter((r) => r.challengeId !== res.registration.challengeId),
            res.registration,
          ];
          if (user?.id && typeof window !== 'undefined') {
            try {
              window.localStorage.setItem(
                `areuse_master_regs_${user.id}`,
                JSON.stringify(sanitizeMasterRegistrationsForCache(next))
              );
            } catch {
              // ignore storage quota errors
            }
          }
          return next;
        });
        onMasterRegistrationAdded?.(res.registration);
        setInlineGroupCode('');
        setError(null);
      }
    } catch (err: any) {
      setMasterJoinError(err?.message || 'Unable to verify Group ID.');
    } finally {
      setJoiningMasterGroup(false);
    }
  };

  // Image File upload handler
  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const isImageFile =
      file.type.startsWith('image/') ||
      /\.(jpe?g|png|webp|gif|heic|heif)$/i.test(file.name);
    if (!isImageFile) {
      setError('Please select an image file (JPEG, PNG, WebP).');
      return;
    }

    if (file.size > 15 * 1024 * 1024) {
      setError('Image file size must be less than 15MB.');
      return;
    }

    try {
      const compressed = await compressImageFile(file, 1000, 0.8);
      setFilePreview(compressed.dataUrl);
      setImageBlob(compressed.blob);
      setEvidenceUrl(compressed.dataUrl);
      setError(null);
    } catch {
      setError('Failed to process image file.');
    }
  };

  // Video File upload handler (instant object URL preview; compressed & uploaded in background on submit)
  const handleVideoFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const isVideoFile =
      file.type.startsWith('video/') ||
      /\.(mp4|webm|mov|m4v|3gp|ogg|mkv)$/i.test(file.name);
    if (!isVideoFile) {
      setError('Please select a video file (MP4, WebM, MOV).');
      return;
    }

    const sizeMb = file.size / (1024 * 1024);
    if (sizeMb > 35) {
      setError(`Video file is ${sizeMb.toFixed(1)}MB. Maximum allowed video size is 35MB.`);
      return;
    }

    if (videoObjectUrlRef.current) {
      URL.revokeObjectURL(videoObjectUrlRef.current);
      videoObjectUrlRef.current = null;
    }
    const objectUrl = URL.createObjectURL(file);
    videoObjectUrlRef.current = objectUrl;

    setVideoFile(file);
    setVideoPreview(objectUrl);
    setEvidenceUrl('');
    setVideoSizeMb(Math.round(sizeMb * 10) / 10);
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthenticated || !user) {
      setError('You must be logged in to submit proof.');
      return;
    }

    if (submissionCategory === 'CHALLENGE') {
      if (!selectedChallenge || !isChallengeActive(selectedChallenge)) {
        setError('Please select an active challenge or switch to Personal Environmental Activity.');
        return;
      }
      const participationCheck = canParticipateOrSubmitChallenge(
        selectedChallenge,
        parentMasterChallenge
      );
      if (!participationCheck.allowed) {
        setError(
          participationCheck.reason ||
            'Please select an active challenge or switch to Personal Environmental Activity.'
        );
        return;
      }
      if (!isUserEligibleForChallenge(user, selectedChallenge)) {
        setError(INELIGIBLE_CHALLENGE_MESSAGE);
        return;
      }
      if (isSelectedMasterScope && !selectedMasterReg) {
        setError('Please enter your Secret Group ID to join this Master Challenge before submitting proof.');
        return;
      }
    }

    if (!description.trim()) {
      setError('Please provide a brief description of where and how you performed the action.');
      return;
    }

    if (evidenceType === 'image' && !evidenceUrl.trim() && !filePreview) {
      setError('Please upload a photo or provide an evidence image URL.');
      return;
    }

    if (evidenceType === 'video' && !evidenceUrl.trim() && !videoFile) {
      setError('Please upload a video clip or provide an evidence video URL.');
      return;
    }

    setIsLoading(true);
    setError(null);
    setSuccessMsg(null);

    const attachedVideoFile = evidenceType === 'video' ? videoFile : null;
    const taskId = startProofSubmission({
      actionType,
      description: description.trim(),
      submissionCategory,
      challenge: submissionCategory === 'CHALLENGE' ? selectedChallenge : null,
      parentMasterChallenge: submissionCategory === 'CHALLENGE' ? parentMasterChallenge : null,
      evidenceType,
      evidenceUrl: evidenceUrl.trim(),
      imageBlob: evidenceType === 'image' ? imageBlob : null,
      imageDataUrl: evidenceType === 'image' ? filePreview : null,
      videoFile: attachedVideoFile,
      user,
      onCompletedRefresh: () => {
        onSubmissionSuccess();
      },
    });
    setLastSubmittedTaskId(taskId);

    justSubmittedRef.current = true;
    if (videoObjectUrlRef.current) {
      URL.revokeObjectURL(videoObjectUrlRef.current);
      videoObjectUrlRef.current = null;
    }
    setDescription('');
    setEvidenceUrl('');
    setFilePreview(null);
    setImageBlob(null);
    setVideoPreview(null);
    setVideoFile(null);
    setVideoSizeMb(null);
    setIsLoading(false);
    onClearPreselectedChallenge?.();
    setSuccessMsg(
      !isDeviceOnline()
        ? 'Saved offline — your proof will upload and enter review automatically once connected. Points are never awarded offline.'
        : attachedVideoFile
        ? 'Your proof video is compressing and submitting in the background — you can switch tabs freely.'
        : 'Submitting your proof in the background...'
    );
  };

  const handleRetryQueuedProof = async (item: StoredQueueItem) => {
    if (!isDeviceOnline()) return;
    setRetryingOpId(item.operationId);
    try {
      const ok = await processSingleQueuedAction(item);
      if (ok) {
        onSubmissionSuccess();
        void refreshUser();
      }
    } finally {
      setRetryingOpId(null);
      refreshQueueList(user?.id);
    }
  };

  const handleReattachQueuedVideo = async (
    item: StoredQueueItem,
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    attachTransientVideoFile(item.operationId, file);
    const updated = await updateQueuedActionStatus(
      item.operationId,
      isDeviceOnline() ? 'SAVED_LOCALLY' : 'WAITING_FOR_CONNECTION',
      { lastError: '' }
    );
    if (updated && isDeviceOnline()) {
      await handleRetryQueuedProof(updated);
    }
  };

  const handleOpenEdit = (sub: ProofSubmission) => {
    setEditingSubId(sub.id);
    setEditActionType(sub.actionType);
    setEditDescription(sub.description || '');
    setEditMediaType(sub.mediaType === 'video' || sub.videoUrl ? 'video' : 'image');
    setEditImageBlob(null);
    setEditVideoFile(null);
    setEditMediaPreviewName(null);
    setEditError(null);
  };

  const handleCancelEdit = () => {
    setEditingSubId(null);
    setEditImageBlob(null);
    setEditVideoFile(null);
    setEditMediaPreviewName(null);
    setEditError(null);
  };

  const handleEditFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setEditError(null);

    if (file.type.startsWith('video/') || /\.(mp4|webm|mov|m4v|3gp|ogg|mkv)$/i.test(file.name)) {
      if (file.size > 35 * 1024 * 1024) {
        setEditError('Video file must be under 35MB.');
        return;
      }
      setEditMediaType('video');
      setEditVideoFile(file);
      setEditImageBlob(null);
      setEditMediaPreviewName(file.name);
      return;
    }

    if (file.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|heic|heif)$/i.test(file.name)) {
      if (file.size > 15 * 1024 * 1024) {
        setEditError('Image file size must be less than 15MB.');
        return;
      }
      try {
        const compressed = await compressImageFile(file, 1000, 0.8);
        setEditMediaType('image');
        setEditImageBlob(compressed.blob);
        setEditVideoFile(null);
        setEditMediaPreviewName(file.name);
      } catch {
        setEditError('Failed to process selected photo.');
      }
      return;
    }

    setEditError('Please select a valid photo or video file.');
  };

  const handleSaveEdit = async (sub: ProofSubmission) => {
    if (!user) return;
    if (!editDescription.trim()) {
      setEditError('Description cannot be empty.');
      return;
    }
    setIsSavingEdit(true);
    setEditError(null);

    try {
      let nextEvidenceUrl: string | undefined;
      let nextProofImageUrl: string | undefined;
      let nextVideoUrl: string | undefined;
      let nextCloudinaryPublicId: string | undefined;
      let resolvedMediaType: 'image' | 'video' | undefined;

      if (editImageBlob) {
        const up = await api.uploadMediaFast(editImageBlob, {
          resourceType: 'image',
          folderType: 'proof',
        });
        nextEvidenceUrl = up.url;
        nextProofImageUrl = up.url;
        nextCloudinaryPublicId = up.cloudinaryPublicId;
        resolvedMediaType = 'image';
      } else if (editVideoFile) {
        const up = await api.uploadMediaFast(editVideoFile, {
          resourceType: 'video',
          folderType: 'proof',
        });
        nextEvidenceUrl = up.url;
        nextVideoUrl = up.url;
        nextCloudinaryPublicId = up.cloudinaryPublicId;
        resolvedMediaType = 'video';
      }

      const payload = {
        submissionId: sub.id,
        actionType: editActionType,
        description: editDescription.trim(),
        ...(nextEvidenceUrl ? { evidenceUrl: nextEvidenceUrl } : {}),
        ...(nextProofImageUrl ? { proofImageUrl: nextProofImageUrl } : {}),
        ...(nextVideoUrl ? { videoUrl: nextVideoUrl } : {}),
        ...(resolvedMediaType ? { mediaType: resolvedMediaType } : {}),
        ...(nextCloudinaryPublicId ? { cloudinaryPublicId: nextCloudinaryPublicId } : {}),
      };

      let resultMessage = 'Submission updated and re-queued for verification.';
      try {
        const apiRes = await api.editSubmission(payload);
        if (apiRes?.message) resultMessage = apiRes.message;
      } catch (apiErr: any) {
        const msg = String(apiErr?.message || '');
        if (/Forbidden|Submission not found|Description/i.test(msg)) {
          throw apiErr;
        }
        const fsRes = await editSubmissionInFirestore(sub.id, payload, user);
        if (fsRes?.message) resultMessage = fsRes.message;
      }

      if (nextEvidenceUrl) {
        void api
          .recordFingerprint({
            submissionId: sub.id,
            mediaUrl: nextEvidenceUrl,
            mediaType: resolvedMediaType || editMediaType,
            submissionCategory: sub.submissionCategory,
            challengeId: sub.challengeId,
            challengeTitle: sub.challengeTitle,
            cloudinaryPublicId: nextCloudinaryPublicId,
          })
          .then((fpRes) => {
            if (fpRes?.integrityFlag?.matchFound) {
              onSubmissionSuccess();
            }
          })
          .catch(() => {});
      }

      setSuccessMsg(resultMessage);
      handleCancelEdit();
      await refreshUser();
      onSubmissionSuccess();
    } catch (err: any) {
      setEditError(err?.message || 'Unable to update submission.');
    } finally {
      setIsSavingEdit(false);
    }
  };

  const getStatusBadge = (status: string) => {
    switch (status) {
      case 'APPROVED':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-[#dce8d8] text-[#365646] border border-[#c4d9bf]">
            <CheckCircle2 className="w-3.5 h-3.5" />
            Approved
          </span>
        );
      case 'REJECTED':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-rose-100 text-rose-800 border border-rose-200">
            <XCircle className="w-3.5 h-3.5" />
            Rejected
          </span>
        );
      case 'PENDING':
      default:
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-[#f4df9e]/80 text-[#694c03] border border-[#e8ce82]">
            <Clock className="w-3.5 h-3.5" />
            Pending Review
          </span>
        );
    }
  };

  return (
    <div className="space-y-6 animate-fadeIn pb-8">
      {/* Header */}
      <div className="border-b border-[#eadfce] pb-5">
        <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#8b6508] mb-1">
          <UploadCloud className="w-3.5 h-3.5 text-[#e2a72e]" />
          <span>Verification Engine</span>
        </div>
        <h1 className="font-serif-heading text-2xl sm:text-3xl font-bold text-[#40281d] tracking-tight">
          Submit Action Proof
        </h1>
        <p className="text-xs sm:text-sm text-[#78675e] mt-1 max-w-xl leading-relaxed">
          Awareness Global Movement maintains strict verification integrity. Submissions are reviewed by authorized administrators before points and impact figures are awarded.
        </p>
        <div className="mt-3 p-3 rounded-2xl bg-[#fbf7ed] border border-[#eadfce] flex items-start gap-2 text-[11px] text-[#5c463b]">
          <Leaf className="w-3.5 h-3.5 text-[#46705b] shrink-0 mt-0.5" />
          <div>
            <strong className="text-[#40281d]">Stay Aware ({ecoFact.source}):</strong>{' '}
            <span>{ecoFact.fact}</span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Proof Submission Form */}
        <div className="lg:col-span-6 app-card p-5 sm:p-6 border border-[#eadfce]">
          <h2 className="font-serif-heading text-base sm:text-lg font-bold text-[#40281d] tracking-tight mb-4 flex items-center justify-between">
            <span>New Proof Submission</span>
            <span className="text-[11px] font-semibold text-[#78675e] uppercase">Status: Starts Pending</span>
          </h2>

          {!isAuthenticated ? (
            <div className="p-5 rounded-2xl bg-[#fbf7ed] border border-[#eadfce] text-center space-y-2.5">
              <ShieldAlert className="w-7 h-7 text-[#e2a72e] mx-auto" />
              <h3 className="font-serif-heading text-sm font-bold text-[#40281d]">Sign In Required</h3>
              <p className="text-xs text-[#78675e] max-w-xs mx-auto leading-relaxed">
                You must be logged in to an authenticated account so points and environmental credits can be awarded to your profile upon review.
              </p>
              <button
                onClick={onNavigateToAuth}
                className="px-4 py-2 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] transition-all cursor-pointer active:scale-98"
              >
                Log In to Submit Proof
              </button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              {activeProofTasks.length > 0 && (
                <div className="space-y-2">
                  {activeProofTasks.map((task) => (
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

              {!isOnline && (
                <div className="p-3 rounded-xl bg-[#fbf7ed] border border-[#e8ce82] text-[#5c463b] text-xs flex items-start gap-2">
                  <WifiOff className="w-4 h-4 text-[#8b6508] flex-shrink-0 mt-0.5" />
                  <span>
                    Offline mode: you can fill in and save your proof locally. It will upload and enter verification automatically once connected.
                  </span>
                </div>
              )}

              {error && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              {successMsg && (
                <div className="p-3 rounded-xl bg-[#dce8d8] border border-[#c4d9bf] text-[#365646] text-xs flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 text-[#46705b] flex-shrink-0 mt-0.5" />
                  <span>{successMsg}</span>
                </div>
              )}

              {/* Submission Category Selector (Feature 4: Personal vs Challenge Distinction) */}
              <div>
                <label className="block text-xs font-bold text-[#40281d] uppercase tracking-wider mb-1.5">
                  Submission Category
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setSubmissionCategory('PERSONAL');
                      setError(null);
                      onClearPreselectedChallenge?.();
                    }}
                    className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                      submissionCategory === 'PERSONAL'
                        ? 'bg-[#40281d] text-[#fffdf8] border-[#40281d] shadow-xs'
                        : 'bg-white text-[#40281d] border-[#eadfce] hover:border-[#e2a72e]'
                    }`}
                  >
                    <div className="text-xs font-bold">Personal Activity</div>
                    <div
                      className={`text-[10px] mt-0.5 ${
                        submissionCategory === 'PERSONAL' ? 'text-[#e2a72e]' : 'text-[#78675e]'
                      }`}
                    >
                      Standard 10 pts upon approval
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setSubmissionCategory('CHALLENGE');
                      if (!selectedChallengeId && activeChallenges[0]) {
                        setSelectedChallengeId(activeChallenges[0].id);
                      }
                      setError(null);
                    }}
                    className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                      submissionCategory === 'CHALLENGE'
                        ? 'bg-[#40281d] text-[#fffdf8] border-[#40281d] shadow-xs'
                        : 'bg-white text-[#40281d] border-[#eadfce] hover:border-[#e2a72e]'
                    }`}
                  >
                    <div className="text-xs font-bold flex items-center gap-1">
                      <Award className="w-3.5 h-3.5 text-[#e2a72e]" />
                      <span>Challenge Entry</span>
                    </div>
                    <div
                      className={`text-[10px] mt-0.5 ${
                        submissionCategory === 'CHALLENGE' ? 'text-[#f4df9e]' : 'text-[#78675e]'
                      }`}
                    >
                      {activeChallenges.length > 0
                        ? `${activeChallenges.length} active challenge(s)`
                        : isChallengesUnavailable
                        ? 'Temporarily unavailable'
                        : 'No active challenge'}
                    </div>
                  </button>
                </div>
              </div>

              {/* Challenge Selector & Eligibility Banner */}
              {submissionCategory === 'CHALLENGE' && (
                <div className="p-3.5 rounded-2xl bg-[#fbf7ed] border border-[#eadfce] space-y-2.5">
                  <label className="block text-[11px] font-bold text-[#40281d] uppercase tracking-wider">
                    Select Active Challenge
                  </label>
                  {activeChallenges.length === 0 ? (
                    <p className="text-xs text-[#78675e]">
                      {isChallengesUnavailable
                        ? 'Active challenges could not be loaded right now due to temporary database capacity limits. Switch to Personal Activity to log a standard reusable bag action.'
                        : 'No active challenges are currently running. Switch to Personal Activity to log a standard reusable bag action.'}
                    </p>
                  ) : (
                    <>
                      <select
                        value={selectedChallenge?.id || ''}
                        onChange={(e) => {
                          setSelectedChallengeId(e.target.value);
                          setError(null);
                          setMasterJoinError(null);
                        }}
                        className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs font-semibold text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                      >
                        {activeChallenges.map((c) => (
                          <option key={c.id} value={c.id}>
                            {isMasterChallenge(c)
                              ? '[Master Challenge] '
                              : isMasterHostedChildChallenge(c)
                              ? `[Master Event${c.masterChallengeTitle ? `: ${c.masterChallengeTitle}` : ''}] `
                              : ''}
                            {c.title} (+{c.pointsReward} pts{c.peerReviewEnabled === true ? ' • Peer Review' : ''})
                          </option>
                        ))}
                      </select>

                      {selectedChallenge && (
                        <div className="text-[11px] text-[#5c463b] flex flex-wrap items-center justify-between gap-1.5">
                          <span>
                            Eligible:{' '}
                            <strong>
                              {formatEligibleCategoriesLabel(
                                selectedChallenge.eligibleCategories,
                                selectedChallenge.eligibilityRequirements
                              )}
                            </strong>
                          </span>
                          <span className="font-bold text-[#8b6508]">
                            Fixed +{selectedChallenge.pointsReward} pts
                          </span>
                        </div>
                      )}

                      {isSelectedMasterScope && selectedChallenge && isEligibleForSelectedChallenge && (
                        selectedMasterReg ? (
                          <div className="p-2.5 rounded-xl bg-[#dce8d8]/60 border border-[#c4d9bf] text-[#365646] text-xs flex items-center justify-between gap-2">
                            <span>
                              Registered Group: <strong>{selectedMasterReg.groupName}</strong>
                            </span>
                            <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-white/80 text-[#365646]">
                              Locked
                            </span>
                          </div>
                        ) : (
                          <div className="p-3 rounded-xl bg-[#fffdf8] border border-[#e8ce82] space-y-2">
                            <p className="text-[11px] font-bold text-[#40281d]">
                              Master Challenge Secret Group ID Required
                            </p>
                            <p className="text-[11px] text-[#78675e]">
                              Enter the Group ID assigned to your school or organization to lock your group and submit.
                            </p>
                            <div className="flex flex-col sm:flex-row gap-2">
                              <input
                                type="text"
                                value={inlineGroupCode}
                                onChange={(e) => {
                                  setInlineGroupCode(e.target.value.toUpperCase());
                                  setMasterJoinError(null);
                                }}
                                placeholder="e.g. MC-GREEN-A1B2"
                                className="flex-1 px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs font-mono font-bold text-[#40281d] uppercase focus:border-[#e2a72e] focus:outline-hidden"
                              />
                              <button
                                type="button"
                                disabled={joiningMasterGroup || !inlineGroupCode.trim()}
                                onClick={handleJoinMasterChallengeInline}
                                className="px-3.5 py-2 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] disabled:opacity-50 cursor-pointer shrink-0"
                              >
                                {joiningMasterGroup ? 'Verifying...' : 'Join with Group ID'}
                              </button>
                            </div>
                            {masterJoinError && (
                              <p className="text-[11px] text-red-700 font-semibold">{masterJoinError}</p>
                            )}
                          </div>
                        )
                      )}

                      {!isEligibleForSelectedChallenge && (
                        <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-semibold flex items-center gap-2">
                          <AlertCircle className="w-4 h-4 flex-shrink-0 text-red-600" />
                          <span>{INELIGIBLE_CHALLENGE_MESSAGE}</span>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* Action Type */}
              <div>
                <label className="block text-xs font-bold text-[#40281d] uppercase tracking-wider mb-1.5">
                  Action Type
                </label>
                <select
                  value={actionType}
                  onChange={(e) => setActionType(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-white border border-[#eadfce] text-xs font-semibold text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                >
                  <option value="USED_REUSABLE_BAG">Used Reusable Bag (Eliminated disposable bags)</option>
                  <option value="REFUSED_SINGLE_USE_BAG">Refused Single-Use Plastic Bag at Checkout</option>
                  <option value="OTHER_ENVIRONMENTAL_ACTION">Other Approved Environmental Plastic Reduction</option>
                </select>
              </div>

              {/* Description */}
              <div>
                <label className="block text-xs font-bold text-[#40281d] uppercase tracking-wider mb-1.5">
                  Description & Context
                </label>
                <textarea
                  rows={3}
                  required
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Where and how was this action performed? (e.g. Grocery trip at market with 2 tote bags, refusing 4 single-use bags)"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] placeholder-[#a69888] focus:border-[#e2a72e] focus:outline-hidden resize-none"
                />
              </div>

              {/* Evidence Upload Type Selector */}
              <div>
                <label className="block text-xs font-bold text-[#40281d] uppercase tracking-wider mb-1.5">
                  Action Evidence (Photo or Video)
                </label>
                
                {/* Mode Selector */}
                <div className="grid grid-cols-2 gap-2 mb-3">
                  <button
                    type="button"
                    onClick={() => {
                      if (evidenceType !== 'image' || evidenceUrl.startsWith('data:')) {
                        setEvidenceUrl('');
                      }
                      setEvidenceType('image');
                      if (videoObjectUrlRef.current) {
                        URL.revokeObjectURL(videoObjectUrlRef.current);
                        videoObjectUrlRef.current = null;
                      }
                      setVideoPreview(null);
                      setVideoFile(null);
                      setVideoSizeMb(null);
                    }}
                    className={`py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-2 border transition-all cursor-pointer ${
                      evidenceType === 'image'
                        ? 'bg-[#40281d] text-[#fffdf8] border-[#40281d] shadow-xs'
                        : 'bg-white text-[#5c463b] border-[#eadfce] hover:border-[#40281d]/30'
                    }`}
                  >
                    <ImageIcon className="w-4 h-4 text-[#e2a72e]" />
                    <span>Photo Proof</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      if (evidenceType !== 'video' || evidenceUrl.startsWith('data:')) {
                        setEvidenceUrl('');
                      }
                      setEvidenceType('video');
                      setFilePreview(null);
                      setImageBlob(null);
                    }}
                    className={`py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-2 border transition-all cursor-pointer ${
                      evidenceType === 'video'
                        ? 'bg-[#40281d] text-[#fffdf8] border-[#40281d] shadow-xs'
                        : 'bg-white text-[#5c463b] border-[#eadfce] hover:border-[#40281d]/30'
                    }`}
                  >
                    <Video className="w-4 h-4 text-[#e2a72e]" />
                    <span>Video Clip Proof</span>
                  </button>
                </div>

                {evidenceType === 'image' ? (
                  <>
                    {/* Image File Upload Box */}
                    <div className="border-2 border-dashed border-[#eadfce] rounded-2xl p-4 text-center hover:border-[#e2a72e] transition-colors bg-[#fbf7ed]/60">
                      <input
                        type="file"
                        id="proof-image-input"
                        accept="image/*"
                        onChange={handleFileChange}
                        className="hidden"
                      />
                      <label
                        htmlFor="proof-image-input"
                        className="cursor-pointer flex flex-col items-center justify-center gap-1"
                      >
                        <ImageIcon className="w-5 h-5 text-[#8b6508]" />
                        <span className="text-xs font-bold text-[#40281d]">
                          Click to choose photo or drag & drop
                        </span>
                        <span className="text-[11px] text-[#78675e]">
                          PNG, JPG, or WebP up to 15MB
                        </span>
                      </label>
                    </div>

                    {/* Image Preview */}
                    {filePreview && (
                      <div className="mt-3 relative rounded-2xl overflow-hidden border border-[#eadfce] max-h-48 bg-black/5">
                        <img
                          src={filePreview}
                          alt="Proof Preview"
                          className="w-full h-48 object-cover"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            setFilePreview(null);
                            setImageBlob(null);
                            setEvidenceUrl('');
                          }}
                          className="absolute top-2 right-2 px-2.5 py-1 rounded-xl bg-[#40281d]/85 text-[#fffdf8] text-[10px] font-bold hover:bg-[#40281d] cursor-pointer"
                        >
                          Remove
                        </button>
                      </div>
                    )}

                    {/* Or enter Image URL */}
                    <div className="mt-2.5">
                      <span className="text-[11px] text-[#78675e] block mb-1">
                        Or provide direct photo URL:
                      </span>
                      <input
                        type="url"
                        value={evidenceUrl.startsWith('data:') ? '' : evidenceUrl}
                        onChange={(e) => {
                          setEvidenceUrl(e.target.value);
                          setFilePreview(e.target.value);
                        }}
                        placeholder="https://example.com/proof-photo.jpg"
                        className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] placeholder-[#a69888] focus:border-[#e2a72e] focus:outline-hidden"
                      />
                    </div>
                  </>
                ) : (
                  <>
                    {/* Video File Upload Box */}
                    <div className="border-2 border-dashed border-[#eadfce] rounded-2xl p-4 text-center hover:border-[#e2a72e] transition-colors bg-[#fbf7ed]/60">
                      <input
                        type="file"
                        id="proof-video-input"
                        accept="video/mp4,video/webm,video/quicktime,video/*"
                        onChange={handleVideoFileChange}
                        className="hidden"
                      />
                      <label
                        htmlFor="proof-video-input"
                        className="cursor-pointer flex flex-col items-center justify-center gap-1"
                      >
                        <Video className="w-5 h-5 text-[#8b6508]" />
                        <span className="text-xs font-bold text-[#40281d]">
                          Click to choose video clip or drag & drop
                        </span>
                        <span className="text-[11px] text-[#78675e]">
                          MP4, WebM, or MOV up to 35MB
                        </span>
                      </label>
                    </div>

                    {/* Video Live Preview Player */}
                    {videoPreview && (
                      <div className="mt-3 relative rounded-2xl overflow-hidden border border-[#eadfce] bg-black">
                        <video
                          src={videoPreview}
                          controls
                          playsInline
                          className="w-full max-h-52 object-contain"
                        />
                        <div className="absolute top-2 right-2 flex items-center gap-1.5">
                          {videoSizeMb && (
                            <span className="px-2 py-0.5 rounded-lg bg-black/70 text-white text-[10px] font-bold">
                              {videoSizeMb} MB
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              if (videoObjectUrlRef.current) {
                                URL.revokeObjectURL(videoObjectUrlRef.current);
                                videoObjectUrlRef.current = null;
                              }
                              setVideoPreview(null);
                              setVideoFile(null);
                              setVideoSizeMb(null);
                              setEvidenceUrl('');
                            }}
                            className="px-2.5 py-1 rounded-xl bg-[#40281d]/85 text-[#fffdf8] text-[10px] font-bold hover:bg-[#40281d] cursor-pointer"
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Or enter Video URL */}
                    <div className="mt-2.5">
                      <span className="text-[11px] text-[#78675e] block mb-1">
                        Or provide direct video URL:
                      </span>
                      <input
                        type="url"
                        value={evidenceUrl.startsWith('data:') ? '' : evidenceUrl}
                        onChange={(e) => {
                          setEvidenceUrl(e.target.value);
                          setVideoPreview(e.target.value);
                        }}
                        placeholder="https://example.com/proof-video.mp4"
                        className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] placeholder-[#a69888] focus:border-[#e2a72e] focus:outline-hidden"
                      />
                    </div>
                  </>
                )}
              </div>

              {/* Submit Button */}
              <button
                type="submit"
                disabled={
                  isLoading ||
                  (submissionCategory === 'CHALLENGE' &&
                    (!selectedChallenge || !isEligibleForSelectedChallenge))
                }
                className="w-full py-3 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] disabled:opacity-50 transition-all border border-[#e2a72e]/30 shadow-xs flex items-center justify-center gap-2 cursor-pointer mt-2 active:scale-98"
              >
                {isLoading ? (
                  <>
                    <div className="w-4 h-4 border-2 border-[#e2a72e] border-t-transparent rounded-full animate-spin" />
                    <span>Submitting Verification Proof...</span>
                  </>
                ) : (
                  <>
                    <UploadCloud className="w-4 h-4 text-[#e2a72e]" />
                    <span>
                      {submissionCategory === 'CHALLENGE' && selectedChallenge?.peerReviewEnabled === true
                        ? 'Submit Challenge Proof for Peer Review'
                        : submissionCategory === 'PERSONAL'
                        ? `Submit ${evidenceType === 'video' ? 'Video' : 'Photo'} Proof for Peer or Admin Review`
                        : `Submit ${evidenceType === 'video' ? 'Video' : 'Photo'} Proof for Admin Review`}
                    </span>
                  </>
                )}
              </button>

              <p className="text-[11px] text-[#78675e] text-center pt-0.5">
                Notice: Submissions do NOT auto-award points. Points are awarded only after verification passes.
              </p>
            </form>
          )}
        </div>

        {/* User's Proof History & Pending Offline Queue */}
        <div className="lg:col-span-6 space-y-3">
          {queuedProofItems.length > 0 && (
            <div className="p-4 rounded-2xl bg-[#fbf7ed] border border-[#e8ce82] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[#694c03] flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-[#8b6508]" />
                  <span>Saved Offline &amp; Pending Sync ({queuedProofItems.length})</span>
                </h3>
                <span className="text-[10px] font-semibold text-[#78675e]">
                  No points awarded until synced &amp; reviewed
                </span>
              </div>

              <div className="space-y-2">
                {queuedProofItems.map((item) => (
                  <div
                    key={item.operationId}
                    className="p-3 rounded-xl bg-white border border-[#eadfce] space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-xs font-bold text-[#40281d] truncate">{item.title}</span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                          item.status === 'NEEDS_ATTENTION' || item.status === 'FAILED'
                            ? 'bg-rose-50 text-rose-700 border-rose-200'
                            : item.status === 'UPLOADING'
                            ? 'bg-[#dce8d8] text-[#365646] border-[#c4d9bf]'
                            : 'bg-[#f4df9e]/70 text-[#694c03] border-[#e8ce82]'
                        }`}
                      >
                        {item.statusLabel}
                      </span>
                    </div>

                    {item.payload?.description && (
                      <p className="text-[11px] text-[#5c463b] line-clamp-2">
                        {item.payload.description}
                      </p>
                    )}

                    {item.lastError && (
                      <p className="text-[11px] text-rose-700 font-medium">{item.lastError}</p>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      {item.status === 'NEEDS_ATTENTION' && (
                        <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#e2a72e] text-[#40281d] text-[11px] font-bold cursor-pointer hover:bg-[#d49924]">
                          <Video className="w-3.5 h-3.5" />
                          <span>Re-attach Video Clip</span>
                          <input
                            type="file"
                            accept="video/*"
                            onChange={(e) => void handleReattachQueuedVideo(item, e)}
                            className="hidden"
                          />
                        </label>
                      )}

                      <div className="flex items-center gap-2 ml-auto">
                        {item.status !== 'NEEDS_ATTENTION' && (
                          <button
                            type="button"
                            disabled={!isOnline || retryingOpId === item.operationId || item.status === 'UPLOADING'}
                            onClick={() => void handleRetryQueuedProof(item)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#40281d] text-[#fffdf8] text-[11px] font-bold disabled:opacity-50 cursor-pointer"
                          >
                            <RefreshCw
                              className={`w-3 h-3 ${retryingOpId === item.operationId ? 'animate-spin' : ''}`}
                            />
                            <span>{retryingOpId === item.operationId ? 'Syncing...' : 'Retry Now'}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void removeQueuedAction(item.operationId)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#eadfce] text-[11px] font-semibold text-[#78675e] hover:text-rose-700 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>Remove</span>
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center justify-between">
            <h2 className="font-serif-heading text-base sm:text-lg font-bold text-[#40281d]">
              Your Submission History
            </h2>
            <span className="text-xs text-[#78675e] font-semibold">
              {safeSubmissions.length} Submissions
            </span>
          </div>

          {safeSubmissions.length === 0 ? (
            <EmptyState
              icon={FileText}
              title="No Proof Submissions Yet"
              description="You have not submitted any environmental action proof. When you use a reusable bag or refuse a plastic bag, submit photographic or video proof here to have it verified by movement administrators."
              className="py-10"
            />
          ) : (
            <div className="space-y-3">
              {safeSubmissions.map((sub) => {
                const isSubVideo =
                  sub.mediaType === 'video' ||
                  !!sub.videoUrl ||
                  (sub.evidenceUrl && sub.evidenceUrl.startsWith('data:video/')) ||
                  /\.(mp4|webm|mov)($|\?)/i.test(sub.evidenceUrl || '');

                return (
                  <div
                    key={sub.id}
                    className="p-4 rounded-2xl bg-[#fffdf8] border border-[#eadfce] shadow-2xs space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-serif-heading text-xs font-bold text-[#40281d]">
                          {sub.actionType.replace(/_/g, ' ')}
                        </span>
                        {sub.submissionCategory === 'CHALLENGE' || sub.challengeId ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#f4df9e]/70 text-[#694c03] border border-[#e8ce82]">
                            <Award className="w-2.5 h-2.5" />
                            <span>{sub.challengeTitle || 'Challenge'}</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#fbf7ed] text-[#78675e] border border-[#eadfce]">
                            Personal Post (10 pts)
                          </span>
                        )}
                      </div>
                      {getStatusBadge(sub.status)}
                    </div>

                    <p className="text-xs text-[#5c463b] leading-relaxed">
                      {sub.description}
                    </p>

                    {sub.integrityFlag?.matchFound && (
                      <div
                        className={`p-2.5 rounded-xl border text-[11px] flex items-start gap-2 ${
                          sub.submissionCategory === 'PERSONAL'
                            ? 'bg-rose-50 border-rose-200 text-rose-800'
                            : 'bg-amber-50 border-amber-200 text-amber-900'
                        }`}
                      >
                        <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <div>
                          <strong className="block">
                            {sub.submissionCategory === 'PERSONAL'
                              ? 'Achievement Reused!'
                              : 'Previously Submitted Evidence Notice'}
                          </strong>
                          <span>
                            {sub.integrityFlag.message ||
                              `Matched an earlier upload (${sub.integrityFlag.similarityPercent || 95}% similarity).`}
                          </span>
                        </div>
                      </div>
                    )}

                    {/* Evidence thumbnail preview / view button */}
                    {(sub.proofImageUrl || sub.evidenceUrl || sub.videoUrl) && (
                      <div className="pt-1 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setPreviewModalSubmission(sub)}
                          className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#8b6508] hover:text-[#40281d] underline cursor-pointer"
                        >
                          {isSubVideo ? (
                            <Film className="w-3.5 h-3.5 text-[#e2a72e]" />
                          ) : (
                            <ImageIcon className="w-3.5 h-3.5 text-[#e2a72e]" />
                          )}
                          <span>View Submitted {isSubVideo ? 'Video' : 'Photo'} Evidence</span>
                        </button>
                        {isSubVideo && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold bg-[#fbf7ed] text-[#8b6508] border border-[#e8ce82]">
                            <Play className="w-2.5 h-2.5" /> Video Proof
                          </span>
                        )}
                        {sub.cloudinaryPublicId && (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-medium bg-[#dce8d8] text-[#365646] border border-[#c4d9bf]">
                            Verified Media
                          </span>
                        )}
                      </div>
                    )}

                    {/* Peer review progress & entitlement notice */}
                    {(() => {
                      const isChallengeSub =
                        sub.submissionCategory === 'CHALLENGE' || Boolean(sub.challengeId);
                      const maxVotes = isChallengeSub ? 5 : 1;
                      const showPeerBox =
                        (isChallengeSub && Boolean(sub.peerReviewEnabled)) ||
                        (!isChallengeSub && (sub.peerReviewCompletedCount || 0) > 0);
                      if (!showPeerBox) return null;
                      return (
                        <div className="mt-2 p-2.5 rounded-xl bg-[#fbf7ed] border border-[#e8ce82] text-[11px] text-[#5c463b] space-y-1">
                          <div className="flex items-center justify-between font-bold text-[#40281d]">
                            <span className="flex items-center gap-1">
                              <Scale className="w-3.5 h-3.5 text-[#8b6508]" />
                              <span>Peer Review Status</span>
                            </span>
                            <span>
                              {sub.peerReviewCompletedCount || 0}/{maxVotes} vote{maxVotes === 1 ? '' : 's'}
                              {sub.calculatedPeerPoints !== undefined
                                ? ` • Score: ${sub.calculatedPeerPoints} pts`
                                : ''}
                            </span>
                          </div>
                          {isChallengeSub && sub.pointsEntitlementStatus === 'PENDING_OBLIGATION' && (
                            <div className="text-[#8b6508] font-semibold">
                              Points held: Complete 5 peer reviews in the Challenges tab to unlock your points (or wait 6 hours if no peers are available).
                            </div>
                          )}
                          {sub.peerReviewFallbackApplied && (
                            <div className="text-[#365646] font-semibold">
                              6-hour low-traffic proportional fallback applied
                            </div>
                          )}
                          {sub.peerReviewAvailabilityReleasedAt && (
                            <div className="text-[#365646] font-semibold">
                              Released after 6-hour review queue wait
                            </div>
                          )}
                          {sub.peerReviewStatus === 'OVERRIDDEN' && (
                            <div className="text-[#365646] font-semibold">
                              Finalized by Administrator Override
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {/* Review result note & points if processed */}
                    {sub.status !== 'PENDING' && (
                      <div className="mt-2 p-2.5 rounded-xl bg-[#fbf7ed] border border-[#eadfce] text-xs space-y-1">
                        {sub.pointsAwarded !== undefined && (
                          <div className="flex items-center justify-between font-bold text-[#40281d]">
                            <span>Awarded Points:</span>
                            <span className="text-[#8b6508]">+{sub.pointsAwarded} Points</span>
                          </div>
                        )}
                        {sub.status === 'REJECTED' && (sub.deductedPoints || 0) > 0 && (
                          <div className="flex items-center gap-1 text-[11px] font-bold text-rose-700">
                            <RotateCcw className="w-3 h-3" />
                            <span>Previously awarded points reversed (-{sub.deductedPoints} pts)</span>
                          </div>
                        )}
                        {sub.reviewNote && (
                          <div className="text-[11px] text-[#5c463b]">
                            <span className="font-semibold text-[#40281d]">Review Note: </span>
                            <span>{sub.reviewNote}</span>
                          </div>
                        )}
                        {sub.reviewedAt && (
                          <div className="text-[10px] text-[#78675e]">
                            Reviewed on {new Date(sub.reviewedAt).toLocaleDateString()}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Inline Edit Submission Form */}
                    {editingSubId === sub.id && (
                      <div className="mt-2 p-3 rounded-xl bg-[#fbf7ed] border border-[#e2a72e] space-y-2.5">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-bold text-[#40281d] uppercase">
                            Edit Submission
                          </span>
                          <button
                            type="button"
                            onClick={handleCancelEdit}
                            className="p-1 rounded-lg hover:bg-black/5 text-[#78675e] cursor-pointer"
                            aria-label="Cancel edit"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        <p className="text-[11px] text-[#8b6508]">
                          Editing resets prior peer reviews and reverses any previously awarded points until re-verified.
                        </p>

                        {editError && (
                          <div className="p-2 rounded-lg bg-red-50 border border-red-200 text-red-700 text-[11px]">
                            {editError}
                          </div>
                        )}

                        <select
                          value={editActionType}
                          onChange={(e) => setEditActionType(e.target.value as any)}
                          className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs font-semibold text-[#40281d]"
                        >
                          <option value="USED_REUSABLE_BAG">Used Reusable Bag</option>
                          <option value="REFUSED_SINGLE_USE_BAG">Refused Single-Use Plastic Bag</option>
                          <option value="OTHER_ENVIRONMENTAL_ACTION">Other Environmental Action</option>
                        </select>

                        <textarea
                          rows={2}
                          value={editDescription}
                          onChange={(e) => setEditDescription(e.target.value)}
                          placeholder="Update your action description..."
                          className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] resize-none"
                        />

                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white border border-[#eadfce] hover:border-[#e2a72e] text-[11px] font-bold text-[#40281d] cursor-pointer">
                            <UploadCloud className="w-3.5 h-3.5 text-[#8b6508]" />
                            <span>
                              {editMediaPreviewName
                                ? `Selected: ${editMediaPreviewName}`
                                : `Replace ${editMediaType === 'video' ? 'Video' : 'Photo'} (Optional)`}
                            </span>
                            <input
                              type="file"
                              accept="image/*,video/*"
                              onChange={handleEditFileChange}
                              className="hidden"
                            />
                          </label>

                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={handleCancelEdit}
                              className="px-3 py-1.5 rounded-xl text-[11px] font-bold text-[#78675e] cursor-pointer"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={isSavingEdit}
                              onClick={() => handleSaveEdit(sub)}
                              className="px-3.5 py-1.5 rounded-xl bg-[#40281d] text-[#fffdf8] text-[11px] font-bold hover:bg-[#523325] disabled:opacity-50 cursor-pointer"
                            >
                              {isSavingEdit ? 'Saving...' : 'Save & Re-Submit'}
                            </button>
                          </div>
                        </div>
                      </div>
                    )}

                    <div className="text-[10px] text-[#78675e] pt-1.5 border-t border-[#eadfce] flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        <span>Submitted: {new Date(sub.submittedAt).toLocaleDateString()}</span>
                        {(sub.editCount || 0) > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-[#fbf7ed] border border-[#eadfce] text-[#5c463b] font-semibold">
                            Edited {sub.editCount}x
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2.5 flex-wrap">
                        {sub.status === 'APPROVED' && user && (
                          <button
                            type="button"
                            onClick={() => setAchievementSub(sub)}
                            className="inline-flex items-center gap-1 font-bold text-[#365646] hover:text-[#40281d] cursor-pointer"
                          >
                            <Share2 className="w-3 h-3" />
                            <span>Achievement Card</span>
                          </button>
                        )}
                        {editingSubId !== sub.id && (
                          <button
                            type="button"
                            onClick={() => handleOpenEdit(sub)}
                            className="inline-flex items-center gap-1 font-bold text-[#40281d] hover:text-[#8b6508] cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                            <span>Edit Submission</span>
                          </button>
                        )}
                        <span>ID: #{sub.id.substring(0, 8)}</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {/* Media Modal Lightbox Popup */}
      {previewModalSubmission && (
        <ImageModal
          isOpen={!!previewModalSubmission}
          onClose={() => setPreviewModalSubmission(null)}
          imageUrl={previewModalSubmission.proofImageUrl || previewModalSubmission.evidenceUrl || ''}
          videoUrl={previewModalSubmission.videoUrl}
          mediaType={previewModalSubmission.mediaType}
          title={`Proof Evidence - ${previewModalSubmission.actionType.replace(/_/g, ' ')}`}
          submitterName={previewModalSubmission.userName}
          submitterEmail={previewModalSubmission.userEmail}
          submittedAt={previewModalSubmission.submittedAt}
          actionType={previewModalSubmission.actionType}
          cloudinaryPublicId={previewModalSubmission.cloudinaryPublicId}
          status={previewModalSubmission.status}
        />
      )}

      {achievementSub && user && (
        <AchievementCardModal
          isOpen={!!achievementSub}
          onClose={() => setAchievementSub(null)}
          user={user}
          headline={`Verified Action: ${achievementSub.actionType.replace(/_/g, ' ')}`}
          subtitle={achievementSub.description}
          achievementKey={`sub_${achievementSub.id}`}
          challengeTitle={achievementSub.challengeTitle}
          streakCount={user.streakCount || user.verifiedActionsCount}
          onSharedToConnect={() => onSubmissionSuccess()}
        />
      )}
    </div>
  );
};
