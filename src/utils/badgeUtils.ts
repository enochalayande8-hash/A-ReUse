import { User } from '../types';

export interface BadgeEvaluationStats {
  peerReviewCount?: number;
  communityPostsCount?: number;
  streakCount?: number;
}

export interface MovementBadge {
  id: string;
  name: string;
  description: string;
  requirement: string;
  category: 'MILESTONE' | 'IMPACT' | 'HABIT' | 'STEWARDSHIP' | 'PEER_REVIEW' | 'STREAK' | 'COMMUNITY';
  tier?: string;
  iconType: 'sparkles' | 'award' | 'leaf' | 'shield' | 'crown' | 'bag' | 'earth' | 'flame';
  isUnlocked: (user: Partial<User>, stats?: BadgeEvaluationStats) => boolean;
  getProgress: (user: Partial<User>, stats?: BadgeEvaluationStats) => {
    current: number;
    target: number;
    unit: string;
  };
}

export const ALL_MOVEMENT_BADGES: MovementBadge[] = [
  {
    id: 'inaugural_action',
    name: 'Inaugural Action',
    description: 'Submitted and verified your first photographic proof of reusable bag action.',
    requirement: '1 verified action',
    category: 'MILESTONE',
    iconType: 'sparkles',
    isUnlocked: (u) => (u.verifiedActionsCount || 0) >= 1,
    getProgress: (u) => ({
      current: Math.min(u.verifiedActionsCount || 0, 1),
      target: 1,
      unit: 'action',
    }),
  },
  {
    id: 'plastic_reducer_10',
    name: 'Plastic Reducer',
    description: 'Prevented 10 or more single-use plastic bags from entering ecosystems and waterways.',
    requirement: '10 bags avoided',
    category: 'IMPACT',
    iconType: 'award',
    isUnlocked: (u) => (u.verifiedBagsAvoided || 0) >= 10,
    getProgress: (u) => ({
      current: Math.min(u.verifiedBagsAvoided || 0, 10),
      target: 10,
      unit: 'bags',
    }),
  },
  {
    id: 'habit_pioneer_5',
    name: 'Habit Pioneer',
    description: 'Logged 5 or more verified shopping trips using sustainable reusable alternatives.',
    requirement: '5 reusable bag outings',
    category: 'HABIT',
    iconType: 'bag',
    isUnlocked: (u) => (u.verifiedReusableBagUses || 0) >= 5,
    getProgress: (u) => ({
      current: Math.min(u.verifiedReusableBagUses || 0, 5),
      target: 5,
      unit: 'trips',
    }),
  },
  {
    id: 'eco_vanguard_25',
    name: 'Eco Vanguard',
    description: 'Diverted 25+ plastic bags through persistent habit adoption at local stores.',
    requirement: '25 bags avoided',
    category: 'IMPACT',
    iconType: 'leaf',
    isUnlocked: (u) => (u.verifiedBagsAvoided || 0) >= 25,
    getProgress: (u) => ({
      current: Math.min(u.verifiedBagsAvoided || 0, 25),
      target: 25,
      unit: 'bags',
    }),
  },
  {
    id: 'half_century_50',
    name: '50 Bags Guardian',
    description: 'Stopped 50+ single-use plastic bags from landfills, beaches, and drainage channels.',
    requirement: '50 bags avoided',
    category: 'IMPACT',
    iconType: 'shield',
    isUnlocked: (u) => (u.verifiedBagsAvoided || 0) >= 50,
    getProgress: (u) => ({
      current: Math.min(u.verifiedBagsAvoided || 0, 50),
      target: 50,
      unit: 'bags',
    }),
  },
  {
    id: 'century_hero_100',
    name: 'Century Hero',
    description: 'Triple-digit milestone: 100+ single-use plastic bags permanently avoided!',
    requirement: '100 bags avoided',
    category: 'IMPACT',
    iconType: 'flame',
    isUnlocked: (u) => (u.verifiedBagsAvoided || 0) >= 100,
    getProgress: (u) => ({
      current: Math.min(u.verifiedBagsAvoided || 0, 100),
      target: 100,
      unit: 'bags',
    }),
  },
  {
    id: 'carbon_mitigator',
    name: 'Carbon Mitigator',
    description: 'Prevented over 500 grams of CO₂e emissions through reusable practices.',
    requirement: '0.5 kg CO₂e offset or 5 actions',
    category: 'IMPACT',
    iconType: 'earth',
    isUnlocked: (u) => (u.verifiedCo2eAvoidedGramsMin || 0) >= 500 || (u.verifiedActionsCount || 0) >= 5,
    getProgress: (u) => ({
      current: Math.min(u.verifiedCo2eAvoidedGramsMin || 0, 500),
      target: 500,
      unit: 'g CO₂e',
    }),
  },
  // Consistency / Streak Badges
  {
    id: 'consistency_streak_3',
    name: 'Steady Green Habit',
    description: 'Built a 3-action verified streak of consistent plastic-free shopping outings.',
    requirement: '3 verified actions streak',
    category: 'STREAK',
    tier: 'Bronze',
    iconType: 'flame',
    isUnlocked: (u, s) =>
      Math.max(u.streakCount || 0, s?.streakCount || 0, u.verifiedActionsCount || 0) >= 3,
    getProgress: (u, s) => ({
      current: Math.min(
        Math.max(u.streakCount || 0, s?.streakCount || 0, u.verifiedActionsCount || 0),
        3
      ),
      target: 3,
      unit: 'actions',
    }),
  },
  {
    id: 'consistency_streak_7',
    name: '7-Action Eco Streak',
    description: 'Maintained a 7-action verified streak demonstrating lasting behavioral change.',
    requirement: '7 verified actions streak',
    category: 'STREAK',
    tier: 'Gold',
    iconType: 'flame',
    isUnlocked: (u, s) =>
      Math.max(u.streakCount || 0, s?.streakCount || 0, u.verifiedActionsCount || 0) >= 7,
    getProgress: (u, s) => ({
      current: Math.min(
        Math.max(u.streakCount || 0, s?.streakCount || 0, u.verifiedActionsCount || 0),
        7
      ),
      target: 7,
      unit: 'actions',
    }),
  },
  // Community Peer Reviewer Tier Badges (5, 10, 25, 50, 100)
  {
    id: 'peer_reviewer_5',
    name: 'Peer Reviewer I',
    description: 'Completed 5 honest peer reviews to uphold verification integrity.',
    requirement: '5 peer reviews completed',
    category: 'PEER_REVIEW',
    tier: '5 Reviews',
    iconType: 'shield',
    isUnlocked: (_u, s) => (s?.peerReviewCount || 0) >= 5,
    getProgress: (_u, s) => ({
      current: Math.min(s?.peerReviewCount || 0, 5),
      target: 5,
      unit: 'reviews',
    }),
  },
  {
    id: 'peer_reviewer_10',
    name: 'Peer Reviewer II',
    description: 'Completed 10 community peer reviews supporting fellow members.',
    requirement: '10 peer reviews completed',
    category: 'PEER_REVIEW',
    tier: '10 Reviews',
    iconType: 'shield',
    isUnlocked: (_u, s) => (s?.peerReviewCount || 0) >= 10,
    getProgress: (_u, s) => ({
      current: Math.min(s?.peerReviewCount || 0, 10),
      target: 10,
      unit: 'reviews',
    }),
  },
  {
    id: 'peer_reviewer_25',
    name: 'Peer Verifier',
    description: 'Reached 25 peer reviews, strengthening A-ReUse verification fairness.',
    requirement: '25 peer reviews completed',
    category: 'PEER_REVIEW',
    tier: '25 Reviews',
    iconType: 'award',
    isUnlocked: (_u, s) => (s?.peerReviewCount || 0) >= 25,
    getProgress: (_u, s) => ({
      current: Math.min(s?.peerReviewCount || 0, 25),
      target: 25,
      unit: 'reviews',
    }),
  },
  {
    id: 'peer_reviewer_50',
    name: 'Senior Peer Guardian',
    description: 'Completed 50 peer reviews across movement challenges and personal proof.',
    requirement: '50 peer reviews completed',
    category: 'PEER_REVIEW',
    tier: '50 Reviews',
    iconType: 'award',
    isUnlocked: (_u, s) => (s?.peerReviewCount || 0) >= 50,
    getProgress: (_u, s) => ({
      current: Math.min(s?.peerReviewCount || 0, 50),
      target: 50,
      unit: 'reviews',
    }),
  },
  {
    id: 'peer_reviewer_100',
    name: 'Master Peer Steward',
    description: 'Achieved 100+ peer reviews as a pillar of movement trust and accountability.',
    requirement: '100 peer reviews completed',
    category: 'PEER_REVIEW',
    tier: '100 Reviews',
    iconType: 'crown',
    isUnlocked: (_u, s) => (s?.peerReviewCount || 0) >= 100,
    getProgress: (_u, s) => ({
      current: Math.min(s?.peerReviewCount || 0, 100),
      target: 100,
      unit: 'reviews',
    }),
  },
  {
    id: 'community_contributor',
    name: 'Community Voice',
    description: 'Shared environmental updates or achievements in Connect to inspire fellow gamechangers.',
    requirement: '1+ Connect post shared',
    category: 'COMMUNITY',
    iconType: 'sparkles',
    isUnlocked: (_u, s) => (s?.communityPostsCount || 0) >= 1,
    getProgress: (_u, s) => ({
      current: Math.min(s?.communityPostsCount || 0, 1),
      target: 1,
      unit: 'post',
    }),
  },
  {
    id: 'movement_steward',
    name: 'Movement Steward',
    description: 'Appointed administrator or top administrator guiding movement governance & verification.',
    requirement: 'Admin or Top Admin appointment',
    category: 'STEWARDSHIP',
    iconType: 'crown',
    isUnlocked: (u) => u.role === 'TOP_ADMIN' || u.role === 'ADMIN',
    getProgress: (u) => ({
      current: u.role === 'TOP_ADMIN' || u.role === 'ADMIN' ? 1 : 0,
      target: 1,
      unit: 'role',
    }),
  },
];

export function getUserBadges(user: Partial<User>, stats?: BadgeEvaluationStats) {
  const persistedIds = new Set<string>(
    Array.isArray(user.earnedBadges)
      ? user.earnedBadges.map((b) => b.badgeId || b.id).filter(Boolean)
      : []
  );

  const earned: MovementBadge[] = [];
  const locked: MovementBadge[] = [];

  for (const badge of ALL_MOVEMENT_BADGES) {
    if (persistedIds.has(badge.id) || badge.isUnlocked(user, stats)) {
      earned.push(badge);
    } else {
      locked.push(badge);
    }
  }

  return { earned, locked };
}
