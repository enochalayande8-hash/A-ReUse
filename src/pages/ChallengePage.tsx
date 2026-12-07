import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Challenge, PeerReviewDecision, PeerReviewQueueItem, ProofSubmission } from '../types';
import { useAuth } from '../services/auth/AuthContext';
import { api } from '../services/api';
import {
  fetchPeerReviewQueueFromFirestore,
  submitPeerReviewInFirestore,
} from '../services/firebase/firestoreService';
import { EmptyState } from '../components/EmptyState';
import { FormattedDescription } from '../components/FormattedDescription';
import { ImageModal } from '../components/ImageModal';
import { StartChallengeNoticeModal } from '../components/StartChallengeNoticeModal';
import { UserAvatar } from '../components/UserAvatar';
import {
  INELIGIBLE_CHALLENGE_MESSAGE,
  isChallengeActive,
  isChallengeExpiringSoon,
  getChallengeRemainingLabel,
  isUserEligibleForChallenge,
  formatEligibleCategoriesLabel,
} from '../utils/challengeUtils';
import {
  Award,
  CheckCircle,
  HelpCircle,
  Clock,
  ArrowRight,
  PlusCircle,
  AlertCircle,
  Scale,
  ThumbsUp,
  ThumbsDown,
  Image as ImageIcon,
  Film,
  CheckCircle2,
  Lock,
} from 'lucide-react';

interface ChallengePageProps {
  challenges?: Challenge[];
  isActive?: boolean;
  onNavigateToProof: () => void;
  onSelectChallengeForProof?: (challengeId: string) => void;
  onNavigateToTopAdmin?: () => void;
  onChallengeDataUpdated?: () => void;
  focusPeerReview?: boolean;
  onClearFocusPeerReview?: () => void;
}

