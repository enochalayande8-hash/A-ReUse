import React, { useEffect, useState } from 'react';
import { useAuth } from '../services/auth/AuthContext';
import { Challenge, MasterChallengeRegistration, ProofSubmission } from '../types';
import { api } from '../services/api';
import { fetchMyMasterChallengeRegistrationsFromFirestore } from '../services/firebase/firestoreService';
import { FormattedDescription } from '../components/FormattedDescription';
import { StartChallengeNoticeModal } from '../components/StartChallengeNoticeModal';
import {
  INELIGIBLE_CHALLENGE_MESSAGE,
  isChallengeActive,
  isChallengeExpiringSoon,
  getChallengeRemainingLabel,
  isUserEligibleForChallenge,
  formatEligibleCategoriesLabel,
  getChallengeButtonState,
  isMasterChallenge,
} from '../utils/challengeUtils';
import { getDailyEnvironmentalFact } from '../utils/environmentalEducation';
import {
  ShoppingBag,
  Trash2,
  CloudRain,
  Award,
  ArrowRight,
  TrendingUp,
  MessageSquare,
  Sparkles,
  CheckCircle,
  UploadCloud,
  Leaf,
  Clock,
  AlertCircle,
  Scale,
  Flame,
  RefreshCw,
} from 'lucide-react';

interface HomeDashboardProps {
  challenges?: Challenge[];
  userSubmissions?: ProofSubmission[];
  onNavigate: (tab: string) => void;
  onSelectChallengeForProof?: (challengeId: string) => void;
  onNavigateToPeerReview?: () => void;
  pendingSubmissionsCount?: number;
  hasActivePeerReviewChallenge?: boolean;
}

