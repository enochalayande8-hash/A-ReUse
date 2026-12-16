import React, { useState } from 'react';
import { useAuth } from '../services/auth/AuthContext';
import { Challenge, MasterChallengeRegistration, ProofSubmission } from '../types';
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
  isMasterHostedChildChallenge,
  isAnyMasterScopeChallenge,
  getMasterContainerId,
} from '../utils/challengeUtils';
import { getDailyEnvironmentalFact } from '../utils/environmentalEducation';
import { formatCo2eRangeNumbers, resolveUserCo2eGramsRange } from '../utils/impactUtils';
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
  Users,
  WifiOff,
} from 'lucide-react';
import {
  isDeviceOnline,
  resolveHomeGreetingState,
  subscribeStartupStatus,
  subscribeSyncStatus,
  StartupStatusSnapshot,
  getStartupStatusSnapshot,
} from '../services/localFirst';

interface HomeDashboardProps {
  challenges?: Challenge[];
  userSubmissions?: ProofSubmission[];
  participantCounts?: Record<string, number>;
  masterRegistrations?: MasterChallengeRegistration[];
  isChallengesUnavailable?: boolean;
  onNavigate: (tab: string) => void;
  onViewChallengeDetails?: (challengeId: string) => void;
  onSelectChallengeForProof?: (challengeId: string) => void;
  onNavigateToPeerReview?: () => void;
  pendingSubmissionsCount?: number;
  hasActivePeerReviewChallenge?: boolean;
}

