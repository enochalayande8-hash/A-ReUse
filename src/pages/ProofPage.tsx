import React, { useState, useEffect } from 'react';
import { Challenge, ProofSubmission, SubmissionCategory } from '../types';
import { useAuth } from '../services/auth/AuthContext';
import { api } from '../services/api';
import {
  createSubmissionInFirestore,
  createNotificationInFirestore,
  fetchAdminsFromFirestore,
} from '../services/firebase/firestoreService';
import { EmptyState } from '../components/EmptyState';
import { ImageModal } from '../components/ImageModal';
import {
  INELIGIBLE_CHALLENGE_MESSAGE,
  isChallengeActive,
  isUserEligibleForChallenge,
  formatEligibleCategoriesLabel,
} from '../utils/challengeUtils';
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
} from 'lucide-react';

interface ProofPageProps {
  userSubmissions?: ProofSubmission[];
  challenges?: Challenge[];
  preselectedChallengeId?: string | null;
  onClearPreselectedChallenge?: () => void;
  onSubmissionSuccess: () => void;
  onNavigateToAuth: () => void;
}

export const ProofPage: React.FC<ProofPageProps> = ({
  userSubmissions = [],
  challenges = [],
  preselectedChallengeId,
  onClearPreselectedChallenge,
  onSubmissionSuccess,
  onNavigateToAuth,
}) => {
  const { user, isAuthenticated } = useAuth();
  const safeSubmissions = Array.isArray(userSubmissions) ? userSubmissions : [];
  const activeChallenges = (Array.isArray(challenges) ? challenges : []).filter((c) =>
    isChallengeActive(c)
  );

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
  const [videoPreview, setVideoPreview] = useState<string | null>(null);
  const [videoSizeMb, setVideoSizeMb] = useState<number | null>(null);

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [previewModalSubmission, setPreviewModalSubmission] = useState<ProofSubmission | null>(null);

  useEffect(() => {
    if (preselectedChallengeId) {
      setSubmissionCategory('CHALLENGE');
      setSelectedChallengeId(preselectedChallengeId);
      setError(null);
    }
  }, [preselectedChallengeId]);

  const selectedChallenge =
    submissionCategory === 'CHALLENGE'
      ? activeChallenges.find((c) => c.id === selectedChallengeId) || activeChallenges[0] || null
      : null;

  const isEligibleForSelectedChallenge =
    submissionCategory !== 'CHALLENGE' ||
    !selectedChallenge ||
    !isAuthenticated ||
    isUserEligibleForChallenge(user, selectedChallenge);

  // Compress image file to lightweight canvas JPEG to ensure rapid uploads and fit comfortably in Firestore
  const compressImageFile = (file: File): Promise<string> => {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const src = e.target?.result as string;
        const img = new Image();
        img.onload = () => {
          const maxDim = 1000;
          let { width, height } = img;
          if (width > maxDim || height > maxDim) {
            if (width > height) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            } else {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(img, 0, 0, width, height);
            resolve(canvas.toDataURL('image/jpeg', 0.8));
          } else {
            resolve(src);
          }
        };
        img.onerror = () => resolve(src);
        img.src = src;
      };
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
    });
  };

  // Image File upload handler
  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      setError('Please select an image file (JPEG, PNG, WebP).');
      return;
    }

    if (file.size > 15 * 1024 * 1024) {
      setError('Image file size must be less than 15MB.');
      return;
    }

    try {
      const compressedDataUrl = await compressImageFile(file);
      setFilePreview(compressedDataUrl);
      setEvidenceUrl(compressedDataUrl);
      setError(null);
    } catch {
      setError('Failed to process image file.');
    }
  };

  // Video File upload handler
  const handleVideoFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('video/')) {
      setError('Please select a video file (MP4, WebM, MOV).');
      return;
    }

    const sizeMb = file.size / (1024 * 1024);
    if (sizeMb > 35) {
      setError(`Video file is ${sizeMb.toFixed(1)}MB. Maximum allowed video size is 35MB.`);
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      const base64 = event.target?.result as string;
      setVideoPreview(base64);
      setEvidenceUrl(base64);
      setVideoSizeMb(Math.round(sizeMb * 10) / 10);
      setError(null);
    };
    reader.onerror = () => {
      setError('Failed to process video file.');
    };
    reader.readAsDataURL(file);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthenticated || !user) {
      setError('You must be logged in to submit proof.');
      return;
    }

    if (submissionCategory === 'CHALLENGE') {
      if (!selectedChallenge) {
        setError('Please select an active challenge or switch to Personal Environmental Activity.');
        return;
      }
      if (!isUserEligibleForChallenge(user, selectedChallenge)) {
        setError(INELIGIBLE_CHALLENGE_MESSAGE);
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

    if (evidenceType === 'video' && !evidenceUrl.trim() && !videoPreview) {
      setError('Please upload a video clip or provide an evidence video URL.');
      return;
    }

    setIsLoading(true);
    setError(null);
    setSuccessMsg(null);

    try {
      let finalEvidenceUrl = evidenceUrl.trim();
      let finalVideoUrl: string | undefined = undefined;
      let uploadedProofImageUrl: string | undefined = undefined;
      let uploadedCloudinaryPublicId: string | undefined = undefined;

      if (evidenceType === 'video') {
        if (videoPreview && videoPreview.startsWith('data:video/')) {
          try {
            const upRes = await api.uploadVideo(videoPreview);
            if (upRes && upRes.videoUrl) {
              finalVideoUrl = upRes.videoUrl;
              finalEvidenceUrl = upRes.videoUrl;
              uploadedCloudinaryPublicId = upRes.cloudinaryPublicId;
            } else {
              finalVideoUrl = videoPreview;
              finalEvidenceUrl = videoPreview;
            }
          } catch (uploadErr) {
            console.warn('[ProofPage] Video upload endpoint fallback to data URI:', uploadErr);
            finalVideoUrl = videoPreview;
            finalEvidenceUrl = videoPreview;
          }
        } else {
          finalVideoUrl = finalEvidenceUrl;
        }
      } else {
        // If user selected an image file (base64 data URL), try uploading securely to Cloudinary via server API
        if (filePreview && filePreview.startsWith('data:image/')) {
          try {
            const uploadRes = await api.uploadProofImage(filePreview);
            if (uploadRes && uploadRes.proofImageUrl) {
              finalEvidenceUrl = uploadRes.proofImageUrl;
              uploadedProofImageUrl = uploadRes.proofImageUrl;
              uploadedCloudinaryPublicId = uploadRes.cloudinaryPublicId;
            }
          } catch (uploadErr) {
            console.warn('[ProofPage] Cloudinary upload endpoint unavailable, storing optimized image directly:', uploadErr);
            finalEvidenceUrl = filePreview;
            uploadedProofImageUrl = filePreview;
          }
        }
      }

      const isChallengeSubmission = submissionCategory === 'CHALLENGE' && Boolean(selectedChallenge);
      let submissionRecord: ProofSubmission | null = null;
      let successMessage = isChallengeSubmission && selectedChallenge?.peerReviewEnabled
        ? 'Challenge proof submitted! It has entered Peer Review.'
        : 'Proof submitted successfully! It is now pending admin review.';

      // Try server API first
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
          ...(isChallengeSubmission && selectedChallenge
            ? {
                challengeId: selectedChallenge.id,
                challengeTitle: selectedChallenge.title,
              }
            : {}),
        });

        if (res && res.submission) {
          submissionRecord = res.submission;
          if (res.message) successMessage = res.message;
          await createSubmissionInFirestore(res.submission).catch(() => {});
        }
      } catch (apiErr: any) {
        const msg = String(apiErr?.message || '');
        // Respect server-side eligibility or validation rejections immediately without bypassing via Firestore
        if (
          msg === INELIGIBLE_CHALLENGE_MESSAGE ||
          msg.includes('eligible') ||
          msg.includes('expired')
        ) {
          throw apiErr;
        }
        console.warn('[ProofPage] Backend submit proof endpoint unavailable, saving directly to Firestore:', apiErr);
      }

      // If backend API was unavailable (e.g. static deployment), save directly to Firestore
      if (!submissionRecord) {
        const newPostId = 'sub_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
        const newSubmission: ProofSubmission = {
          id: newPostId,
          userId: user.id,
          userName: user.fullName || user.email.split('@')[0],
          userEmail: user.email,
          actionType: actionType as any,
          submissionCategory: isChallengeSubmission ? 'CHALLENGE' : 'PERSONAL',
          ...(isChallengeSubmission && selectedChallenge
            ? {
                challengeId: selectedChallenge.id,
                challengeTitle: selectedChallenge.title,
                originalChallengePoints: selectedChallenge.pointsReward,
                peerReviewEnabled: Boolean(selectedChallenge.peerReviewEnabled),
                peerReviewStatus: selectedChallenge.peerReviewEnabled
                  ? 'PENDING_REVIEWS'
                  : 'NOT_APPLICABLE',
                peerReviewVotes: [],
                peerReviewCompletedCount: 0,
                peerReviewApprovalCount: 0,
                peerReviewRejectionCount: 0,
              }
            : {
                peerReviewEnabled: false,
                peerReviewStatus: 'NOT_APPLICABLE',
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

        await createSubmissionInFirestore(newSubmission);
        // Notify submitter directly in Firestore
        await createNotificationInFirestore({
          id: `notif_${newSubmission.userId}_sub_${newSubmission.id}`,
          userId: newSubmission.userId,
          title: newSubmission.peerReviewEnabled ? 'Challenge Proof Entered Peer Review ⚖️' : 'Proof Submitted for Review 📸',
          message: newSubmission.peerReviewEnabled
            ? `Your submission for "${newSubmission.challengeTitle || 'challenge'}" is live! Remember to review at least 5 peers' submissions to unlock your points.`
            : `Your ${newSubmission.actionType.replace(/_/g, ' ').toLowerCase()} evidence is queued for administrator review.`,
          type: newSubmission.peerReviewEnabled ? 'PEER_REVIEW_OBLIGATION' : 'ACTION_SUBMITTED',
          read: false,
          createdAt: new Date().toISOString(),
          linkTab: newSubmission.peerReviewEnabled ? 'challenges' : 'proof',
          actionLabel: newSubmission.peerReviewEnabled ? 'Review Peers' : 'View Submissions',
          eventKey: `sub_self_${newSubmission.id}`,
          metadata: { submissionId: newSubmission.id },
        });
        // Notify active admins for non-peer-review submissions
        if (!newSubmission.peerReviewEnabled) {
          const activeAdmins = await fetchAdminsFromFirestore().catch(() => []);
          const notifiedIds = new Set<string>();
          for (const adm of activeAdmins) {
            if (adm.status === 'ACTIVE' && adm.userId && adm.userId !== newSubmission.userId && !notifiedIds.has(adm.userId)) {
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

      setSuccessMsg(successMessage);
      setDescription('');
      setEvidenceUrl('');
      setFilePreview(null);
      setVideoPreview(null);
      setVideoSizeMb(null);
      onClearPreselectedChallenge?.();
      onSubmissionSuccess();
    } catch (err: any) {
      console.error('[ProofPage] Submission error:', err);
      setError(err.message || 'Failed to submit proof.');
    } finally {
      setIsLoading(false);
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
                      No active 7-day challenges are currently running. Switch to Personal Activity to log a standard reusable bag action.
                    </p>
                  ) : (
                    <>
                      <select
                        value={selectedChallenge?.id || ''}
                        onChange={(e) => {
                          setSelectedChallengeId(e.target.value);
                          setError(null);
                        }}
                        className="w-full px-3 py-2 rounded-xl bg-white border border-[#eadfce] text-xs font-semibold text-[#40281d] focus:border-[#e2a72e] focus:outline-hidden"
                      >
                        {activeChallenges.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.title} (+{c.pointsReward} pts{c.peerReviewEnabled ? ' • Peer Review' : ''})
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
                      setEvidenceType('image');
                      setVideoPreview(null);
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
                      setEvidenceType('video');
                      setFilePreview(null);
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
                              setVideoPreview(null);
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
                      {submissionCategory === 'CHALLENGE' && selectedChallenge?.peerReviewEnabled
                        ? 'Submit Challenge Proof for Peer Review'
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

        {/* User's Proof History */}
        <div className="lg:col-span-6 space-y-3">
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
                    {sub.peerReviewEnabled && (
                      <div className="mt-2 p-2.5 rounded-xl bg-[#fbf7ed] border border-[#e8ce82] text-[11px] text-[#5c463b] space-y-1">
                        <div className="flex items-center justify-between font-bold text-[#40281d]">
                          <span className="flex items-center gap-1">
                            <Scale className="w-3.5 h-3.5 text-[#8b6508]" />
                            <span>Peer Review Status</span>
                          </span>
                          <span>
                            {sub.peerReviewCompletedCount || 0}/5 votes
                            {sub.calculatedPeerPoints !== undefined
                              ? ` • Score: ${sub.calculatedPeerPoints} pts`
                              : ''}
                          </span>
                        </div>
                        {sub.pointsEntitlementStatus === 'PENDING_OBLIGATION' && (
                          <div className="text-[#8b6508] font-semibold">
                            Points held: Complete 5 peer reviews in the Challenges tab to unlock your points.
                          </div>
                        )}
                        {sub.peerReviewStatus === 'OVERRIDDEN' && (
                          <div className="text-[#365646] font-semibold">
                            Finalized by Administrator Override
                          </div>
                        )}
                      </div>
                    )}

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

                    <div className="text-[10px] text-[#78675e] pt-1.5 border-t border-[#eadfce] flex justify-between">
                      <span>Submitted: {new Date(sub.submittedAt).toLocaleDateString()}</span>
                      <span>ID: #{sub.id.substring(0, 8)}</span>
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
    </div>
  );
};
