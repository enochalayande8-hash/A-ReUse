export interface ServerEarnedBadge {
  id: string;
  badgeId: string;
  title: string;
  tier?: string;
  category: 'PEER_REVIEW' | 'ACTION' | 'STREAK' | 'COMMUNITY';
  description: string;
  unlockedAt: string;
  qualifyingRecordId?: string;
}

export interface BadgeEvalInput {
  user: Record<string, any>;
  peerReviewCount: number;
  communityPostsCount: number;
  streakCount: number;
}

interface BadgeRule {
  badgeId: string;
  title: string;
  tier?: string;
  category: 'PEER_REVIEW' | 'ACTION' | 'STREAK' | 'COMMUNITY';
  description: string;
  check: (input: BadgeEvalInput) => boolean;
}

const SERVER_BADGE_RULES: BadgeRule[] = [
  {
    badgeId: 'inaugural_action',
    title: 'Inaugural Action',
    category: 'ACTION',
    description: 'Verified your first reusable bag or plastic-reduction proof.',
    check: ({ user }) => Number(user.verifiedActionsCount || 0) >= 1,
  },
  {
    badgeId: 'plastic_reducer_10',
    title: 'Plastic Reducer',
    category: 'ACTION',
    description: 'Avoided 10+ single-use plastic bags.',
    check: ({ user }) => Number(user.verifiedBagsAvoided || 0) >= 10,
  },
  {
    badgeId: 'habit_pioneer_5',
    title: 'Habit Pioneer',
    category: 'ACTION',
    description: 'Completed 5+ verified reusable bag trips.',
    check: ({ user }) => Number(user.verifiedReusableBagUses || 0) >= 5,
  },
  {
    badgeId: 'eco_vanguard_25',
    title: 'Eco Vanguard',
    category: 'ACTION',
    description: 'Diverted 25+ single-use plastic bags.',
    check: ({ user }) => Number(user.verifiedBagsAvoided || 0) >= 25,
  },
  {
    badgeId: 'half_century_50',
    title: '50 Bags Guardian',
    category: 'ACTION',
    description: 'Stopped 50+ single-use plastic bags.',
    check: ({ user }) => Number(user.verifiedBagsAvoided || 0) >= 50,
  },
  {
    badgeId: 'century_hero_100',
    title: 'Century Hero',
    category: 'ACTION',
    description: 'Avoided 100+ single-use plastic bags.',
    check: ({ user }) => Number(user.verifiedBagsAvoided || 0) >= 100,
  },
  {
    badgeId: 'carbon_mitigator',
    title: 'Carbon Mitigator',
    category: 'ACTION',
    description: 'Offset 0.5+ kg CO₂e or 5 verified actions.',
    check: ({ user }) =>
      Number(user.verifiedCo2eAvoidedGramsMin || 0) >= 500 ||
      Number(user.verifiedActionsCount || 0) >= 5,
  },
  {
    badgeId: 'consistency_streak_3',
    title: 'Steady Green Habit',
    tier: 'Bronze',
    category: 'STREAK',
    description: 'Reached a 3-action verified streak.',
    check: ({ user, streakCount }) =>
      Math.max(streakCount, Number(user.verifiedActionsCount || 0)) >= 3,
  },
  {
    badgeId: 'consistency_streak_7',
    title: '7-Action Eco Streak',
    tier: 'Gold',
    category: 'STREAK',
    description: 'Reached a 7-action verified streak.',
    check: ({ user, streakCount }) =>
      Math.max(streakCount, Number(user.verifiedActionsCount || 0)) >= 7,
  },
  {
    badgeId: 'peer_reviewer_5',
    title: 'Peer Reviewer I',
    tier: '5 Reviews',
    category: 'PEER_REVIEW',
    description: 'Completed 5 community peer reviews.',
    check: ({ peerReviewCount }) => peerReviewCount >= 5,
  },
  {
    badgeId: 'peer_reviewer_10',
    title: 'Peer Reviewer II',
    tier: '10 Reviews',
    category: 'PEER_REVIEW',
    description: 'Completed 10 community peer reviews.',
    check: ({ peerReviewCount }) => peerReviewCount >= 10,
  },
  {
    badgeId: 'peer_reviewer_25',
    title: 'Peer Verifier',
    tier: '25 Reviews',
    category: 'PEER_REVIEW',
    description: 'Completed 25 community peer reviews.',
    check: ({ peerReviewCount }) => peerReviewCount >= 25,
  },
  {
    badgeId: 'peer_reviewer_50',
    title: 'Senior Peer Guardian',
    tier: '50 Reviews',
    category: 'PEER_REVIEW',
    description: 'Completed 50 community peer reviews.',
    check: ({ peerReviewCount }) => peerReviewCount >= 50,
  },
  {
    badgeId: 'peer_reviewer_100',
    title: 'Master Peer Steward',
    tier: '100 Reviews',
    category: 'PEER_REVIEW',
    description: 'Completed 100 community peer reviews.',
    check: ({ peerReviewCount }) => peerReviewCount >= 100,
  },
  {
    badgeId: 'community_contributor',
    title: 'Community Voice',
    category: 'COMMUNITY',
    description: 'Shared an environmental update or achievement in Connect.',
    check: ({ communityPostsCount }) => communityPostsCount >= 1,
  },
  {
    badgeId: 'movement_steward',
    title: 'Movement Steward',
    category: 'COMMUNITY',
    description: 'Appointed administrator guiding movement governance.',
    check: ({ user }) => user.role === 'TOP_ADMIN' || user.role === 'ADMIN',
  },
];

export function evaluateMissingBadges(
  input: BadgeEvalInput,
  nowIso: string = new Date().toISOString()
): {
  mergedBadges: ServerEarnedBadge[];
  newlyUnlocked: ServerEarnedBadge[];
} {
  const existingList: ServerEarnedBadge[] = Array.isArray(input.user.earnedBadges)
    ? input.user.earnedBadges
    : [];
  const existingIds = new Set(existingList.map((b) => b.badgeId || b.id).filter(Boolean));
  const newlyUnlocked: ServerEarnedBadge[] = [];

  for (const rule of SERVER_BADGE_RULES) {
    if (!existingIds.has(rule.badgeId) && rule.check(input)) {
      const record: ServerEarnedBadge = {
        id: rule.badgeId,
        badgeId: rule.badgeId,
        title: rule.title,
        ...(rule.tier ? { tier: rule.tier } : {}),
        category: rule.category,
        description: rule.description,
        unlockedAt: nowIso,
        qualifyingRecordId: `${rule.badgeId}_${input.user.id || 'member'}`,
      };
      newlyUnlocked.push(record);
      existingIds.add(rule.badgeId);
    }
  }

  return {
    mergedBadges: [...existingList, ...newlyUnlocked],
    newlyUnlocked,
  };
}
