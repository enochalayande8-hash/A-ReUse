export function normalizeComparableScore(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const rounded = Number(num.toFixed(2));
  return rounded === 0 ? 0 : rounded;
}

/**
 * Standard competition ranking ("1224" ranking):
 * Tied scores share the exact same rank, and subsequent ranks skip by the count of tied entries.
 */
export function assignCompetitionRanks<T>(
  sortedItems: T[],
  getScore: (item: T) => number,
  assign: (item: T, rank: number) => T
): T[] {
  let currentRank = 1;
  let previousScore: number | null = null;

  return (sortedItems || []).map((item, index) => {
    const score = normalizeComparableScore(getScore(item));
    if (index === 0) {
      currentRank = 1;
      previousScore = score;
    } else if (previousScore === null || score !== previousScore) {
      currentRank = index + 1;
      previousScore = score;
    }
    return assign(item, currentRank);
  });
}

export function sortAndRankGlobalLeaderboard<
  T extends { verifiedPoints?: number; verifiedActionsCount?: number; position?: number },
>(entries: T[]): T[] {
  const sorted = [...(Array.isArray(entries) ? entries : [])].sort(
    (a, b) =>
      normalizeComparableScore(b.verifiedPoints) - normalizeComparableScore(a.verifiedPoints) ||
      (Number(b.verifiedActionsCount) || 0) - (Number(a.verifiedActionsCount) || 0)
  );
  return assignCompetitionRanks(
    sorted,
    (entry) => entry.verifiedPoints || 0,
    (entry, position) => ({ ...entry, position })
  );
}

export function sortAndRankChallengeLeaderboard<
  T extends {
    challengePoints?: number;
    approvedActionsCount?: number;
    bagsAvoided?: number;
    position?: number;
  },
>(entries: T[]): T[] {
  const sorted = [...(Array.isArray(entries) ? entries : [])].sort(
    (a, b) =>
      normalizeComparableScore(b.challengePoints) - normalizeComparableScore(a.challengePoints) ||
      (Number(b.approvedActionsCount) || 0) - (Number(a.approvedActionsCount) || 0) ||
      (Number(b.bagsAvoided) || 0) - (Number(a.bagsAvoided) || 0)
  );
  return assignCompetitionRanks(
    sorted,
    (entry) => entry.challengePoints || 0,
    (entry, position) => ({ ...entry, position })
  );
}

export function sortAndRankMasterGroupScoreboard<
  T extends {
    totalPoints?: number;
    approvedSubmissionsCount?: number;
    bagsAvoided?: number;
    groupName?: string;
    rank?: number;
  },
>(entries: T[]): T[] {
  const sorted = [...(Array.isArray(entries) ? entries : [])].sort(
    (a, b) =>
      normalizeComparableScore(b.totalPoints) - normalizeComparableScore(a.totalPoints) ||
      (Number(b.approvedSubmissionsCount) || 0) - (Number(a.approvedSubmissionsCount) || 0) ||
      (Number(b.bagsAvoided) || 0) - (Number(a.bagsAvoided) || 0) ||
      String(a.groupName || '').localeCompare(String(b.groupName || ''))
  );
  return assignCompetitionRanks(
    sorted,
    (entry) => entry.totalPoints || 0,
    (entry, rank) => ({ ...entry, rank })
  );
}

export function normalizeRankingsBoardsPayload<
  T extends {
    globalLeaderboard?: any[];
    challengeLeaderboards?: Record<string, any[]>;
    masterChallengeLeaderboards?: Record<string, any[]>;
    masterGroupScoreboards?: Record<string, any[]>;
  },
>(payload: T): T {
  const nextChallengeBoards: Record<string, any[]> = {};
  for (const [cid, list] of Object.entries(payload.challengeLeaderboards || {})) {
    nextChallengeBoards[cid] = sortAndRankChallengeLeaderboard(list || []);
  }

  const nextMasterBoards: Record<string, any[]> = {};
  for (const [cid, list] of Object.entries(payload.masterChallengeLeaderboards || {})) {
    nextMasterBoards[cid] = sortAndRankChallengeLeaderboard(list || []);
  }

  const nextGroupBoards: Record<string, any[]> = {};
  for (const [cid, list] of Object.entries(payload.masterGroupScoreboards || {})) {
    nextGroupBoards[cid] = sortAndRankMasterGroupScoreboard(list || []);
  }

  return {
    ...payload,
    ...(Array.isArray(payload.globalLeaderboard)
      ? { globalLeaderboard: sortAndRankGlobalLeaderboard(payload.globalLeaderboard) }
      : {}),
    ...(payload.challengeLeaderboards ? { challengeLeaderboards: nextChallengeBoards } : {}),
    ...(payload.masterChallengeLeaderboards
      ? { masterChallengeLeaderboards: nextMasterBoards }
      : {}),
    ...(payload.masterGroupScoreboards ? { masterGroupScoreboards: nextGroupBoards } : {}),
  };
}
