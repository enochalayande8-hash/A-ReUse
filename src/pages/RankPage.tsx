import React, { useEffect, useMemo, useState } from 'react';
import {
  Challenge,
  ChallengeLeaderboardEntry,
  LeaderboardEntry,
  MasterGroupScoreboardEntry,
  User,
} from '../types';
import { useAuth } from '../services/auth/AuthContext';
import { EmptyState } from '../components/EmptyState';
import { UserProfileModal } from '../components/UserProfileModal';
import { MembershipBadgeIcon } from '../components/MembershipBadgeIcon';
import { UserAvatar } from '../components/UserAvatar';
import {
  isChallengeActive,
  isMasterChallenge,
  isMasterHostedChildChallenge,
} from '../utils/challengeUtils';
import {
  sortAndRankChallengeLeaderboard,
  sortAndRankGlobalLeaderboard,
  sortAndRankMasterGroupScoreboard,
} from '../utils/rankingUtils';
import { calculateCo2eAvoidedRange, getActiveImpactSettings } from '../utils/impactUtils';
import { TrendingUp, Sparkles, Award, KeyRound, Clock, Users, RotateCcw } from 'lucide-react';

interface RankPageProps {
  leaderboard?: LeaderboardEntry[];
  challenges?: Challenge[];
  challengeLeaderboards?: Record<string, ChallengeLeaderboardEntry[]>;
  masterChallengeLeaderboards?: Record<string, ChallengeLeaderboardEntry[]>;
  masterGroupScoreboards?: Record<string, MasterGroupScoreboardEntry[]>;
  isDataUnavailable?: boolean;
  isRankingsStale?: boolean;
  rankingsUpdatedAt?: string;
  onNavigateToProof: () => void;
  onRestoreRankings?: () => Promise<void> | void;
}

type RankCategory = 'GLOBAL' | 'CHALLENGE' | 'MASTER';

