export interface AuthUserEvidence {
  uid: string;
  email?: string | null;
  creationTime?: string | null;
  displayName?: string | null;
}

export interface RecoveryUserPatch {
  docId: string;
  updates: {
    email?: string;
    createdAt?: string;
    firebaseUid?: string;
    updatedAt: string;
  };
  recoveredEmail: boolean;
  recoveredCreatedAt: boolean;
}

export interface RecoveryOutcome {
  patches: RecoveryUserPatch[];
  recoveredUsers: Array<Record<string, any> & { id: string }>;
  emailsRecoveredCount: number;
  datesRecoveredCount: number;
}

export function parseValidTimestampMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'object') {
    const maybeSeconds = (value as any)?._seconds ?? (value as any)?.seconds;
    if (typeof maybeSeconds === 'number' && Number.isFinite(maybeSeconds) && maybeSeconds > 0) {
      return maybeSeconds * 1000;
    }
    if (typeof (value as any)?.toDate === 'function') {
      try {
        const d = (value as any).toDate();
        const ms = d instanceof Date ? d.getTime() : NaN;
        return Number.isFinite(ms) && ms > 0 ? ms : null;
      } catch {
        return null;
      }
    }
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

export function toIsoIfValid(value: unknown): string | null {
  const ms = parseValidTimestampMs(value);
  if (ms === null) return null;
  return new Date(ms).toISOString();
}

export function pickEarliestValidIsoDate(candidates: Array<unknown>): string | null {
  let bestMs: number | null = null;
  for (const candidate of candidates) {
    const ms = parseValidTimestampMs(candidate);
    if (ms === null) continue;
    // Ignore obviously bogus pre-2020 epoch timestamps (e.g. 0 or 1970)
    if (ms < Date.UTC(2020, 0, 1)) continue;
    if (bestMs === null || ms < bestMs) {
      bestMs = ms;
    }
  }
  return bestMs !== null ? new Date(bestMs).toISOString() : null;
}

export function recoverUserAccountRecords(input: {
  users: Array<Record<string, any> & { id: string }>;
  authUsers: AuthUserEvidence[];
  admins?: Array<Record<string, any> & { id?: string }>;
  submissions?: Array<Record<string, any>>;
  communityPosts?: Array<Record<string, any>>;
  nowIso?: string;
}): RecoveryOutcome {
  const nowIso = input.nowIso || new Date().toISOString();
  const authByUid = new Map<string, AuthUserEvidence>();
  const authByEmail = new Map<string, AuthUserEvidence>();

  for (const au of input.authUsers || []) {
    if (!au?.uid) continue;
    authByUid.set(au.uid, au);
    const cleanEmail = (au.email || '').trim().toLowerCase();
    if (cleanEmail && !authByEmail.has(cleanEmail)) {
      authByEmail.set(cleanEmail, au);
    }
  }

  const adminByUid = new Map<string, { email?: string; createdAt?: string }>();
  const adminByEmail = new Map<string, { email?: string; createdAt?: string }>();
  for (const adm of input.admins || []) {
    const cleanEmail = typeof adm.email === 'string' ? adm.email.trim().toLowerCase() : '';
    const createdIso = toIsoIfValid(adm.createdAt);
    const uidCandidates = [adm.userId, adm.id].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    for (const uid of uidCandidates) {
      const prev = adminByUid.get(uid);
      const earliest = pickEarliestValidIsoDate([prev?.createdAt, createdIso]);
      adminByUid.set(uid, {
        email: cleanEmail || prev?.email,
        ...(earliest ? { createdAt: earliest } : {}),
      });
    }
    if (cleanEmail) {
      const prev = adminByEmail.get(cleanEmail);
      const earliest = pickEarliestValidIsoDate([prev?.createdAt, createdIso]);
      adminByEmail.set(cleanEmail, {
        email: cleanEmail,
        ...(earliest ? { createdAt: earliest } : {}),
      });
    }
  }

  const earliestSubByUid = new Map<string, { email?: string; createdAt?: string }>();
  for (const sub of input.submissions || []) {
    const uid = typeof sub.userId === 'string' ? sub.userId.trim() : '';
    if (!uid) continue;
    const cleanEmail = typeof sub.userEmail === 'string' ? sub.userEmail.trim().toLowerCase() : '';
    const subIso = toIsoIfValid(sub.submittedAt || sub.createdAt);
    const prev = earliestSubByUid.get(uid);
    const earliest = pickEarliestValidIsoDate([prev?.createdAt, subIso]);
    earliestSubByUid.set(uid, {
      email: prev?.email || (cleanEmail || undefined),
      ...(earliest ? { createdAt: earliest } : {}),
    });
  }

  const earliestPostByUid = new Map<string, string>();
  for (const post of input.communityPosts || []) {
    const uid = typeof post.userId === 'string' ? post.userId.trim() : '';
    if (!uid) continue;
    const postIso = toIsoIfValid(post.createdAt);
    if (!postIso) continue;
    const prev = earliestPostByUid.get(uid);
    const earliest = pickEarliestValidIsoDate([prev, postIso]);
    if (earliest) earliestPostByUid.set(uid, earliest);
  }

  const patches: RecoveryUserPatch[] = [];
  const recoveredUsers: Array<Record<string, any> & { id: string }> = [];
  let emailsRecoveredCount = 0;
  let datesRecoveredCount = 0;

  for (const u of input.users || []) {
    if (!u?.id) continue;
    const existingEmail = typeof u.email === 'string' ? u.email.trim().toLowerCase() : '';
    const fbUid = typeof u.firebaseUid === 'string' && u.firebaseUid.trim() ? u.firebaseUid.trim() : u.id;

    const matchedAuth =
      authByUid.get(u.id) ||
      authByUid.get(fbUid) ||
      (existingEmail ? authByEmail.get(existingEmail) : undefined);

    const authEmail = matchedAuth?.email ? matchedAuth.email.trim().toLowerCase() : '';
    const subMetaById = earliestSubByUid.get(u.id) || earliestSubByUid.get(fbUid);
    const adminMeta =
      adminByUid.get(u.id) ||
      adminByUid.get(fbUid) ||
      (existingEmail ? adminByEmail.get(existingEmail) : undefined) ||
      (authEmail ? adminByEmail.get(authEmail) : undefined);

    const bestEmail = existingEmail || authEmail || adminMeta?.email || subMetaById?.email || '';
    const needsEmailRecovery = !existingEmail && Boolean(bestEmail);

    const existingCreatedMs = parseValidTimestampMs(u.createdAt);
    const existingCreatedIso = existingCreatedMs !== null ? new Date(existingCreatedMs).toISOString() : null;

    const earliestCandidateIso = pickEarliestValidIsoDate([
      existingCreatedIso,
      matchedAuth?.creationTime,
      adminMeta?.createdAt,
      subMetaById?.createdAt,
      earliestPostByUid.get(u.id),
      earliestPostByUid.get(fbUid),
      u.termsAcceptedAt,
    ]);

    const earliestMs = earliestCandidateIso ? Date.parse(earliestCandidateIso) : null;
    // Recover createdAt if current doc has no valid date OR if an authoritative source is strictly >60s earlier
    const needsDateRecovery =
      Boolean(earliestCandidateIso) &&
      (existingCreatedMs === null ||
        (earliestMs !== null && earliestMs < existingCreatedMs - 60_000));

    const nextUpdates: RecoveryUserPatch['updates'] = { updatedAt: nowIso };
    let hasChanges = false;

    if (needsEmailRecovery) {
      nextUpdates.email = bestEmail;
      hasChanges = true;
      emailsRecoveredCount += 1;
    }
    if (needsDateRecovery && earliestCandidateIso) {
      nextUpdates.createdAt = earliestCandidateIso;
      hasChanges = true;
      datesRecoveredCount += 1;
    }
    if (!u.firebaseUid && matchedAuth?.uid) {
      nextUpdates.firebaseUid = matchedAuth.uid;
      hasChanges = true;
    }

    if (hasChanges) {
      patches.push({
        docId: u.id,
        updates: nextUpdates,
        recoveredEmail: needsEmailRecovery,
        recoveredCreatedAt: needsDateRecovery,
      });
    }

    recoveredUsers.push({
      ...u,
      ...(bestEmail ? { email: bestEmail } : {}),
      ...(earliestCandidateIso ? { createdAt: earliestCandidateIso } : existingCreatedIso ? { createdAt: existingCreatedIso } : {}),
      ...(nextUpdates.firebaseUid ? { firebaseUid: nextUpdates.firebaseUid } : {}),
      ...(hasChanges ? { updatedAt: nowIso } : {}),
    });
  }

  return {
    patches,
    recoveredUsers,
    emailsRecoveredCount,
    datesRecoveredCount,
  };
}