export const ChallengePage: React.FC<ChallengePageProps> = ({
  challenges = [],
  isActive = true,
  onNavigateToProof,
  onSelectChallengeForProof,
  onNavigateToTopAdmin,
  onChallengeDataUpdated,
  focusPeerReview = false,
  onClearFocusPeerReview,
}) => {
  const { user, isAuthenticated, isAdmin, isTopAdmin, refreshUser } = useAuth();
  const safeChallenges = Array.isArray(challenges) ? challenges : [];
  // Feature 5: Expired challenges (>7 days) automatically disappear from active challenges view
  const activeChallenges = safeChallenges.filter((c) => isChallengeActive(c));

  const [selectedChallengeId, setSelectedChallengeId] = useState<string | null>(
    activeChallenges.length > 0 ? activeChallenges[0].id : null
  );
  const [eligibilityError, setEligibilityError] = useState<string | null>(null);
  const [pendingNoticeChallenge, setPendingNoticeChallenge] = useState<Challenge | null>(null);
  const peerReviewSectionRef = useRef<HTMLElement | null>(null);

  // Peer Review Queue & Mandatory 5-Review Obligation State (Features 8 & 9)
  const [queueItems, setQueueItems] = useState<PeerReviewQueueItem[]>([]);
  const [obligations, setObligations] = useState<
    Record<string, { completed: number; required: number; challengeTitle: string }>
  >({});
  const [isLoadingQueue, setIsLoadingQueue] = useState(false);
  const [submittingVoteId, setSubmittingVoteId] = useState<string | null>(null);
  const [peerComments, setPeerComments] = useState<Record<string, string>>({});
  const [peerFeedback, setPeerFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [previewSubmission, setPreviewSubmission] = useState<ProofSubmission | null>(null);

  const selectedChallenge =
    activeChallenges.find((c) => c.id === selectedChallengeId) || activeChallenges[0] || null;

  const loadPeerReviewQueue = useCallback(async () => {
    if (!isAuthenticated || !user?.id) {
      setQueueItems([]);
      setObligations({});
      return;
    }

    setIsLoadingQueue(true);
    try {
      const [apiRes, fsRes] = await Promise.all([
        api.getPeerReviewQueue().catch(() => null),
        fetchPeerReviewQueueFromFirestore(user.id, undefined, user.email).catch(() => null),
      ]);

      const challengeById = new Map<string, Challenge>();
      safeChallenges.forEach((c) => c?.id && challengeById.set(c.id, c));
      const isItemEligibleForPeerQueue = (item: PeerReviewQueueItem) => {
        const sub = item?.submission;
        if (!sub?.id) return false;
        const isPersonal =
          sub.submissionCategory === 'PERSONAL' ||
          (!sub.challengeId && sub.submissionCategory !== 'CHALLENGE');
        if (isPersonal) return sub.status === 'PENDING';
        const ch = sub.challengeId ? challengeById.get(sub.challengeId) : undefined;
        return Boolean(ch ? ch.peerReviewEnabled === true : sub.peerReviewEnabled === true);
      };

      const mergedBySubId = new Map<string, PeerReviewQueueItem>();
      if (apiRes && Array.isArray(apiRes.assignments)) {
        for (const item of apiRes.assignments) {
          if (isItemEligibleForPeerQueue(item)) {
            mergedBySubId.set(item.submission.id, item);
          }
        }
      }
      if (fsRes && Array.isArray(fsRes.assignments)) {
        for (const item of fsRes.assignments) {
          if (isItemEligibleForPeerQueue(item)) {
            // Firestore holds authoritative persistent vote counts
            mergedBySubId.set(item.submission.id, item);
          }
        }
      }

      const mergedObligations: Record<string, { completed: number; required: number; challengeTitle: string }> = {};
      if (apiRes?.obligations) {
        for (const [cId, ob] of Object.entries(apiRes.obligations)) {
          const ch = challengeById.get(cId);
          if (!ch || ch.peerReviewEnabled === true) {
            mergedObligations[cId] = ob;
          }
        }
      }
      if (fsRes?.obligations) {
        for (const [cId, ob] of Object.entries(fsRes.obligations)) {
          const ch = challengeById.get(cId);
          if (ch && ch.peerReviewEnabled !== true) continue;
          const prev = mergedObligations[cId];
          mergedObligations[cId] = prev
            ? {
                completed: Math.max(prev.completed, ob.completed),
                required: ob.required || prev.required,
                challengeTitle: ob.challengeTitle || prev.challengeTitle,
              }
            : ob;
        }
      }

      const sortedMerged = Array.from(mergedBySubId.values()).sort((a, b) => {
        if (a.completedReviews !== b.completedReviews) {
          return a.completedReviews - b.completedReviews;
        }
        return (
          new Date(a.submission.submittedAt || 0).getTime() -
          new Date(b.submission.submittedAt || 0).getTime()
        );
      });

      setQueueItems(sortedMerged);
      setObligations(mergedObligations);
    } catch (err) {
      console.warn('[ChallengePage] Unable to load peer review queue:', err);
    } finally {
      setIsLoadingQueue(false);
    }
  }, [isAuthenticated, user?.id, user?.email, safeChallenges]);

  useEffect(() => {
    if (isActive) {
      loadPeerReviewQueue();
    }
  }, [isActive, loadPeerReviewQueue]);

  const scrollToPeerReview = useCallback(() => {
    peerReviewSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  useEffect(() => {
    if (focusPeerReview) {
      loadPeerReviewQueue();
      const timer = setTimeout(() => {
        scrollToPeerReview();
        onClearFocusPeerReview?.();
      }, 90);
      return () => clearTimeout(timer);
    }
  }, [focusPeerReview, loadPeerReviewQueue, scrollToPeerReview, onClearFocusPeerReview]);

  const handleSelectChallenge = (id: string) => {
    setSelectedChallengeId(id);
    setEligibilityError(null);
  };

  const handleStartChallenge = (challenge: Challenge) => {
    setEligibilityError(null);
    if (isAuthenticated && user && !isUserEligibleForChallenge(user, challenge)) {
      setEligibilityError(INELIGIBLE_CHALLENGE_MESSAGE);
      return;
    }
    if (challenge.peerReviewEnabled === true) {
      setPendingNoticeChallenge(challenge);
    } else {
      handleConfirmChallengeNotice(challenge);
    }
  };

  const handleConfirmChallengeNotice = (challenge: Challenge) => {
    setPendingNoticeChallenge(null);
    if (!isAuthenticated || !user) {
      onNavigateToProof();
      return;
    }
    if (onSelectChallengeForProof) {
      onSelectChallengeForProof(challenge.id);
    } else {
      onNavigateToProof();
    }
  };

  const handleCastPeerVote = async (submissionId: string, decision: PeerReviewDecision) => {
    if (!user) return;
    setSubmittingVoteId(submissionId);
    setPeerFeedback(null);
    const comment = (peerComments[submissionId] || '').trim() || undefined;

    try {
      let message = 'Peer review recorded.';
      let succeeded = false;

      // Primary: Firestore atomic transaction (authoritative cloud persistence)
      try {
        const fsRes = await submitPeerReviewInFirestore(submissionId, decision, user, comment);
        message = fsRes.message || message;
        succeeded = true;
        // Best-effort sync to server JSON store if it also tracks this submission
        api.submitPeerReview(submissionId, { decision, comment }).catch(() => {});
      } catch (fsErr: any) {
        const fsMsg = String(fsErr?.message || '');
        // Only fall back to local server API when submission isn't stored in Firestore
        if (
          fsMsg.includes('Submission not found') ||
          fsMsg.includes('Database') ||
          fsMsg.includes('offline')
        ) {
          const apiRes = await api.submitPeerReview(submissionId, { decision, comment });
          if (apiRes && apiRes.submission) {
            message = apiRes.message || message;
            succeeded = true;
          }
        } else {
          throw fsErr;
        }
      }

      if (succeeded) {
        setPeerFeedback({ type: 'success', text: message });
        setPeerComments((prev) => {
          const next = { ...prev };
          delete next[submissionId];
          return next;
        });
        await loadPeerReviewQueue();
        await refreshUser();
        onChallengeDataUpdated?.();
      }
    } catch (err: any) {
      setPeerFeedback({
        type: 'error',
        text: err?.message || 'Unable to submit peer review decision.',
      });
    } finally {
      setSubmittingVoteId(null);
    }
  };

  const obligationEntries = Object.entries(obligations);
  const showPeerReviewSection = true;

  return (
    <div className="space-y-6 animate-fadeIn pb-8">
      {/* Header */}
      <div className="border-b border-[#eadfce] pb-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#8b6508] mb-1">
              <Award className="w-3.5 h-3.5 text-[#e2a72e]" />
              <span>Environmental Campaigns</span>
            </div>
            <h1 className="font-serif-heading text-2xl sm:text-3xl font-bold text-[#40281d] tracking-tight">
              Movement Challenges
            </h1>
            <p className="text-xs sm:text-sm text-[#78675e] mt-1 max-w-xl leading-relaxed">
              Structured 7-day collective initiatives focused on replacing single-use plastic bags. Complete the actions, submit photo evidence, and earn verified points.
            </p>
          </div>

          <div className="flex items-center gap-2 self-start sm:self-auto">
            <button
              type="button"
              onClick={scrollToPeerReview}
              className="px-4 py-2 rounded-xl bg-[#fbf7ed] text-[#40281d] text-xs font-bold hover:bg-[#f4df9e]/60 transition-all border border-[#e8ce82] flex items-center gap-2 shadow-2xs cursor-pointer"
            >
              <Scale className="w-3.5 h-3.5 text-[#8b6508]" />
              <span>Review</span>
              {queueItems.length > 0 && (
                <span className="px-1.5 py-0.2 rounded-full text-[10px] font-extrabold bg-[#e2a72e] text-[#40281d]">
                  {queueItems.length}
                </span>
              )}
            </button>

            {isTopAdmin && onNavigateToTopAdmin && (
              <button
                onClick={onNavigateToTopAdmin}
                className="px-4 py-2 rounded-xl bg-[#40281d] text-[#e2a72e] text-xs font-bold hover:bg-[#523325] transition-all border border-[#e2a72e]/40 flex items-center gap-2 shadow-xs cursor-pointer"
              >
                <PlusCircle className="w-3.5 h-3.5" />
                <span>Manage Challenges</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {activeChallenges.length === 0 ? (
        <EmptyState
          icon={Award}
          title="No Active Challenges Right Now"
          description="There are currently no active 7-day movement challenges running. New campaigns are launched regularly by authorized administrators."
          actionLabel="Submit Personal Reusable Bag Proof"
          onAction={onNavigateToProof}
          secondaryLabel={isTopAdmin ? 'Create Challenge in Admin Panel' : undefined}
          onSecondaryAction={isTopAdmin ? onNavigateToTopAdmin : undefined}
        />
      ) : (
        <div className="space-y-4">
          {/* Challenge Selector List */}
          <div className="space-y-2">
            <h3 className="text-xs font-bold text-[#40281d] uppercase tracking-wider">
              Active 7-Day Campaigns ({activeChallenges.length})
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {activeChallenges.map((c) => {
                const isSelected = selectedChallenge?.id === c.id;
                const expiringSoon = isChallengeExpiringSoon(c);
                return (
                  <div
                    key={c.id || Math.random().toString()}
                    onClick={() => handleSelectChallenge(c.id)}
                    className={`p-3.5 rounded-2xl border transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-[#40281d] text-[#fffdf8] border-[#40281d] shadow-xs'
                        : 'bg-[#fffdf8] text-[#40281d] border-[#eadfce] hover:border-[#e2a72e]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                          className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full ${
                            isSelected
                              ? 'bg-white/20 text-[#e2a72e]'
                              : expiringSoon
                              ? 'bg-amber-50 text-amber-800 border border-amber-200'
                              : 'bg-[#dce8d8] text-[#365646]'
                          }`}
                        >
                          {getChallengeRemainingLabel(c)}
                        </span>
                        {c.peerReviewEnabled === true && (
                          <span
                            className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                              isSelected
                                ? 'bg-[#e2a72e]/20 text-[#f4df9e]'
                                : 'bg-[#f4df9e]/70 text-[#694c03]'
                            }`}
                          >
                            Peer Review
                          </span>
                        )}
                      </div>
                      <span
                        className={`text-xs font-bold shrink-0 ${
                          isSelected ? 'text-[#e2a72e]' : 'text-[#8b6508]'
                        }`}
                      >
                        +{c.pointsReward || 0} Pts
                      </span>
                    </div>
                    <h4 className="font-bold text-sm leading-snug line-clamp-2">{c.title}</h4>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Selected Challenge Detail View */}
          {selectedChallenge && (
            <div className="app-card p-5 sm:p-7 border border-[#eadfce] space-y-5">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-[#f4df9e]/70 text-[#5c463b] border border-[#e8ce82]">
                      {getChallengeRemainingLabel(selectedChallenge)} (7-Day Window)
                    </span>
                    {selectedChallenge.peerReviewEnabled === true && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-[#dce8d8] text-[#365646] border border-[#c4d9bf]">
                        <Scale className="w-3 h-3" />
                        <span>Peer Review Enabled</span>
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-xs text-[#78675e]">
                    <Clock className="w-3.5 h-3.5 text-[#e2a72e]" />
                    <span>Fixed Reward: +{selectedChallenge.pointsReward || 0} Verified Points</span>
                  </div>
                </div>

                <h2 className="font-serif-heading text-xl sm:text-2xl font-bold text-[#40281d] tracking-tight mb-3">
                  {selectedChallenge.title}
                </h2>
                <FormattedDescription text={selectedChallenge.description} />
              </div>

              {/* Rules & Actions */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-4 border-t border-[#eadfce]">
                {/* Required Actions */}
                <div className="space-y-2.5">
                  <h4 className="text-xs font-bold text-[#40281d] uppercase tracking-wider flex items-center gap-1.5">
                    <CheckCircle className="w-4 h-4 text-[#46705b]" />
                    <span>Required Actions</span>
                  </h4>
                  {selectedChallenge.requiredActions && selectedChallenge.requiredActions.length > 0 ? (
                    <ul className="space-y-2">
                      {selectedChallenge.requiredActions.map((action, i) => (
                        <li
                          key={i}
                          className="text-xs text-[#5c463b] flex items-start gap-2 bg-[#fbf7ed] p-2.5 rounded-xl border border-[#eadfce]"
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-[#46705b] mt-1.5 flex-shrink-0" />
                          <span>{action}</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-[#78675e]">Standard reusable bag verification rules apply.</p>
                  )}
                </div>

                {/* Rules & Eligibility */}
                <div className="space-y-2.5">
                  <h4 className="text-xs font-bold text-[#40281d] uppercase tracking-wider flex items-center gap-1.5">
                    <HelpCircle className="w-4 h-4 text-[#e2a72e]" />
                    <span>Eligibility &amp; Rules</span>
                  </h4>
                  <div className="space-y-2 text-xs text-[#5c463b]">
                    <div className="bg-[#fbf7ed] p-2.5 rounded-xl border border-[#eadfce]">
                      <span className="font-bold text-[#40281d] block mb-0.5">Eligible Categories:</span>
                      <span>
                        {formatEligibleCategoriesLabel(
                          selectedChallenge.eligibleCategories,
                          selectedChallenge.eligibilityRequirements
                        )}
                      </span>
                    </div>

                    {selectedChallenge.peerReviewEnabled === true && (
                      <div className="bg-[#f4df9e]/30 p-2.5 rounded-xl border border-[#e8ce82] text-[11px] text-[#5c463b]">
                        <strong className="text-[#40281d]">Peer Review Participation:</strong> Participants must complete at least <strong>5 peer reviews</strong> of fellow members&apos; submissions in this challenge before receiving their own challenge points.
                      </div>
                    )}

                    {selectedChallenge.rules && selectedChallenge.rules.length > 0 && (
                      <ul className="space-y-1.5 pt-1">
                        {selectedChallenge.rules.map((rule, i) => (
                          <li key={i} className="flex items-start gap-2 text-[11px] text-[#78675e]">
                            <span className="text-[#e2a72e]">•</span>
                            <span>{rule}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>

              {eligibilityError && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-semibold flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 flex-shrink-0 text-red-600" />
                  <span>{eligibilityError}</span>
                </div>
              )}

              {/* Action Call to action */}
              <div className="pt-4 border-t border-[#eadfce] flex flex-col sm:flex-row items-center justify-between gap-3">
                <div className="text-xs text-[#78675e]">
                  Submissions require photo or video evidence showing your reusable bag in use.
                </div>
                <button
                  onClick={() => handleStartChallenge(selectedChallenge)}
                  className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] transition-all flex items-center justify-center gap-2 shadow-xs cursor-pointer active:scale-98"
                >
                  <span>Start Challenge</span>
                  <ArrowRight className="w-3.5 h-3.5 text-[#e2a72e]" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Peer Review Participation Queue & Obligation Progress (Features 8 & 9) */}
      {showPeerReviewSection && (
        <section
          id="peer-review-section"
          ref={peerReviewSectionRef}
          className="app-card p-5 sm:p-6 border border-[#eadfce] space-y-4"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#eadfce] pb-3">
            <div>
              <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#8b6508]">
                <Scale className="w-3.5 h-3.5 text-[#e2a72e]" />
                <span>Peer Review Verification</span>
              </div>
              <h2 className="font-serif-heading text-lg font-bold text-[#40281d]">
                Community Peer Review Queue
              </h2>
              <p className="text-xs text-[#78675e]">
                Review fellow participants&apos; submissions fairly. Decisions are final once submitted and cannot be edited.
              </p>
            </div>
          </div>

          {peerFeedback && (
            <div
              className={`p-3 rounded-xl text-xs flex items-center gap-2 ${
                peerFeedback.type === 'success'
                  ? 'bg-[#dce8d8] border border-[#c4d9bf] text-[#365646]'
                  : 'bg-red-50 border border-red-200 text-red-700'
              }`}
            >
              {peerFeedback.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-[#46705b] flex-shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0" />
              )}
              <span>{peerFeedback.text}</span>
            </div>
          )}

          {/* Mandatory 5-Review Obligation Progress Bars */}
          {obligationEntries.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {obligationEntries.map(([cId, ob]) => {
                const completed = Math.min(ob.completed, ob.required);
                const pct = Math.min(100, Math.round((completed / ob.required) * 100));
                const fulfilled = ob.completed >= ob.required;
                return (
                  <div
                    key={cId}
                    className={`p-3.5 rounded-2xl border ${
                      fulfilled
                        ? 'bg-[#dce8d8]/60 border-[#c4d9bf]'
                        : 'bg-[#fbf7ed] border-[#e8ce82]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <span className="text-xs font-bold text-[#40281d] truncate">
                        {ob.challengeTitle}
                      </span>
                      <span
                        className={`text-[10px] font-extrabold px-2 py-0.5 rounded-full shrink-0 ${
                          fulfilled
                            ? 'bg-[#46705b] text-white'
                            : 'bg-[#f4df9e] text-[#694c03]'
                        }`}
                      >
                        {ob.completed} / {ob.required} Reviews
                      </span>
                    </div>
                    <div className="w-full h-2 rounded-full bg-white border border-[#eadfce] overflow-hidden">
                      <div
                        className={`h-full transition-all ${
                          fulfilled ? 'bg-[#46705b]' : 'bg-[#e2a72e]'
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <p className="text-[11px] text-[#5c463b] mt-1.5 flex items-center gap-1">
                      {fulfilled ? (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5 text-[#46705b]" />
                          <span>Requirement met! Your earned challenge points unlock automatically once 4+ peer reviews are in.</span>
                        </>
                      ) : (
                        <>
                          <Lock className="w-3.5 h-3.5 text-[#8b6508]" />
                          <span>
                            Complete {ob.required - ob.completed} more peer review(s) to unlock your challenge points.
                          </span>
                        </>
                      )}
                    </p>
                  </div>
                );
              })}
            </div>
          )}

          {/* Assigned Submissions to Review */}
          {!isAuthenticated ? (
            <div className="p-4 rounded-2xl bg-[#fbf7ed] border border-[#eadfce] text-xs text-[#5c463b] flex flex-col sm:flex-row items-center justify-between gap-3">
              <span>Sign in to inspect fellow members&apos; submissions and complete your 5 peer reviews.</span>
              <button
                type="button"
                onClick={onNavigateToProof}
                className="px-4 py-2 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] cursor-pointer shrink-0"
              >
                Sign In to Review
              </button>
            </div>
          ) : isLoadingQueue ? (
            <div className="py-6 text-center text-xs text-[#78675e]">
              Loading peer review assignments...
            </div>
          ) : queueItems.length === 0 ? (
            <div className="p-4 rounded-2xl bg-[#fbf7ed] border border-[#eadfce] text-xs text-[#78675e] text-center">
              No pending peer submissions need your review right now. Check back soon as new members submit evidence.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {queueItems.map(({ submission: sub, challengeTitle, completedReviews, maxReviews }) => {
                const isVideo =
                  sub.mediaType === 'video' ||
                  Boolean(sub.videoUrl) ||
                  (sub.evidenceUrl && sub.evidenceUrl.startsWith('data:video/'));
                const isBusy = submittingVoteId === sub.id;
                const isPersonal =
                  sub.submissionCategory === 'PERSONAL' ||
                  (!sub.challengeId && sub.submissionCategory !== 'CHALLENGE');
                const ownerName = sub.userName || 'Movement Member';

                return (
                  <div
                    key={sub.id}
                    className="p-4 rounded-2xl bg-[#fffdf8] border border-[#eadfce] shadow-2xs flex flex-col justify-between gap-3"
                  >
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border truncate ${
                            isPersonal
                              ? 'bg-[#dce8d8]/80 text-[#365646] border-[#c4d9bf]'
                              : 'bg-[#f4df9e]/70 text-[#694c03] border-[#e8ce82]'
                          }`}
                        >
                          {isPersonal ? 'Personal Activity (1 Peer Review)' : challengeTitle}
                        </span>
                        <span className="text-[10px] font-bold text-[#78675e] shrink-0">
                          {completedReviews} / {maxReviews} review{maxReviews === 1 ? '' : 's'}
                        </span>
                      </div>

                      <div className="flex items-center gap-2 py-1 px-2.5 rounded-xl bg-[#fbf7ed] border border-[#eadfce]">
                        <UserAvatar
                          src={sub.userProfileImageUrl}
                          alt={ownerName}
                          fallbackText={ownerName}
                          imgClassName="w-6 h-6 rounded-full object-cover border border-[#e2a72e]/50 shrink-0"
                          fallbackClassName="w-6 h-6 rounded-full bg-[#40281d] text-[#e2a72e] text-[10px] font-bold flex items-center justify-center shrink-0"
                        />
                        <span className="text-[11px] font-semibold text-[#5c463b] truncate">
                          Submitted by <strong className="text-[#40281d]">{ownerName}</strong>
                        </span>
                      </div>

                      <div className="text-xs font-bold text-[#40281d]">
                        {sub.actionType.replace(/_/g, ' ')}
                      </div>

                      <p className="text-xs text-[#5c463b] leading-relaxed">
                        {sub.description}
                      </p>

                      {(sub.proofImageUrl || sub.evidenceUrl || sub.videoUrl) && (
                        <button
                          type="button"
                          onClick={() => setPreviewSubmission(sub)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#fbf7ed] border border-[#eadfce] hover:border-[#e2a72e] text-[11px] font-bold text-[#40281d] cursor-pointer"
                        >
                          {isVideo ? (
                            <Film className="w-3.5 h-3.5 text-[#46705b]" />
                          ) : (
                            <ImageIcon className="w-3.5 h-3.5 text-[#e2a72e]" />
                          )}
                          <span>Inspect Submitted {isVideo ? 'Video' : 'Photo'} Evidence</span>
                        </button>
                      )}
                    </div>

                    <div className="space-y-2 pt-2 border-t border-[#eadfce]">
                      <input
                        type="text"
                        value={peerComments[sub.id] || ''}
                        onChange={(e) =>
                          setPeerComments((prev) => ({ ...prev, [sub.id]: e.target.value }))
                        }
                        placeholder="Optional brief note..."
                        disabled={isBusy}
                        className="w-full px-3 py-1.5 rounded-xl bg-white border border-[#eadfce] text-xs text-[#40281d] placeholder-[#a69888] focus:border-[#e2a72e] focus:outline-hidden"
                      />
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleCastPeerVote(sub.id, 'APPROVE')}
                          className="py-2 px-3 rounded-xl bg-[#46705b] hover:bg-[#365646] disabled:opacity-50 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                        >
                          <ThumbsUp className="w-3.5 h-3.5" />
                          <span>APPROVE</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleCastPeerVote(sub.id, 'REJECT')}
                          className="py-2 px-3 rounded-xl bg-rose-700 hover:bg-rose-800 disabled:opacity-50 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                        >
                          <ThumbsDown className="w-3.5 h-3.5" />
                          <span>REJECT</span>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {previewSubmission && (
        <ImageModal
          isOpen={!!previewSubmission}
          onClose={() => setPreviewSubmission(null)}
          imageUrl={previewSubmission.proofImageUrl || previewSubmission.evidenceUrl || ''}
          videoUrl={previewSubmission.videoUrl}
          mediaType={previewSubmission.mediaType}
          title={`Peer Review Evidence - ${previewSubmission.actionType.replace(/_/g, ' ')}`}
          submitterName={previewSubmission.userName || 'Movement Participant'}
          submittedAt={previewSubmission.submittedAt}
          actionType={previewSubmission.actionType}
          cloudinaryPublicId={previewSubmission.cloudinaryPublicId}
          status={previewSubmission.status}
        />
      )}
      <StartChallengeNoticeModal
        challenge={pendingNoticeChallenge}
        onConfirm={handleConfirmChallengeNotice}
        onCancel={() => setPendingNoticeChallenge(null)}
      />
    </div>
  );
};