export const HomeDashboard: React.FC<HomeDashboardProps> = ({
  challenges = [],
  userSubmissions = [],
  participantCounts = {},
  masterRegistrations = [],
  isChallengesUnavailable = false,
  onNavigate,
  onViewChallengeDetails,
  onSelectChallengeForProof,
  onNavigateToPeerReview,
  pendingSubmissionsCount = 0,
  hasActivePeerReviewChallenge = false,
}) => {
  const { user, isAuthenticated, isLoading: authLoading } = useAuth();
  const [eligibilityErrorByChallenge, setEligibilityErrorByChallenge] = useState<Record<string, string>>({});
  const [pendingNoticeChallenge, setPendingNoticeChallenge] = useState<Challenge | null>(null);
  const [factOffset, setFactOffset] = useState(0);
  const [isOnline, setIsOnline] = useState<boolean>(() => isDeviceOnline());
  const [startupSnap, setStartupSnap] = useState<StartupStatusSnapshot>(() =>
    getStartupStatusSnapshot()
  );
  React.useEffect(() => subscribeSyncStatus((snap) => setIsOnline(snap.isOnline)), []);
  React.useEffect(() => subscribeStartupStatus(setStartupSnap), []);
  const greeting = resolveHomeGreetingState({
    isAuthenticated,
    fullName: user?.fullName,
    authLoading,
    startupPhase: startupSnap.phase,
    hasCachedHint: startupSnap.hasCachedContent,
  });
  const masterRegs = Array.isArray(masterRegistrations) ? masterRegistrations : [];
  const safeChallenges = Array.isArray(challenges) ? challenges : [];
  const dailyFact = getDailyEnvironmentalFact(factOffset);

  const activeChallenges = safeChallenges.filter(
    (c) => isChallengeActive(c) && !isMasterHostedChildChallenge(c)
  );
  const displayedActiveChallenges = activeChallenges.slice(0, 3);

  const hasVerifiedActivity =
    (user?.verifiedActionsCount || 0) > 0 ||
    (user?.verifiedPoints || 0) > 0 ||
    (user?.verifiedBagsAvoided || 0) > 0;

  const activeStreak = Math.max(user?.streakCount || 0, user?.verifiedActionsCount || 0);

  const handleOpenChallengeDetails = (challengeId: string) => {
    if (onViewChallengeDetails) {
      onViewChallengeDetails(challengeId);
    } else {
      onNavigate('challenge');
    }
  };

  const handleParticipateInChallenge = (challenge: Challenge) => {
    setEligibilityErrorByChallenge((prev) => {
      if (!prev[challenge.id]) return prev;
      const copy = { ...prev };
      delete copy[challenge.id];
      return copy;
    });
    const cta = getChallengeButtonState(challenge, user, userSubmissions);
    if (cta.action === 'VIEW_STATUS') {
      onNavigate('proof');
      return;
    }
    if (cta.action === 'COMPLETE_REVIEWS') {
      if (onNavigateToPeerReview) onNavigateToPeerReview();
      else handleOpenChallengeDetails(challenge.id);
      return;
    }
    if (isAuthenticated && !isUserEligibleForChallenge(user, challenge)) {
      setEligibilityErrorByChallenge((prev) => ({
        ...prev,
        [challenge.id]: INELIGIBLE_CHALLENGE_MESSAGE,
      }));
      return;
    }
    if (isAnyMasterScopeChallenge(challenge)) {
      const containerId = getMasterContainerId(challenge);
      const hasReg = masterRegs.some((r) => r.challengeId === containerId);
      if (!hasReg) {
        handleOpenChallengeDetails(challenge.id);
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
          {greeting.headline}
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

      {/* 3. Active Challenges Overview (Up to 3 compact cards coexisting cleanly) */}
      <section className="app-card p-5 sm:p-6 border border-[#eadfce] space-y-4">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg bg-[#f4df9e]/80 flex items-center justify-center text-[#8b6508]">
              <Award className="w-4 h-4" />
            </div>
            <span className="text-[11px] font-bold uppercase tracking-wider text-[#78675e]">
              Active Challenges
            </span>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {!isOnline && (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-[#fbf7ed] text-[#8b6508] border border-[#e8ce82]">
                <WifiOff className="w-3 h-3" />
                <span>Offline — saved data</span>
              </span>
            )}
            {activeChallenges.length > 0 && (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-[#dce8d8] text-[#365646] border border-[#c4d9bf]">
                <span>
                  {activeChallenges.length}{' '}
                  {activeChallenges.length === 1 ? 'Active Challenge' : 'Active Challenges'}
                </span>
              </span>
            )}
            {activeChallenges.length > 3 && (
              <button
                type="button"
                onClick={() => onNavigate('challenge')}
                className="text-[11px] font-bold text-[#8b6508] hover:text-[#40281d] inline-flex items-center gap-1 cursor-pointer"
              >
                <span>View All</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>

        {displayedActiveChallenges.length > 0 ? (
          <div className="space-y-3.5">
            {displayedActiveChallenges.map((challenge) => {
              const expiringSoon = isChallengeExpiringSoon(challenge);
              const cta = getChallengeButtonState(challenge, user, userSubmissions);
              const isMaster = isMasterChallenge(challenge);
              const hostedChildrenCount = isMaster
                ? safeChallenges.filter((child) => child.parentMasterChallengeId === challenge.id).length
                : 0;
              const participants = Number(participantCounts[challenge.id] || 0);
              const cardError = eligibilityErrorByChallenge[challenge.id];
              const isMasterRegJoined =
                isMaster && masterRegs.some((r) => r.challengeId === challenge.id);

              return (
                <div
                  key={challenge.id}
                  className="p-4 rounded-2xl bg-[#fbf7ed]/60 border border-[#eadfce] space-y-2.5 transition-all hover:border-[#d9c7ac]"
                >
                  <div className="flex items-start justify-between gap-2 flex-wrap">
                    <h3 className="font-serif-heading text-base sm:text-lg font-bold text-[#40281d] leading-snug">
                      {challenge.title}
                    </h3>

                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${
                          expiringSoon
                            ? 'bg-amber-50 text-amber-800 border-amber-200'
                            : 'bg-[#dce8d8] text-[#365646] border-[#c4d9bf]'
                        }`}
                      >
                        <Clock className="w-3 h-3" />
                        <span>{getChallengeRemainingLabel(challenge)}</span>
                      </span>
                      {isMaster && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#40281d] text-[#f4df9e] border border-[#e8ce82]">
                          <span>
                            Master Challenge
                            {hostedChildrenCount > 0 ? ` • ${hostedChildrenCount} Hosted` : ''}
                          </span>
                        </span>
                      )}
                      {challenge.peerReviewEnabled === true && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#f4df9e]/70 text-[#5c463b] border border-[#e8ce82]">
                          <Scale className="w-3 h-3 text-[#8b6508]" />
                          <span>Peer Review</span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="max-h-36 overflow-hidden relative">
                    <FormattedDescription text={challenge.description} />
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-[#f4df9e]/60 border border-[#e8ce82] text-[11px] font-bold text-[#5c463b]">
                      <Award className="w-3.5 h-3.5 text-[#8b6508]" />
                      <span>+{challenge.pointsReward} Verified Points</span>
                    </span>
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-white border border-[#eadfce] text-[11px] font-semibold text-[#5c463b]">
                      <Users className="w-3.5 h-3.5 text-[#46705b]" />
                      <span>
                        {participants} {participants === 1 ? 'Participant' : 'Participants'}
                      </span>
                    </span>
                    <span className="px-2.5 py-1 rounded-xl bg-white border border-[#eadfce] text-[11px] text-[#78675e]">
                      Eligible:{' '}
                      {formatEligibleCategoriesLabel(
                        challenge.eligibleCategories,
                        challenge.eligibilityRequirements
                      )}
                    </span>
                  </div>

                  {cardError && (
                    <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-semibold flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 flex-shrink-0 text-red-600" />
                      <span>{cardError}</span>
                    </div>
                  )}

                  <div className="pt-3 border-t border-[#eadfce] flex items-center justify-between gap-3 flex-wrap">
                    <button
                      type="button"
                      onClick={() => handleOpenChallengeDetails(challenge.id)}
                      className="text-xs font-bold text-[#5c463b] hover:text-[#40281d] flex items-center gap-1 transition-colors cursor-pointer"
                    >
                      <span>View Details</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>

                    <div className="flex flex-col items-end gap-1">
                      <button
                        type="button"
                        disabled={cta.disabled}
                        onClick={() => handleParticipateInChallenge(challenge)}
                        className="px-3.5 py-2 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] disabled:opacity-50 transition-all flex items-center gap-1.5 shadow-xs cursor-pointer active:scale-98"
                      >
                        <UploadCloud className="w-3.5 h-3.5 text-[#e2a72e]" />
                        <span>
                          {isMaster && !isMasterRegJoined && cta.action === 'START'
                            ? 'Enter Group ID'
                            : cta.label}
                        </span>
                      </button>
                      {cta.helperText && (
                        <span className="text-[10px] font-semibold text-[#8b6508]">
                          {cta.helperText}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}

            {activeChallenges.length > 3 && (
              <div className="pt-1 text-center">
                <button
                  type="button"
                  onClick={() => onNavigate('challenge')}
                  className="w-full py-2.5 rounded-xl bg-[#fbf7ed] hover:bg-[#f4df9e]/50 border border-[#e8ce82] text-xs font-bold text-[#40281d] inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <span>View All Challenges ({activeChallenges.length})</span>
                  <ArrowRight className="w-3.5 h-3.5 text-[#8b6508]" />
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="py-6 text-center space-y-2">
            <p className="text-sm font-bold text-[#40281d]">
              {isChallengesUnavailable
                ? 'Active challenges temporarily unavailable'
                : 'No active challenge announced right now'}
            </p>
            <p className="text-xs text-[#78675e] max-w-sm mx-auto">
              {isChallengesUnavailable
                ? 'Database capacity limit was temporarily reached. Your saved challenge registrations, membership, and verified points are safe.'
                : 'New community challenges are announced regularly by administrators. You can still submit photographic proof for any reusable bag trip!'}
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
                  {(() => {
                    const range = resolveUserCo2eGramsRange(user);
                    return formatCo2eRangeNumbers(range.co2eMinGrams, range.co2eMaxGrams);
                  })()}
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
