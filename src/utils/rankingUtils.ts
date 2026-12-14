export function normalizeComparableScore(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Number(num.toFixed(2));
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
