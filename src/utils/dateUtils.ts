export function parseValidIsoTimestamp(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= Date.UTC(2020, 0, 1) ? value : null;
  }
  if (value && typeof value === 'object') {
    const maybeSeconds = (value as any)?._seconds ?? (value as any)?.seconds;
    if (typeof maybeSeconds === 'number' && Number.isFinite(maybeSeconds)) {
      const ms = maybeSeconds * 1000;
      return ms >= Date.UTC(2020, 0, 1) ? ms : null;
    }
    if (typeof (value as any)?.toDate === 'function') {
      try {
        const ms = (value as any).toDate()?.getTime?.();
        return typeof ms === 'number' && Number.isFinite(ms) && ms >= Date.UTC(2020, 0, 1) ? ms : null;
      } catch {
        return null;
      }
    }
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < Date.UTC(2020, 0, 1)) return null;
  return ms;
}

export function toValidIsoTimestamp(value: unknown): string | undefined {
  const ms = parseValidIsoTimestamp(value);
  return ms !== null ? new Date(ms).toISOString() : undefined;
}

export function pickEarliestValidIsoDate(candidates: Array<unknown>): string | undefined {
  let bestMs: number | null = null;
  for (const candidate of candidates) {
    const ms = parseValidIsoTimestamp(candidate);
    if (ms === null) continue;
    if (bestMs === null || ms < bestMs) {
      bestMs = ms;
    }
  }
  return bestMs !== null ? new Date(bestMs).toISOString() : undefined;
}

export function formatAccountCreatedDate(value: unknown): string {
  const ms = parseValidIsoTimestamp(value);
  if (ms === null) return '—';
  return new Date(ms).toLocaleDateString();
}