export const RankPage: React.FC<RankPageProps> = ({
  leaderboard = [],
  challenges = [],
  challengeLeaderboards = {},
  masterChallengeLeaderboards = {},
  masterGroupScoreboards = {},
  isDataUnavailable = false,
  isRankingsStale = false,
  rankingsUpdatedAt,
  onNavigateToProof,
  onRestoreRankings,
}) => {
  const { user, isTopAdmin } = useAuth();
  const [category, setCategory] = useState<RankCategory>('GLOBAL');
  const [selectedUser, setSelectedUser] = useState<{ id: string; user?: Partial<User> } | null>(null);
  const [isRestoring, setIsRestoring] = useState(false);
  const [restoreFeedback, setRestoreFeedback] = useState<string | null>(null);

  const handleTriggerRestore = async () => {
    if (!onRestoreRankings || isRestoring) return;
    setIsRestoring(true);
    setRestoreFeedback(null);
    try {
      await onRestoreRankings();
      setRestoreFeedback('Ranking data restored from verified submissions.');
    } catch (err: any) {
      setRestoreFeedback(err?.message || 'Unable to restore rankings right now.');
    } finally {
      setIsRestoring(false);
    }
  };

  const safeLeaderboard = useMemo(
    () => sortAndRankGlobalLeaderboard(Array.isArray(leaderboard) ? leaderboard : []),
    [leaderboard]
  );
  const safeChallenges = Array.isArray(challenges) ? challenges : [];

  const ordinaryChallenges = useMemo(
    () =>
      safeChallenges
        .filter((c) => !isMasterChallenge(c))
        .sort((a, b) => {
          const aAct = isChallengeActive(a) ? 0 : 1;
          const bAct = isChallengeActive(b) ? 0 : 1;
          if (aAct !== bAct) return aAct - bAct;
          return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
        }),
    [safeChallenges]
  );

  const masterChallenges = useMemo(
    () =>
      safeChallenges
        .filter((c) => isMasterChallenge(c))
        .sort((a, b) => {
          const aAct = isChallengeActive(a) ? 0 : 1;
          const bAct = isChallengeActive(b) ? 0 : 1;
          if (aAct !== bAct) return aAct - bAct;
          return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
        }),
    [safeChallenges]
  );

  const [selectedChallengeId, setSelectedChallengeId] = useState<string>(
    ordinaryChallenges[0]?.id || ''
  );
  const [selectedMasterChallengeId, setSelectedMasterChallengeId] = useState<string>(
    masterChallenges[0]?.id || ''
  );

  useEffect(() => {
    if (
      ordinaryChallenges.length > 0 &&
      (!selectedChallengeId || !ordinaryChallenges.some((c) => c.id === selectedChallengeId))
    ) {
      setSelectedChallengeId(ordinaryChallenges[0].id);
    }
  }, [ordinaryChallenges, selectedChallengeId]);

  useEffect(() => {
    if (
      masterChallenges.length > 0 &&
      (!selectedMasterChallengeId || !masterChallenges.some((c) => c.id === selectedMasterChallengeId))
    ) {
      setSelectedMasterChallengeId(masterChallenges[0].id);
    }
  }, [masterChallenges, selectedMasterChallengeId]);

  const activeChallengeEntries: ChallengeLeaderboardEntry[] = useMemo(() => {
    const raw = selectedChallengeId ? challengeLeaderboards[selectedChallengeId] || [] : [];
    return sortAndRankChallengeLeaderboard(raw);
  }, [selectedChallengeId, challengeLeaderboards]);

  const activeMasterEntries: ChallengeLeaderboardEntry[] = useMemo(() => {
    const raw = selectedMasterChallengeId
      ? masterChallengeLeaderboards[selectedMasterChallengeId] || []
      : [];
    return sortAndRankChallengeLeaderboard(raw);
  }, [selectedMasterChallengeId, masterChallengeLeaderboards]);

  const activeMasterGroupScoreboard: MasterGroupScoreboardEntry[] = useMemo(() => {
    const raw = selectedMasterChallengeId
      ? masterGroupScoreboards[selectedMasterChallengeId] || []
      : [];
    return sortAndRankMasterGroupScoreboard(raw);
  }, [selectedMasterChallengeId, masterGroupScoreboards]);

  const handleOpenUserProfile = (
    entry: LeaderboardEntry | ChallengeLeaderboardEntry,
    pointsOverride?: number
  ) => {
    const actionsCount =
      'approvedActionsCount' in entry
        ? entry.approvedActionsCount
        : entry.verifiedActionsCount;
    const bagsAvoided =
      'bagsAvoided' in entry ? entry.bagsAvoided : entry.verifiedBagsAvoided;
    const effectiveBags = Math.max(0, Number(bagsAvoided) || Number(actionsCount) || 0);
    const activeImpact = getActiveImpactSettings();
    const co2Fallback = calculateCo2eAvoidedRange(
      effectiveBags,
      activeImpact.co2eMinGramsPerBag,
      activeImpact.co2eMaxGramsPerBag
    );
    setSelectedUser({
      id: entry.userId,
      user: {
        id: entry.userId,
        fullName: entry.userName,
        profileImageUrl: entry.profileImageUrl || (entry as any).avatarUrl,
        bio: entry.bio,
        membershipCategory: entry.membershipCategory,
        verifiedPoints:
          pointsOverride !== undefined
            ? pointsOverride
            : 'verifiedPoints' in entry
            ? entry.verifiedPoints
            : entry.challengePoints,
        verifiedActionsCount: actionsCount,
        verifiedReusableBagUses: actionsCount,
        verifiedBagsAvoided: bagsAvoided,
        verifiedCo2eAvoidedGramsMin: co2Fallback.co2eMin,
        verifiedCo2eAvoidedGramsMax: co2Fallback.co2eMax,
      },
    });
  };

  const renderChallengeEntryRows = (
    entries: ChallengeLeaderboardEntry[],
    isMasterList: boolean
  ) => (
    <div className="app-card border border-[#eadfce] overflow-hidden shadow-2xs">
      <div className="p-3 bg-[#fbf7ed]/80 border-b border-[#eadfce] text-[11px] font-semibold text-[#78675e] flex items-center justify-between gap-2 flex-wrap">
        <span className="flex items-center gap-1.5">
          <Sparkles className="w-3.5 h-3.5 text-[#e2a72e]" />
          <span>
            {isMasterList
              ? 'Master Challenge standings sum approved submissions for this Master Challenge only'
              : 'Challenge standings sum approved submissions for this challenge only'}
          </span>
        </span>
        <span>
          {entries.length} ranked {entries.length === 1 ? 'participant' : 'participants'}
        </span>
      </div>

      <div className="divide-y divide-[#eadfce]">
        {entries.map((entry) => {
          const isCurrent = user?.id === entry.userId;
          return (
            <div
              key={`${entry.challengeId}_${entry.userId}`}
              className={`p-3.5 sm:p-4 flex items-center justify-between gap-3 transition-all ${
                isCurrent ? 'bg-[#f4df9e]/30' : 'hover:bg-[#fbf7ed]'
              }`}
            >
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <span
                  className={`w-8 h-8 rounded-xl inline-flex items-center justify-center font-bold text-xs flex-shrink-0 ${
                    entry.position === 1
                      ? 'bg-[#e2a72e] text-[#40281d] shadow-xs'
                      : entry.position === 2
                      ? 'bg-[#eadfce] text-[#40281d]'
                      : entry.position === 3
                      ? 'bg-[#f4df9e]/70 text-[#5c463b]'
                      : 'bg-[#fbf7ed] text-[#78675e] border border-[#eadfce]'
                  }`}
                >
                  {entry.position}
                </span>

                <button
                  type="button"
                  onClick={() => handleOpenUserProfile(entry, entry.challengePoints)}
                  className="relative flex-shrink-0 cursor-pointer group focus:outline-none"
                  title={`View ${entry.userName}'s profile`}
                >
                  <UserAvatar
                    src={entry.profileImageUrl}
                    alt={entry.userName || 'Movement Member'}
                    fallbackText={entry.userName}
                    defaultInitial="M"
                    imgClassName="w-10 h-10 rounded-xl object-cover border border-[#eadfce] group-hover:border-[#e2a72e] transition-colors"
                    fallbackClassName="w-10 h-10 rounded-xl bg-[#f4df9e]/70 border border-[#e8ce82] flex items-center justify-center text-xs font-bold text-[#8b6508] font-serif-heading group-hover:border-[#e2a72e] transition-colors"
                  />
                </button>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button
                      type="button"
                      onClick={() => handleOpenUserProfile(entry, entry.challengePoints)}
                      className="font-bold text-sm text-[#40281d] hover:text-[#8b6508] hover:underline truncate cursor-pointer text-left transition-colors"
                      title={`View ${entry.userName}'s profile`}
                    >
                      {entry.userName || 'Movement Member'}
                    </button>
                    <MembershipBadgeIcon category={entry.membershipCategory} size="sm" />
                    {isMasterList && entry.masterGroupName && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#40281d] text-[#f4df9e]">
                        <KeyRound className="w-2.5 h-2.5 text-[#e2a72e]" />
                        <span>{entry.masterGroupName}</span>
                      </span>
                    )}
                    {isCurrent && (
                      <span className="text-[10px] font-bold px-1.5 py-0.2 rounded-full bg-[#40281d] text-[#fffdf8]">
                        You
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] text-[#78675e] block truncate">
                    {entry.approvedActionsCount || 0} approved{' '}
                    {entry.approvedActionsCount === 1 ? 'action' : 'actions'} • {entry.bagsAvoided || 0}{' '}
                    bags saved
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => handleOpenUserProfile(entry, entry.challengePoints)}
                className="text-right flex-shrink-0 cursor-pointer group"
                title={`View ${entry.userName}'s profile`}
              >
                <span className="font-serif-heading font-bold text-sm sm:text-base text-[#40281d] bg-[#f4df9e]/60 group-hover:bg-[#f4df9e] px-2.5 py-1 rounded-xl border border-[#e8ce82] transition-colors">
                  {entry.challengePoints || 0} pts
                </span>
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );

  return (
    <div className="space-y-6 animate-fadeIn pb-8">
      {/* Header */}
      <div className="border-b border-[#eadfce] pb-5">
        <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#8b6508] mb-1">
          <TrendingUp className="w-3.5 h-3.5 text-[#e2a72e]" />
          <span>Movement Standings</span>
        </div>
        <h1 className="font-serif-heading text-2xl sm:text-3xl font-bold text-[#40281d] tracking-tight">
          {category === 'GLOBAL'
            ? 'Global Impact Rankings'
            : category === 'CHALLENGE'
            ? 'Challenge Leaderboard'
            : 'Master Challenge Rankings'}
        </h1>
        <p className="text-xs sm:text-sm text-[#78675e] mt-1 max-w-xl leading-relaxed">
          Standings are calculated strictly from administrator-approved reusable actions. Tap any member&apos;s name to view their profile, impact stats, and earned badges!
        </p>

        {isRankingsStale &&
          (safeLeaderboard.length > 0 ||
            Object.keys(challengeLeaderboards).length > 0 ||
            Object.keys(masterChallengeLeaderboards).length > 0) && (
            <div className="mt-3 px-3.5 py-2.5 rounded-xl bg-[#f4df9e]/50 border border-[#e8ce82] text-xs text-[#5c463b] flex items-center justify-between gap-2 flex-wrap">
              <span className="flex items-center gap-1.5 font-semibold text-[#40281d]">
                <Clock className="w-3.5 h-3.5 text-[#8b6508] shrink-0" />
                <span>Showing cached standings — live rankings could not refresh right now.</span>
              </span>
              <div className="flex items-center gap-2 flex-wrap">
                {rankingsUpdatedAt && !Number.isNaN(Date.parse(rankingsUpdatedAt)) && (
                  <span className="text-[11px] text-[#78675e]">
                    Last updated:{' '}
                    {new Date(rankingsUpdatedAt).toLocaleString([], {
                      month: 'short',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                )}
                {isTopAdmin && onRestoreRankings && (
                  <button
                    type="button"
                    onClick={() => void handleTriggerRestore()}
                    disabled={isRestoring}
                    className="px-2.5 py-1 rounded-lg bg-[#40281d] text-[#f4df9e] hover:bg-[#523325] text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <RotateCcw className={`w-3 h-3 ${isRestoring ? 'animate-spin' : ''}`} />
                    <span>{isRestoring ? 'Restoring...' : 'Restore Ranking Data'}</span>
                  </button>
                )}
              </div>
            </div>
          )}

        {isTopAdmin &&
          onRestoreRankings &&
          !isRankingsStale &&
          (isDataUnavailable || safeLeaderboard.length === 0) && (
            <div className="mt-3 px-3.5 py-2.5 rounded-xl bg-[#f4df9e]/45 border border-[#e8ce82] text-xs text-[#40281d] flex items-center justify-between gap-2 flex-wrap">
              <span className="font-semibold">Top Admin Recovery: Rebuild rankings from verified submissions.</span>
              <button
                type="button"
                onClick={() => void handleTriggerRestore()}
                disabled={isRestoring}
                className="px-3 py-1.5 rounded-lg bg-[#40281d] text-[#f4df9e] hover:bg-[#523325] text-[11px] font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <RotateCcw className={`w-3 h-3 ${isRestoring ? 'animate-spin' : ''}`} />
                <span>{isRestoring ? 'Restoring...' : 'Restore Ranking Data'}</span>
              </button>
            </div>
          )}

        {restoreFeedback && (
          <div className="mt-2 px-3 py-2 rounded-xl bg-[#fbf7ed] border border-[#e8ce82] text-xs font-semibold text-[#40281d]">
            {restoreFeedback}
          </div>
        )}

        {/* 3 Ranking Category Switcher */}
        <div className="grid grid-cols-3 gap-2 mt-4">
          <button
            type="button"
            onClick={() => setCategory('GLOBAL')}
            className={`px-3 py-2 rounded-xl text-xs font-bold border transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
              category === 'GLOBAL'
                ? 'bg-[#40281d] text-[#fffdf8] border-[#40281d] shadow-xs'
                : 'bg-[#fffdf8] text-[#5c463b] border-[#eadfce] hover:bg-[#fbf7ed]'
            }`}
          >
            <TrendingUp className={`w-3.5 h-3.5 ${category === 'GLOBAL' ? 'text-[#e2a72e]' : ''}`} />
            <span className="truncate">Global Ranking</span>
          </button>

          <button
            type="button"
            onClick={() => setCategory('CHALLENGE')}
            className={`px-3 py-2 rounded-xl text-xs font-bold border transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
              category === 'CHALLENGE'
                ? 'bg-[#40281d] text-[#fffdf8] border-[#40281d] shadow-xs'
                : 'bg-[#fffdf8] text-[#5c463b] border-[#eadfce] hover:bg-[#fbf7ed]'
            }`}
          >
            <Award className={`w-3.5 h-3.5 ${category === 'CHALLENGE' ? 'text-[#e2a72e]' : ''}`} />
            <span className="truncate">Challenge Board</span>
          </button>

          <button
            type="button"
            onClick={() => setCategory('MASTER')}
            className={`px-3 py-2 rounded-xl text-xs font-bold border transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
              category === 'MASTER'
                ? 'bg-[#40281d] text-[#fffdf8] border-[#40281d] shadow-xs'
                : 'bg-[#fffdf8] text-[#5c463b] border-[#eadfce] hover:bg-[#fbf7ed]'
            }`}
          >
            <KeyRound className={`w-3.5 h-3.5 ${category === 'MASTER' ? 'text-[#e2a72e]' : ''}`} />
            <span className="truncate">Master Rankings</span>
          </button>
        </div>
      </div>

      {/* Category 1: Global Ranking */}
      {category === 'GLOBAL' &&
        (safeLeaderboard.length === 0 ? (
          <EmptyState
            icon={TrendingUp}
            title={isDataUnavailable ? 'Rankings Temporarily Unavailable' : 'No Rankings Yet'}
            description={
              isDataUnavailable
                ? 'Leaderboard standings could not be loaded right now because database capacity was temporarily reached. Your verified points remain safe.'
                : 'There are no users with verified points in the movement database yet. Submit photographic evidence of reusable bag use to claim the first spot on the leaderboard!'
            }
            actionLabel="Submit Verified Action Proof"
            onAction={onNavigateToProof}
          />
        ) : (
          <div className="app-card border border-[#eadfce] overflow-hidden shadow-2xs">
            <div className="p-3 bg-[#fbf7ed]/80 border-b border-[#eadfce] text-[11px] font-semibold text-[#78675e] flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-[#e2a72e]" />
                <span>Tap any member to view their public profile &amp; badges</span>
              </span>
              <span>
                {safeLeaderboard.length} ranked {safeLeaderboard.length === 1 ? 'member' : 'members'}
              </span>
            </div>

            <div className="divide-y divide-[#eadfce]">
              {safeLeaderboard.map((entry) => {
                const isCurrent = user?.id === entry.userId;
                return (
                  <div
                    key={entry.userId || Math.random().toString()}
                    className={`p-3.5 sm:p-4 flex items-center justify-between gap-3 transition-all ${
                      isCurrent ? 'bg-[#f4df9e]/30' : 'hover:bg-[#fbf7ed]'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <span
                        className={`w-8 h-8 rounded-xl inline-flex items-center justify-center font-bold text-xs flex-shrink-0 ${
                          entry.position === 1
                            ? 'bg-[#e2a72e] text-[#40281d] shadow-xs'
                            : entry.position === 2
                            ? 'bg-[#eadfce] text-[#40281d]'
                            : entry.position === 3
                            ? 'bg-[#f4df9e]/70 text-[#5c463b]'
                            : 'bg-[#fbf7ed] text-[#78675e] border border-[#eadfce]'
                        }`}
                      >
                        {entry.position}
                      </span>

                      <button
                        type="button"
                        onClick={() => handleOpenUserProfile(entry)}
                        className="relative flex-shrink-0 cursor-pointer group focus:outline-none"
                        title={`View ${entry.userName}'s profile`}
                      >
                        <UserAvatar
                          src={entry.profileImageUrl || (entry as any).avatarUrl}
                          alt={entry.userName || 'Movement Member'}
                          fallbackText={entry.userName}
                          defaultInitial="M"
                          imgClassName="w-10 h-10 rounded-xl object-cover border border-[#eadfce] group-hover:border-[#e2a72e] transition-colors"
                          fallbackClassName="w-10 h-10 rounded-xl bg-[#f4df9e]/70 border border-[#e8ce82] flex items-center justify-center text-xs font-bold text-[#8b6508] font-serif-heading group-hover:border-[#e2a72e] transition-colors"
                        />
                      </button>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <button
                            type="button"
                            onClick={() => handleOpenUserProfile(entry)}
                            className="font-bold text-sm text-[#40281d] hover:text-[#8b6508] hover:underline truncate cursor-pointer text-left transition-colors"
                            title={`View ${entry.userName}'s profile`}
                          >
                            {entry.userName || 'Movement Member'}
                          </button>
                          <MembershipBadgeIcon category={entry.membershipCategory} size="sm" />
                          {isCurrent && (
                            <span className="text-[10px] font-bold px-1.5 py-0.2 rounded-full bg-[#40281d] text-[#fffdf8]">
                              You
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-[#78675e] block truncate">
                          {entry.verifiedActionsCount || 0} actions • {entry.verifiedBagsAvoided || 0} bags saved
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => handleOpenUserProfile(entry)}
                      className="text-right flex-shrink-0 cursor-pointer group"
                      title={`View ${entry.userName}'s profile`}
                    >
                      <span className="font-serif-heading font-bold text-sm sm:text-base text-[#40281d] bg-[#f4df9e]/60 group-hover:bg-[#f4df9e] px-2.5 py-1 rounded-xl border border-[#e8ce82] transition-colors">
                        {entry.verifiedPoints || 0} pts
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ))}

      {/* Category 2: Ordinary Challenge Leaderboard */}
      {category === 'CHALLENGE' && (
        <div className="space-y-4">
          {ordinaryChallenges.length === 0 ? (
            <EmptyState
              icon={Award}
              title={
                isDataUnavailable
                  ? 'Challenge Rankings Temporarily Unavailable'
                  : 'No Standard Challenges Yet'
              }
              description={
                isDataUnavailable
                  ? 'Challenge standings could not be loaded right now due to temporary database capacity limits.'
                  : 'Once an administrator publishes a movement challenge, its challenge-specific standings will appear here starting at 0.'
              }
              actionLabel="Submit Action Proof"
              onAction={onNavigateToProof}
            />
          ) : (
            <>
              <div className="app-card p-3.5 border border-[#eadfce] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <span className="text-xs font-bold text-[#40281d]">Select Challenge Leaderboard:</span>
                <select
                  value={selectedChallengeId}
                  onChange={(e) => setSelectedChallengeId(e.target.value)}
                  className="px-3 py-2 rounded-xl bg-[#fbf7ed] border border-[#eadfce] text-xs font-bold text-[#40281d]"
                >
                  {ordinaryChallenges.map((c) => (
                    <option key={c.id} value={c.id}>
                      {isMasterHostedChildChallenge(c) ? '[Master Event] ' : ''}
                      {c.title} ({isChallengeActive(c) ? 'Active' : 'Concluded'})
                    </option>
                  ))}
                </select>
              </div>

              {activeChallengeEntries.length === 0 ? (
                <EmptyState
                  icon={Award}
                  title={
                    isDataUnavailable
                      ? 'Challenge Rankings Temporarily Unavailable'
                      : 'Challenge Standings Start at 0'
                  }
                  description={
                    isDataUnavailable
                      ? 'Challenge standings could not be refreshed right now due to temporary database capacity limits.'
                      : 'No submissions for this challenge have been approved yet. Submit proof for this challenge to claim the top rank!'
                  }
                  actionLabel="Submit Challenge Proof"
                  onAction={onNavigateToProof}
                />
              ) : (
                renderChallengeEntryRows(activeChallengeEntries, false)
              )}
            </>
          )}
        </div>
      )}

      {/* Category 3: Master Challenge Rankings */}
      {category === 'MASTER' && (
        <div className="space-y-4">
          {masterChallenges.length === 0 ? (
            <EmptyState
              icon={KeyRound}
              title={
                isDataUnavailable
                  ? 'Master Rankings Temporarily Unavailable'
                  : 'No Master Challenges Yet'
              }
              description={
                isDataUnavailable
                  ? 'Master Challenge standings could not be loaded right now due to temporary database capacity limits.'
                  : 'When Top Admin publishes a Master Challenge, group-attributed standings for that challenge will appear here starting at 0.'
              }
              actionLabel="Submit Action Proof"
              onAction={onNavigateToProof}
            />
          ) : (
            <>
              <div className="app-card p-3.5 border border-[#eadfce] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <span className="text-xs font-bold text-[#40281d]">Select Master Challenge:</span>
                <select
                  value={selectedMasterChallengeId}
                  onChange={(e) => setSelectedMasterChallengeId(e.target.value)}
                  className="px-3 py-2 rounded-xl bg-[#fbf7ed] border border-[#eadfce] text-xs font-bold text-[#40281d]"
                >
                  {masterChallenges.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title} ({isChallengeActive(c) ? 'Active' : 'Concluded'})
                    </option>
                  ))}
                </select>
              </div>

              {activeMasterGroupScoreboard.length > 0 && (
                <div className="app-card border border-[#eadfce] overflow-hidden shadow-2xs">
                  <div className="p-3 bg-[#40281d] text-[#fffdf8] border-b border-[#523325] text-xs font-bold flex items-center justify-between gap-2 flex-wrap">
                    <span className="flex items-center gap-1.5">
                      <Users className="w-3.5 h-3.5 text-[#e2a72e]" />
                      <span>Group Competition Scoreboard</span>
                    </span>
                    <span className="text-[11px] font-semibold text-[#f4df9e]">
                      {activeMasterGroupScoreboard.length}{' '}
                      {activeMasterGroupScoreboard.length === 1 ? 'Group' : 'Groups'}
                    </span>
                  </div>
                  <div className="divide-y divide-[#eadfce]">
                    {activeMasterGroupScoreboard.map((grp) => (
                      <div
                        key={grp.groupRecordId || grp.groupName}
                        className="p-3.5 flex items-center justify-between gap-3 hover:bg-[#fbf7ed]"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span
                            className={`w-7 h-7 rounded-xl inline-flex items-center justify-center font-bold text-xs shrink-0 ${
                              grp.rank === 1
                                ? 'bg-[#e2a72e] text-[#40281d]'
                                : grp.rank === 2
                                ? 'bg-[#eadfce] text-[#40281d]'
                                : grp.rank === 3
                                ? 'bg-[#f4df9e]/70 text-[#5c463b]'
                                : 'bg-[#fbf7ed] text-[#78675e] border border-[#eadfce]'
                            }`}
                          >
                            {grp.rank}
                          </span>
                          <div className="min-w-0">
                            <div className="font-bold text-sm text-[#40281d] truncate">
                              {grp.groupName}
                            </div>
                            <div className="text-[11px] text-[#78675e] truncate">
                              {grp.participatingMembersCount || 0}{' '}
                              {grp.participatingMembersCount === 1 ? 'member' : 'members'} •{' '}
                              {grp.approvedSubmissionsCount || 0} approved • {grp.bagsAvoided || 0} bags saved
                            </div>
                          </div>
                        </div>
                        <span className="font-serif-heading font-bold text-sm text-[#40281d] bg-[#f4df9e]/60 px-2.5 py-1 rounded-xl border border-[#e8ce82] shrink-0">
                          {grp.totalPoints || 0} pts
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {activeMasterEntries.length === 0 && activeMasterGroupScoreboard.length === 0 ? (
                <EmptyState
                  icon={KeyRound}
                  title="Master Challenge Standings Start at 0"
                  description="No submissions for this Master Challenge have been approved yet. Register with your group ID and submit proof to appear on this leaderboard!"
                  actionLabel="Submit Challenge Proof"
                  onAction={onNavigateToProof}
                />
              ) : activeMasterEntries.length > 0 ? (
                renderChallengeEntryRows(activeMasterEntries, true)
              ) : null}
            </>
          )}
        </div>
      )}

      {/* User Profile Modal */}
      {selectedUser && (
        <UserProfileModal
          isOpen={!!selectedUser}
          userId={selectedUser.id}
          initialUser={selectedUser.user}
          onClose={() => setSelectedUser(null)}
        />
      )}
    </div>
  );
};