export const HomeDashboard: React.FC<HomeDashboardProps> = ({
  challenges = [],
  userSubmissions = [],
  onNavigate,
  onSelectChallengeForProof,
  onNavigateToPeerReview,
  pendingSubmissionsCount = 0,
  hasActivePeerReviewChallenge = false,
}) => {
  const { user, isAuthenticated } = useAuth();
  const [eligibilityError, setEligibilityError] = useState<string | null>(null);
  const [pendingNoticeChallenge, setPendingNoticeChallenge] = useState<Challenge | null>(null);
  const [factOffset, setFactOffset] = useState(0);
  const [masterRegs, setMasterRegs] = useState<MasterChallengeRegistration[]>([]);
  const safeChallenges = Array.isArray(challenges) ? challenges : [];
  const dailyFact = getDailyEnvironmentalFact(factOffset);

  useEffect(() => {
    if (!isAuthenticated || !user?.id) {
      setMasterRegs([]);
      return;
    }
    let cancelled = false;
    api
      .getMyMasterChallengeRegistrations()
      .then((res) => {
        if (!cancelled) setMasterRegs(res.registrations || []);
      })
      .catch(async () => {
        const fsRegs = await fetchMyMasterChallengeRegistrationsFromFirestore(user.id).catch(() => []);
        if (!cancelled) setMasterRegs(fsRegs);
      });
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, user?.id]);

  const activeChallenge = safeChallenges.find((c) => isChallengeActive(c));
  const expiringSoon = activeChallenge ? isChallengeExpiringSoon(activeChallenge) : false;
  const challengeCta = getChallengeButtonState(activeChallenge, user, userSubmissions);

  const hasVerifiedActivity =
    (user?.verifiedActionsCount || 0) > 0 ||
    (user?.verifiedPoints || 0) > 0 ||
    (user?.verifiedBagsAvoided || 0) > 0;

  const activeStreak = Math.max(user?.streakCount || 0, user?.verifiedActionsCount || 0);

  const handleParticipateInChallenge = (challenge: Challenge) => {
    setEligibilityError(null);
    if (challengeCta.action === 'VIEW_STATUS') {
      onNavigate('proof');
      return;
    }
    if (challengeCta.action === 'COMPLETE_REVIEWS') {
      if (onNavigateToPeerReview) onNavigateToPeerReview();
      else onNavigate('challenge');
      return;
    }
    if (isAuthenticated && !isUserEligibleForChallenge(user, challenge)) {
      setEligibilityError(INELIGIBLE_CHALLENGE_MESSAGE);
      return;
    }
    if (isMasterChallenge(challenge)) {
      const hasReg = masterRegs.some((r) => r.challengeId === challenge.id);
      if (!hasReg) {
        onNavigate('challenge');
        return;
      }
    }
    if (challenge.peerReviewEnabled === true) {
      setPendingNoticeChallenge(challenge);
    } else {
      handleConfirmChallengeNotice(challenge);
    }
  };

  const handleConfirmChallengeNotice = (challenge: Challenge) => {
    setPendingNoticeChallenge(null);
    if (onSelectChallengeForProof) {
      onSelectChallengeForProof(challenge.id);
    } else {
      onNavigate('proof');
    }
  };

  return (
    <div className="space-y-6 animate-fadeIn pb-8">
      {/* 1. Header Greeting (Warm, personal, friendly) */}
      <section className="pt-1">
        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#f4df9e]/50 border border-[#e8ce82] text-[#5c463b] text-[11px] font-bold uppercase tracking-wider mb-2.5">
          <Sparkles className="w-3 h-3 text-[#e2a72e]" />
          <span>Awareness Global • Stay Aware</span>
        </div>

        <h1 className="font-serif-heading text-2xl sm:text-3xl font-bold text-[#40281d] tracking-tight leading-tight">
          {isAuthenticated && user?.fullName
            ? `Welcome, ${user.fullName.split(' ')[0]} 👋`
            : 'Welcome to Awareness Global 👋'}
        </h1>

        <p className="mt-1.5 text-xs sm:text-sm text-[#78675e] leading-relaxed max-w-xl">
          A worldwide movement to eliminate single-use plastic bags. Carry reusable bags, share verified photographic proof, and build official environmental impact.
        </p>
      </section>

      {/* 2. Rank + Connect Quick-Grid (Friendly A-ReUse Style) */}
      <section className="grid grid-cols-2 gap-3">
        <button
          onClick={() => onNavigate('rank')}
          className="quick-card bg-[#f4df9e] hover:bg-[#eed78f] border border-[#e6cb7a] text-[#40281d] shadow-xs cursor-pointer group"
        >
          <div className="w-10 h-10 rounded-2xl bg-white/70 flex items-center justify-center text-[#40281d] flex-shrink-0 group-hover:scale-105 transition-transform">
            <TrendingUp className="w-5 h-5 text-[#8b6508]" />
          </div>
          <div className="min-w-0">
            <div className="font-bold text-sm leading-tight text-[#40281d] flex items-center gap-1">
              <span>Rank</span>
              <ArrowRight className="w-3 h-3 opacity-60 group-hover:translate-x-0.5 transition-transform" />
            </div>
            <p className="text-[11px] text-[#5c463b] truncate mt-0.5">Global standings</p>
          </div>
        </button>

        <button
          onClick={() => onNavigate('connect')}
          className="quick-card bg-[#dce8d8] hover:bg-[#cee0c9] border border-[#c4d9bf] text-[#40281d] shadow-xs cursor-pointer group"
        >
          <div className="w-10 h-10 rounded-2xl bg-white/70 flex items-center justify-center text-[#40281d] flex-shrink-0 group-hover:scale-105 transition-transform">
            <MessageSquare className="w-5 h-5 text-[#46705b]" />
          </div>
          <div className="min-w-0">
            <div className="font-bold text-sm leading-tight text-[#40281d] flex items-center gap-1">
              <span>Connect</span>
              <ArrowRight className="w-3 h-3 opacity-60 group-hover:translate-x-0.5 transition-transform" />
            </div>
            <p className="text-[11px] text-[#5c463b] truncate mt-0.5">Movement peers</p>
          </div>
        </button>
      </section>

      {(hasActivePeerReviewChallenge || pendingSubmissionsCount > 0) && (
        <section>
          <button
            onClick={() => (onNavigateToPeerReview ? onNavigateToPeerReview() : onNavigate('challenge'))}
            className="w-full p-3.5 rounded-2xl bg-[#fffdf8] hover:bg-[#fbf7ed] border border-[#e8ce82] text-[#40281d] shadow-2xs flex items-center justify-between gap-3 transition-all cursor-pointer group"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-xl bg-[#f4df9e]/70 text-[#8b6508] flex items-center justify-center shrink-0">
                <Scale className="w-4 h-4" />
              </div>
              <div className="text-left min-w-0">
                <div className="text-xs sm:text-sm font-bold text-[#40281d] flex items-center gap-2">
                  <span>Review Fellow Submissions</span>
                  {pendingSubmissionsCount > 0 && (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-[#e2a72e] text-[#40281d]">
                      {pendingSubmissionsCount} waiting
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-[#78675e] truncate">
                  Complete 5 peer reviews after submitting to unlock challenge points
                </p>
              </div>
            </div>
            <span className="px-3 py-1.5 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold shrink-0 flex items-center gap-1 group-hover:bg-[#523325]">
              <span>Review</span>
              <ArrowRight className="w-3 h-3 text-[#e2a72e]" />
            </span>
          </button>
        </section>
      )}

      {/* 3. Current Challenge (Warm, inviting movement card) */}
      <section className="app-card p-5 sm:p-6 border border-[#eadfce]">
        <div className="flex items-center justify-between mb-3 gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg bg-[#f4df9e]/80 flex items-center justify-center text-[#8b6508]">
              <Award className="w-4 h-4" />
            </div>
            <span className="text-[11px] font-bold uppercase tracking-wider text-[#78675e]">
              Current Challenge
            </span>
          </div>

          {activeChallenge && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <span
                className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${
                  expiringSoon
                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                    : 'bg-[#dce8d8] text-[#365646] border-[#c4d9bf]'
                }`}
              >
                <Clock className="w-3 h-3" />
                <span>{getChallengeRemainingLabel(activeChallenge)}</span>
              </span>
              {isMasterChallenge(activeChallenge) && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#40281d] text-[#f4df9e] border border-[#e8ce82]">
                  <span>Master Challenge</span>
                </span>
              )}
              {activeChallenge.peerReviewEnabled === true && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#f4df9e]/70 text-[#5c463b] border border-[#e8ce82]">
                  <Scale className="w-3 h-3 text-[#8b6508]" />
                  <span>Peer Review</span>
                </span>
              )}
            </div>
          )}
        </div>

        {activeChallenge ? (
          <div className="space-y-3">
            <h3 className="font-serif-heading text-lg sm:text-xl font-bold text-[#40281d] leading-snug">
              {activeChallenge.title}
            </h3>

            <FormattedDescription text={activeChallenge.description} />

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-[#f4df9e]/60 border border-[#e8ce82] text-xs font-bold text-[#5c463b]">
                <Award className="w-3.5 h-3.5 text-[#8b6508]" />
                <span>+{activeChallenge.pointsReward} Verified Points</span>
              </span>
              <span className="px-2.5 py-1 rounded-xl bg-[#fbf7ed] border border-[#eadfce] text-[11px] text-[#78675e]">
                Eligible:{' '}
                {formatEligibleCategoriesLabel(
                  activeChallenge.eligibleCategories,
                  activeChallenge.eligibilityRequirements
                )}
              </span>
            </div>

            {eligibilityError && (
              <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-semibold flex items-center gap-2">
                <AlertCircle className="w-4 h-4 flex-shrink-0 text-red-600" />
                <span>{eligibilityError}</span>
              </div>
            )}

            <div className="pt-4 border-t border-[#eadfce] flex items-center justify-between gap-3">
              <button
                onClick={() => onNavigate('challenge')}
                className="text-xs font-bold text-[#5c463b] hover:text-[#40281d] flex items-center gap-1 transition-colors cursor-pointer"
              >
                <span>View Details</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>

              <div className="flex flex-col items-end gap-1">
                <button
                  disabled={challengeCta.disabled}
                  onClick={() => handleParticipateInChallenge(activeChallenge)}
                  className="px-4 py-2.5 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] disabled:opacity-50 transition-all flex items-center gap-1.5 shadow-xs cursor-pointer active:scale-98"
                >
                  <UploadCloud className="w-3.5 h-3.5 text-[#e2a72e]" />
                  <span>{challengeCta.label}</span>
                </button>
                {challengeCta.helperText && (
                  <span className="text-[10px] font-semibold text-[#8b6508]">
                    {challengeCta.helperText}
                  </span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="py-6 text-center space-y-2">
            <p className="text-sm font-bold text-[#40281d]">
              No active challenge announced right now
            </p>
            <p className="text-xs text-[#78675e] max-w-sm mx-auto">
              New community challenges are announced regularly by administrators. You can still submit photographic proof for any reusable bag trip!
            </p>
            <div className="pt-2">
              <button
                onClick={() => onNavigate('proof')}
                className="px-4 py-2 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] transition-all inline-flex items-center gap-1.5 shadow-xs cursor-pointer"
              >
                <UploadCloud className="w-3.5 h-3.5 text-[#e2a72e]" />
                <span>Submit Action Proof</span>
              </button>
            </div>
          </div>
        )}
      </section>

      {/* 4. Verified Environmental Impact (Friendly 4-Card Soft Tone Grid) */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="font-serif-heading text-lg font-bold text-[#40281d]">
              Verified Environmental Impact
            </h2>
            <p className="text-[11px] text-[#78675e]">
              Only actions approved by authorized administrators count toward official figures.
            </p>
          </div>

          {hasVerifiedActivity && (
            <div className="flex items-center gap-1.5 flex-wrap justify-end">
              {activeStreak >= 2 && (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-[#f4df9e]/80 text-[#694c03] text-[11px] font-bold border border-[#e8ce82]">
                  <Flame className="w-3 h-3 text-[#8b6508]" />
                  <span>{activeStreak}-Action Streak</span>
                </span>
              )}
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-[#dce8d8] text-[#365646] text-[11px] font-bold border border-[#c4d9bf]">
                <CheckCircle className="w-3 h-3 text-[#46705b]" />
                <span>Verified Active</span>
              </span>
            </div>
          )}
        </div>

        {hasVerifiedActivity && user ? (
          <div className="grid grid-cols-2 gap-3">
            {/* Metric 1: Reusable Uses (Soft Leaf Green) */}
            <div className="rounded-2xl p-4 bg-[#dce8d8]/80 border border-[#c8dbc3] flex flex-col justify-between shadow-2xs">
              <div className="flex items-center justify-between text-[#46705b] mb-2">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#365646]">
                  Reusable Uses
                </span>
                <div className="w-8 h-8 rounded-xl bg-white/70 flex items-center justify-center text-[#46705b]">
                  <ShoppingBag className="w-4 h-4" />
                </div>
              </div>
              <div>
                <span className="font-serif-heading text-2xl sm:text-3xl font-bold text-[#40281d]">
                  {user.verifiedReusableBagUses || 0}
                </span>
                <span className="text-[11px] text-[#5c463b] block mt-0.5">Verified bag trips</span>
              </div>
            </div>

            {/* Metric 2: Bags Avoided (Soft Warm Blush) */}
            <div className="rounded-2xl p-4 bg-[#f3ddd2]/80 border border-[#e8cbbe] flex flex-col justify-between shadow-2xs">
              <div className="flex items-center justify-between text-[#a0522d] mb-2">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#7e3d1b]">
                  Bags Avoided
                </span>
                <div className="w-8 h-8 rounded-xl bg-white/70 flex items-center justify-center text-[#a0522d]">
                  <Trash2 className="w-4 h-4" />
                </div>
              </div>
              <div>
                <span className="font-serif-heading text-2xl sm:text-3xl font-bold text-[#40281d]">
                  {user.verifiedBagsAvoided || 0}
                </span>
                <span className="text-[11px] text-[#5c463b] block mt-0.5">Plastics prevented</span>
              </div>
            </div>

            {/* Metric 3: CO₂e Avoided (Soft Lavender Mist) */}
            <div className="rounded-2xl p-4 bg-[#e8e1ef]/80 border border-[#d6cde0] flex flex-col justify-between shadow-2xs">
              <div className="flex items-center justify-between text-[#5e4b7b] mb-2">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#4d3a68]">
                  CO₂e Offset
                </span>
                <div className="w-8 h-8 rounded-xl bg-white/70 flex items-center justify-center text-[#5e4b7b]">
                  <CloudRain className="w-4 h-4" />
                </div>
              </div>
              <div>
                <span className="font-serif-heading text-xl sm:text-2xl font-bold text-[#40281d]">
                  {(user.verifiedCo2eAvoidedGramsMin / 1000).toFixed(1)}–{(user.verifiedCo2eAvoidedGramsMax / 1000).toFixed(1)}
                </span>
                <span className="text-[11px] text-[#5c463b] block mt-0.5">Kilograms CO₂e</span>
              </div>
            </div>

            {/* Metric 4: Verified Points (Soft Warm Gold) */}
            <div className="rounded-2xl p-4 bg-[#f4df9e]/80 border border-[#e8ce82] flex flex-col justify-between shadow-2xs">
              <div className="flex items-center justify-between text-[#8b6508] mb-2">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#694c03]">
                  Verified Points
                </span>
                <div className="w-8 h-8 rounded-xl bg-white/70 flex items-center justify-center text-[#8b6508]">
                  <Award className="w-4 h-4" />
                </div>
              </div>
              <div>
                <span className="font-serif-heading text-2xl sm:text-3xl font-bold text-[#40281d]">
                  {user.verifiedPoints || 0}
                </span>
                <span className="text-[11px] text-[#5c463b] block mt-0.5">Official points</span>
              </div>
            </div>
          </div>
        ) : (
          <div className="app-card p-6 text-center space-y-3">
            <div className="w-12 h-12 rounded-2xl bg-[#f4df9e]/60 text-[#8b6508] mx-auto flex items-center justify-center">
              <ShoppingBag className="w-6 h-6" />
            </div>
            <h3 className="font-serif-heading text-base font-bold text-[#40281d]">
              Ready for Your First Verified Action?
            </h3>
            <p className="text-xs text-[#78675e] max-w-sm mx-auto leading-relaxed">
              Use a reusable bag on your next grocery or market trip, snap photographic evidence, and upload it for official review.
            </p>
            <div className="pt-2">
              <button
                onClick={() => onNavigate('proof')}
                className="px-4 py-2.5 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] transition-all inline-flex items-center gap-1.5 shadow-xs cursor-pointer active:scale-98"
              >
                <UploadCloud className="w-3.5 h-3.5 text-[#e2a72e]" />
                <span>Submit Your First Proof</span>
              </button>
            </div>
          </div>
        )}
      </section>

      {/* 5. Stay Aware Educational Insight Card */}
      <section className="app-card p-4 sm:p-5 bg-gradient-to-br from-[#fffdf8] to-[#fbf7ed] border border-[#eadfce]">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-2xl bg-[#dce8d8] text-[#46705b] flex items-center justify-center flex-shrink-0 mt-0.5">
            <Leaf className="w-4 h-4" />
          </div>
          <div className="flex-1 min-w-0 space-y-1.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h4 className="text-xs font-bold text-[#40281d] uppercase tracking-wider">
                Stay Aware: {dailyFact.source} Insight
              </h4>
              <button
                type="button"
                onClick={() => setFactOffset((prev) => prev + 1)}
                className="inline-flex items-center gap-1 text-[10px] font-bold text-[#8b6508] hover:text-[#40281d] cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Next Fact</span>
              </button>
            </div>
            <p className="text-xs text-[#5c463b] leading-relaxed">
              {dailyFact.fact}
            </p>
            <p className="text-[11px] text-[#365646] bg-[#dce8d8]/50 border border-[#c4d9bf] rounded-xl px-2.5 py-1.5">
              <strong>Practical Tip:</strong> {dailyFact.actionTip}
            </p>
            <p className="text-[10px] text-[#78675e]">
              Source: {dailyFact.citationTitle}
            </p>
          </div>
        </div>
      </section>

      <StartChallengeNoticeModal
        challenge={pendingNoticeChallenge}
        onConfirm={handleConfirmChallengeNotice}
        onCancel={() => setPendingNoticeChallenge(null)}
      />
    </div>
  );
};
