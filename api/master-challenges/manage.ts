import { randomBytes } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import {
  getAdminFirestore,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
} from '../_lib/firebaseAdmin.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  getQueryParam,
  HttpAuthError,
  isTopAdminCaller,
  isValidDocId,
  readJsonBody,
  sendJson,
} from '../_lib/notificationAuth.js';

type GroupStatus = 'ACTIVE' | 'INACTIVE';

interface IncomingGroupInput {
  id?: string;
  groupName: string;
  secretCode?: string;
  status?: GroupStatus;
}

const GROUP_CODE_REGEX = /^[A-Z0-9_-]{4,64}$/;
const ALLOWED_CATEGORIES = new Set([
  'High School Student',
  'College Student',
  'Community Individual',
]);

function normalizeGroupCode(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

function normalizeGroupName(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function generateSecretGroupCode(groupName: string): string {
  const prefixRaw = groupName
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 4);
  const prefix = prefixRaw.length >= 2 ? prefixRaw : 'GRP';
  const rand = randomBytes(4).toString('hex').toUpperCase();
  return `MC-${prefix}-${rand}`;
}

function parseIsoTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = Date.parse(raw.trim());
  return Number.isNaN(parsed) ? null : parsed;
}

function buildGroupId(): string {
  return `mcg_${Date.now()}_${randomBytes(3).toString('hex')}`;
}

function buildChallengeId(): string {
  return `mc_${Date.now()}_${randomBytes(3).toString('hex')}`;
}

function buildHostedChallengeId(): string {
  return `mcc_${Date.now()}_${randomBytes(3).toString('hex')}`;
}

function isMasterContainerDoc(data: Record<string, any> | undefined | null): boolean {
  if (!data) return false;
  if (data.challengeType === 'MASTER_CHILD' || data.parentMasterChallengeId) return false;
  return data.isMasterChallenge === true || data.challengeType === 'MASTER';
}

function isHostedChildDoc(data: Record<string, any> | undefined | null): boolean {
  if (!data) return false;
  return data.challengeType === 'MASTER_CHILD' || Boolean(data.parentMasterChallengeId);
}

function normalizeOptionalUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^https:\/\//i.test(trimmed) || /^\/assets\//i.test(trimmed)) {
    return trimmed.slice(0, 2048);
  }
  return undefined;
}

function normalizeObjectives(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .slice(0, 20);
}

async function syncHostedChallengesCount(db: Firestore, parentMasterChallengeId: string): Promise<number> {
  const snap = await db
    .collection('challenges')
    .where('parentMasterChallengeId', '==', parentMasterChallengeId)
    .get();
  const count = snap.size;
  await db.collection('challenges').doc(parentMasterChallengeId).set(
    { hostedChallengesCount: count, updatedAt: new Date().toISOString() },
    { merge: true }
  );
  return count;
}

async function assertGlobalCodeUnique(
  db: Firestore,
  normalizedCode: string,
  excludeGroupId?: string
): Promise<void> {
  const existingSnap = await db
    .collection('masterChallengeGroups')
    .where('normalizedCode', '==', normalizedCode)
    .limit(5)
    .get();

  const conflict = existingSnap.docs.find((d) => d.id !== excludeGroupId);
  if (conflict) {
    throw new HttpAuthError(
      409,
      `Group ID "${normalizedCode}" is already assigned to another group. Every Secret Group ID must be unique across all Master Challenges.`
    );
  }
}

async function syncChallengeGroupSummary(db: Firestore, challengeId: string): Promise<Array<{ id: string; groupName: string; status: GroupStatus }>> {
  const snap = await db
    .collection('masterChallengeGroups')
    .where('challengeId', '==', challengeId)
    .get();

  const summary = snap.docs
    .map((d) => {
      const data = d.data() as Record<string, any>;
      return {
        id: d.id,
        groupName: String(data.groupName || ''),
        status: (data.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE') as GroupStatus,
      };
    })
    .sort((a, b) => a.groupName.localeCompare(b.groupName));

  const nowIso = new Date().toISOString();
  await db.collection('challenges').doc(challengeId).set(
    {
      masterGroupsCount: summary.length,
      masterGroupsSummary: summary,
      updatedAt: nowIso,
    },
    { merge: true }
  );

  return summary;
}

async function bumpChallengesCatalogVersion(db: Firestore, nowIso = new Date().toISOString()): Promise<void> {
  await db
    .collection('settings')
    .doc('catalogVersions')
    .set(
      {
        challengesUpdatedAt: nowIso,
        updatedAt: nowIso,
      },
      { merge: true }
    )
    .catch(() => {});
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['GET', 'POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    const adminDb = getAdminFirestore();

    if (!adminDb || !hasServiceAccountCredentials()) {
      sendJson(res, 503, {
        error: 'Database service credentials are not configured on the server.',
      });
      return;
    }

    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET') {
      const action = getQueryParam(req, 'action') || 'my-registrations';

      if (action === 'my-registrations') {
        const challengeId = getQueryParam(req, 'challengeId');
        if (challengeId) {
          if (!isValidDocId(challengeId)) {
            throw new HttpAuthError(400, 'Invalid challenge reference.');
          }
          const regSnap = await adminDb
            .collection('masterChallengeRegistrations')
            .doc(`${challengeId}_${caller.uid}`)
            .get();
          const registration = regSnap.exists ? { id: regSnap.id, ...regSnap.data() } : null;
          sendJson(res, 200, {
            success: true,
            registration,
            registrations: registration ? [registration] : [],
          });
          return;
        }

        const regsSnap = await adminDb
          .collection('masterChallengeRegistrations')
          .where('userId', '==', caller.uid)
          .limit(100)
          .get();

        const registrations = regsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
        sendJson(res, 200, { success: true, registrations });
        return;
      }

      if (action === 'admin-groups') {
        if (!isTopAdminCaller(caller)) {
          throw new HttpAuthError(403, 'Forbidden. Only Top Admins can view secret Group IDs.');
        }

        const challengeId = getQueryParam(req, 'challengeId');
        if (challengeId) {
          if (!isValidDocId(challengeId)) {
            throw new HttpAuthError(400, 'Invalid challenge reference.');
          }
          const groupsSnap = await adminDb
            .collection('masterChallengeGroups')
            .where('challengeId', '==', challengeId)
            .get();
          const groups = groupsSnap.docs
            .map((d) => ({ id: d.id, ...d.data() } as Record<string, any>))
            .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
          sendJson(res, 200, { success: true, groups });
          return;
        }

        const allGroupsSnap = await adminDb
          .collection('masterChallengeGroups')
          .limit(500)
          .get();
        const groups = allGroupsSnap.docs
          .map((d) => ({ id: d.id, ...d.data() } as Record<string, any>))
          .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
        sendJson(res, 200, { success: true, groups });
        return;
      }

      throw new HttpAuthError(400, 'Unsupported GET action for Master Challenges.');
    }

    const body = await readJsonBody<Record<string, any>>(req, 256 * 1024);
    const action = typeof body.action === 'string' ? body.action.trim() : '';

    // -----------------------------------------------------------------------
    // 1. PARTICIPANT REGISTRATION WITH SECRET GROUP ID
    // -----------------------------------------------------------------------
    if (action === 'register') {
      const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
      const rawGroupCode = typeof body.groupCode === 'string' ? body.groupCode : '';
      const normalizedCode = normalizeGroupCode(rawGroupCode);

      if (!isValidDocId(challengeId)) {
        throw new HttpAuthError(400, 'Valid Master Challenge ID is required.');
      }
      if (!normalizedCode || !GROUP_CODE_REGEX.test(normalizedCode)) {
        throw new HttpAuthError(
          400,
          'Please enter a valid Group ID (4–64 letters, numbers, hyphens, or underscores).'
        );
      }

      const [chSnap, userSnap, existingRegSnap, matchingGroupSnap] = await Promise.all([
        adminDb.collection('challenges').doc(challengeId).get(),
        adminDb.collection('users').doc(caller.uid).get(),
        adminDb.collection('masterChallengeRegistrations').doc(`${challengeId}_${caller.uid}`).get(),
        adminDb
          .collection('masterChallengeGroups')
          .where('normalizedCode', '==', normalizedCode)
          .limit(2)
          .get(),
      ]);

      if (!chSnap.exists) {
        throw new HttpAuthError(404, 'Master Challenge not found.');
      }
      const ch = chSnap.data() as Record<string, any>;
      if (!isMasterContainerDoc(ch)) {
        throw new HttpAuthError(400, 'This challenge does not use Group ID registration.');
      }
      if (ch.status === 'INACTIVE') {
        throw new HttpAuthError(403, 'This Master Challenge is currently inactive.');
      }

      const nowMs = Date.now();
      const startMs = parseIsoTimestampMs(ch.startAtMs) ?? parseIsoTimestampMs(ch.startDate) ?? 0;
      const endMs = parseIsoTimestampMs(ch.endAtMs) ?? parseIsoTimestampMs(ch.endDate) ?? 0;

      if (startMs > 0 && nowMs < startMs) {
        throw new HttpAuthError(403, 'This Master Challenge has not started yet.');
      }
      if (ch.status === 'COMPLETED' || (endMs > 0 && nowMs >= endMs)) {
        throw new HttpAuthError(
          403,
          'This Master Challenge has expired and is no longer accepting registrations.'
        );
      }

      const userData = userSnap.exists ? (userSnap.data() as Record<string, any>) : null;
      const eligibleCats = Array.isArray(ch.eligibleCategories) ? ch.eligibleCategories : [];
      if (eligibleCats.length > 0) {
        if (!userData?.membershipCategory || !eligibleCats.includes(userData.membershipCategory)) {
          throw new HttpAuthError(403, 'You are not eligible to participate in this challenge.');
        }
      }

      if (existingRegSnap.exists) {
        const existingReg = existingRegSnap.data() as Record<string, any>;
        throw new HttpAuthError(
          409,
          `You are already registered for this Master Challenge under "${existingReg.groupName}". Your group cannot be changed once registered.`
        );
      }

      if (matchingGroupSnap.empty) {
        throw new HttpAuthError(
          404,
          'Invalid Group ID. Please double-check the secret Group ID provided by your school or organization.'
        );
      }

      const groupDoc = matchingGroupSnap.docs[0];
      const groupData = groupDoc.data() as Record<string, any>;

      if (groupData.challengeId !== challengeId) {
        throw new HttpAuthError(
          403,
          'This Group ID belongs to a different Master Challenge and cannot be used here.'
        );
      }

      if (groupData.status !== 'ACTIVE') {
        throw new HttpAuthError(
          403,
          'This Group ID has been deactivated and is no longer accepting registrations.'
        );
      }

      const nowIso = new Date().toISOString();
      const regId = `${challengeId}_${caller.uid}`;
      const regPayload = {
        id: regId,
        challengeId,
        userId: caller.uid,
        userEmail: caller.email || String(userData?.email || ''),
        userName: caller.fullName || String(userData?.fullName || 'Movement Member'),
        groupRecordId: groupDoc.id,
        groupName: String(groupData.groupName || 'Registered Group'),
        registeredAt: nowIso,
        locked: true,
      };

      await adminDb.runTransaction(async (tx) => {
        const regRef = adminDb.collection('masterChallengeRegistrations').doc(regId);
        const groupRef = adminDb.collection('masterChallengeGroups').doc(groupDoc.id);
        const [freshReg, freshGroup] = await Promise.all([tx.get(regRef), tx.get(groupRef)]);

        if (freshReg.exists) {
          throw new HttpAuthError(
            409,
            'You are already registered for this Master Challenge. Your group cannot be changed.'
          );
        }
        if (!freshGroup.exists || freshGroup.data()?.status !== 'ACTIVE') {
          throw new HttpAuthError(403, 'This Group ID is no longer active.');
        }

        const prevCount = Number(freshGroup.data()?.registrationCount || 0);
        tx.create(regRef, regPayload);
        tx.update(groupRef, {
          registrationCount: prevCount + 1,
          updatedAt: nowIso,
        });
      });

      sendJson(res, 200, { success: true, registration: regPayload });
      return;
    }

    // -----------------------------------------------------------------------
    // TOP ADMIN ONLY OPERATIONS BELOW
    // -----------------------------------------------------------------------
    if (!isTopAdminCaller(caller)) {
      throw new HttpAuthError(403, 'Forbidden. Only Top Admins can manage Master Challenges and Group IDs.');
    }

    // -----------------------------------------------------------------------
    // 2. CREATE MASTER CHALLENGE + INITIAL PARTICIPATING GROUPS
    // -----------------------------------------------------------------------
    if (action === 'create-master-challenge') {
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const description = typeof body.description === 'string' ? body.description.trim() : '';
      const startMs = parseIsoTimestampMs(body.startDate);
      const endMs = parseIsoTimestampMs(body.endDate);
      const pointsReward = Number(body.pointsReward);
      const eligibilityRequirements =
        typeof body.eligibilityRequirements === 'string' && body.eligibilityRequirements.trim()
          ? body.eligibilityRequirements.trim()
          : 'Registered A-ReUse members holding a valid Group ID';
      const eligibleCategories = Array.isArray(body.eligibleCategories)
        ? body.eligibleCategories.filter((c): c is string => typeof c === 'string' && ALLOWED_CATEGORIES.has(c))
        : [];
      const rules = Array.isArray(body.rules)
        ? body.rules.map((r) => String(r || '').trim()).filter(Boolean)
        : [];
      const requiredActions = Array.isArray(body.requiredActions)
        ? body.requiredActions.map((r) => String(r || '').trim()).filter(Boolean)
        : [];
      const peerReviewEnabled = Boolean(body.peerReviewEnabled);
      const coverImageUrl = normalizeOptionalUrl(body.coverImageUrl);
      const objectives = normalizeObjectives(body.objectives);
      const rawGroups = Array.isArray(body.groups) ? (body.groups as IncomingGroupInput[]) : [];

      if (title.length < 3 || title.length > 140) {
        throw new HttpAuthError(400, 'Master Challenge title must be between 3 and 140 characters.');
      }
      if (description.length < 5) {
        throw new HttpAuthError(400, 'Description and instructions are required.');
      }
      if (!startMs || !endMs) {
        throw new HttpAuthError(400, 'Valid start date/time and expiration date/time are required.');
      }
      if (endMs <= startMs) {
        throw new HttpAuthError(400, 'Expiration date and time must be strictly after the start date and time.');
      }
      if (!Number.isFinite(pointsReward) || pointsReward < 1 || pointsReward > 10000) {
        throw new HttpAuthError(400, 'Points reward must be between 1 and 10,000.');
      }
      if (rawGroups.length === 0) {
        throw new HttpAuthError(400, 'Add at least one participating group/institution before creating a Master Challenge.');
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const startIso = new Date(startMs).toISOString();
      const endIso = new Date(endMs).toISOString();
      const challengeId = buildChallengeId();

      const seenCodes = new Set<string>();
      const preparedGroups: Array<Record<string, any>> = [];

      for (const item of rawGroups) {
        const gName = normalizeGroupName(item?.groupName);
        if (gName.length < 2 || gName.length > 120) {
          throw new HttpAuthError(400, 'Each participating group name must be between 2 and 120 characters.');
        }
        const rawCode = normalizeGroupCode(item?.secretCode);
        const secretCode = rawCode || generateSecretGroupCode(gName);
        if (!GROUP_CODE_REGEX.test(secretCode)) {
          throw new HttpAuthError(
            400,
            `Invalid Group ID "${secretCode}" for "${gName}". Use 4–64 alphanumeric characters, hyphens, or underscores.`
          );
        }
        if (seenCodes.has(secretCode)) {
          throw new HttpAuthError(
            409,
            `Duplicate Group ID "${secretCode}" found in this Master Challenge. Every group must have a unique Group ID.`
          );
        }
        seenCodes.add(secretCode);
        await assertGlobalCodeUnique(adminDb, secretCode);

        preparedGroups.push({
          id: buildGroupId(),
          challengeId,
          groupName: gName,
          secretCode,
          normalizedCode: secretCode,
          status: item?.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
          registrationCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
          createdBy: caller.uid,
        });
      }

      const status =
        nowMs >= endMs ? 'COMPLETED' : nowMs < startMs ? 'UPCOMING' : 'ACTIVE';

      const challengeDoc: Record<string, any> = {
        id: challengeId,
        title,
        description,
        startDate: startIso,
        endDate: endIso,
        startAtMs: startMs,
        endAtMs: endMs,
        rules,
        requiredActions: requiredActions.length > 0 ? requiredActions : ['Submit verified eco-action proof under your registered group'],
        pointsReward: Math.round(pointsReward),
        eligibilityRequirements,
        eligibleCategories,
        peerReviewEnabled,
        ...(coverImageUrl ? { coverImageUrl } : {}),
        ...(objectives.length > 0 ? { objectives } : {}),
        hostedChallengesCount: 0,
        isMasterChallenge: true,
        challengeType: 'MASTER',
        masterGroupsCount: preparedGroups.length,
        masterGroupsSummary: preparedGroups.map((g) => ({
          id: g.id,
          groupName: g.groupName,
          status: g.status,
        })),
        status,
        createdAt: nowIso,
        updatedAt: nowIso,
        createdBy: caller.uid,
      };

      const batch = adminDb.batch();
      batch.set(adminDb.collection('challenges').doc(challengeId), challengeDoc);
      for (const g of preparedGroups) {
        batch.set(adminDb.collection('masterChallengeGroups').doc(g.id), g);
      }

      const auditId = `audit_mc_${Date.now()}_${randomBytes(2).toString('hex')}`;
      batch.set(adminDb.collection('auditLogs').doc(auditId), {
        id: auditId,
        adminId: caller.uid,
        adminEmail: caller.email,
        action: 'MASTER_CHALLENGE_CREATED',
        targetId: challengeId,
        targetType: 'CHALLENGE',
        details: `Created Master Challenge "${title}" with ${preparedGroups.length} participating group(s).`,
        timestamp: nowIso,
      });

      await batch.commit();
      await bumpChallengesCatalogVersion(adminDb, nowIso);

      sendJson(res, 200, {
        success: true,
        challenge: challengeDoc,
        groups: preparedGroups,
      });
      return;
    }

    // -----------------------------------------------------------------------
    // 3. UPDATE EXISTING MASTER CHALLENGE METADATA / DATES
    // -----------------------------------------------------------------------
    if (action === 'update-master-challenge') {
      const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
      if (!isValidDocId(challengeId)) {
        throw new HttpAuthError(400, 'Valid challenge ID is required.');
      }

      const chRef = adminDb.collection('challenges').doc(challengeId);
      const chSnap = await chRef.get();
      if (!chSnap.exists) {
        throw new HttpAuthError(404, 'Master Challenge not found.');
      }
      const existing = chSnap.data() as Record<string, any>;
      if (!isMasterContainerDoc(existing)) {
        throw new HttpAuthError(400, 'Target challenge is not a Master Challenge container.');
      }

      const title =
        typeof body.title === 'string' && body.title.trim() ? body.title.trim() : existing.title;
      const description =
        typeof body.description === 'string' && body.description.trim()
          ? body.description.trim()
          : existing.description;
      const startMs =
        parseIsoTimestampMs(body.startDate) ??
        parseIsoTimestampMs(existing.startAtMs) ??
        parseIsoTimestampMs(existing.startDate) ??
        Date.now();
      const endMs =
        parseIsoTimestampMs(body.endDate) ??
        parseIsoTimestampMs(existing.endAtMs) ??
        parseIsoTimestampMs(existing.endDate) ??
        startMs + 86400000;

      if (endMs <= startMs) {
        throw new HttpAuthError(400, 'Expiration date and time must be strictly after the start date and time.');
      }

      const pointsReward =
        body.pointsReward !== undefined ? Number(body.pointsReward) : Number(existing.pointsReward || 10);
      if (!Number.isFinite(pointsReward) || pointsReward < 1 || pointsReward > 10000) {
        throw new HttpAuthError(400, 'Points reward must be between 1 and 10,000.');
      }

      const requestedStatus = typeof body.status === 'string' ? body.status : existing.status;
      const nowMs = Date.now();
      const nextStatus =
        requestedStatus === 'INACTIVE'
          ? 'INACTIVE'
          : requestedStatus === 'COMPLETED' || nowMs >= endMs
          ? 'COMPLETED'
          : nowMs < startMs
          ? 'UPCOMING'
          : 'ACTIVE';

      const nextPeerReviewEnabled =
        typeof body.peerReviewEnabled === 'boolean'
          ? body.peerReviewEnabled
          : Boolean(existing.peerReviewEnabled);
      const nextCoverImageUrl =
        body.coverImageUrl !== undefined ? normalizeOptionalUrl(body.coverImageUrl) : existing.coverImageUrl;
      const nextObjectives =
        body.objectives !== undefined ? normalizeObjectives(body.objectives) : existing.objectives;

      const nowIso = new Date(nowMs).toISOString();
      const updates: Record<string, any> = {
        title,
        description,
        startDate: new Date(startMs).toISOString(),
        endDate: new Date(endMs).toISOString(),
        startAtMs: startMs,
        endAtMs: endMs,
        pointsReward: Math.round(pointsReward),
        eligibilityRequirements:
          typeof body.eligibilityRequirements === 'string'
            ? body.eligibilityRequirements.trim()
            : existing.eligibilityRequirements || '',
        eligibleCategories: Array.isArray(body.eligibleCategories)
          ? body.eligibleCategories.filter((c): c is string => typeof c === 'string' && ALLOWED_CATEGORIES.has(c))
          : existing.eligibleCategories || [],
        rules: Array.isArray(body.rules)
          ? body.rules.map((r) => String(r || '').trim()).filter(Boolean)
          : existing.rules || [],
        requiredActions: Array.isArray(body.requiredActions)
          ? body.requiredActions.map((r) => String(r || '').trim()).filter(Boolean)
          : existing.requiredActions || [],
        ...(nextCoverImageUrl ? { coverImageUrl: nextCoverImageUrl } : {}),
        ...(Array.isArray(nextObjectives) ? { objectives: nextObjectives } : {}),
        peerReviewEnabled: nextPeerReviewEnabled,
        status: nextStatus,
        isMasterChallenge: true,
        challengeType: 'MASTER',
        updatedAt: nowIso,
      };

      await chRef.set(updates, { merge: true });

      // Propagate parent closure or title sync cleanly to hosted child challenges without deleting any submissions or points
      const hostedChildrenSnap = await adminDb
        .collection('challenges')
        .where('parentMasterChallengeId', '==', challengeId)
        .get();
      if (!hostedChildrenSnap.empty) {
        const shouldCloseChildren = nextStatus === 'COMPLETED' || nextStatus === 'INACTIVE';
        const childTitleChanged = title !== existing.title;
        if (shouldCloseChildren || childTitleChanged) {
          for (let i = 0; i < hostedChildrenSnap.docs.length; i += 400) {
            const batch = adminDb.batch();
            let dirty = 0;
            hostedChildrenSnap.docs.slice(i, i + 400).forEach((docSnap) => {
              const cData = docSnap.data() as Record<string, any>;
              const patch: Record<string, any> = {};
              if (childTitleChanged) patch.masterChallengeTitle = title;
              if (shouldCloseChildren && (cData.status === 'ACTIVE' || cData.status === 'UPCOMING')) {
                patch.status = nextStatus;
              }
              if (Object.keys(patch).length > 0) {
                patch.updatedAt = nowIso;
                batch.update(docSnap.ref, patch);
                dirty += 1;
              }
            });
            if (dirty > 0) await batch.commit();
          }
        }
      }

      if (typeof body.peerReviewEnabled === 'boolean' && nextPeerReviewEnabled !== Boolean(existing.peerReviewEnabled)) {
        const subsSnap = await adminDb
          .collection('submissions')
          .where('challengeId', '==', challengeId)
          .limit(300)
          .get();
        if (!subsSnap.empty) {
          for (let i = 0; i < subsSnap.docs.length; i += 400) {
            const batch = adminDb.batch();
            let dirty = 0;
            subsSnap.docs.slice(i, i + 400).forEach((docSnap) => {
              const sub = docSnap.data() as Record<string, any>;
              if (sub.status !== 'PENDING' || sub.peerReviewStatus === 'OVERRIDDEN') return;
              const completed = Number(
                sub.peerReviewCompletedCount ?? (Array.isArray(sub.peerReviewVotes) ? sub.peerReviewVotes.length : 0)
              );
              const nextPeerStatus = nextPeerReviewEnabled
                ? completed >= 5
                  ? 'FINALIZED'
                  : completed >= 4
                  ? 'AWAITING_OBLIGATION'
                  : 'PENDING_REVIEWS'
                : 'NOT_APPLICABLE';
              const subPatch: Record<string, any> = {
                peerReviewEnabled: nextPeerReviewEnabled,
                peerReviewStatus: nextPeerStatus,
              };
              if (!nextPeerReviewEnabled && sub.pointsEntitlementStatus === 'PENDING_OBLIGATION') {
                subPatch.pointsEntitlementStatus = 'NONE';
              }
              batch.update(docSnap.ref, subPatch);
              dirty += 1;
            });
            if (dirty > 0) await batch.commit();
          }
        }
      }

      const auditId = `audit_mc_upd_${Date.now()}_${randomBytes(2).toString('hex')}`;
      await adminDb.collection('auditLogs').doc(auditId).set({
        id: auditId,
        adminId: caller.uid,
        adminEmail: caller.email,
        action: 'MASTER_CHALLENGE_UPDATED',
        targetId: challengeId,
        targetType: 'CHALLENGE',
        details: `Updated Master Challenge "${title}" (${nextStatus}, PeerReview: ${nextPeerReviewEnabled ? 'ON' : 'OFF'}).`,
        timestamp: nowIso,
      });

      await bumpChallengesCatalogVersion(adminDb, nowIso);
      sendJson(res, 200, { success: true, challenge: { ...existing, ...updates, id: challengeId } });
      return;
    }

    // -----------------------------------------------------------------------
    // 3B. CREATE UNLIMITED HOSTED CHILD CHALLENGE INSIDE A MASTER CHALLENGE
    // -----------------------------------------------------------------------
    if (action === 'create-hosted-challenge') {
      const parentMasterChallengeId =
        typeof body.parentMasterChallengeId === 'string' ? body.parentMasterChallengeId.trim() : '';
      if (!isValidDocId(parentMasterChallengeId)) {
        throw new HttpAuthError(400, 'Valid parent Master Challenge ID is required.');
      }

      const parentSnap = await adminDb.collection('challenges').doc(parentMasterChallengeId).get();
      if (!parentSnap.exists) {
        throw new HttpAuthError(404, 'Parent Master Challenge not found.');
      }
      const parentData = parentSnap.data() as Record<string, any>;
      if (!isMasterContainerDoc(parentData)) {
        throw new HttpAuthError(400, 'Hosted challenges can only be added inside a Master Challenge container.');
      }
      if (parentData.status === 'INACTIVE' || parentData.status === 'COMPLETED') {
        throw new HttpAuthError(403, 'Cannot add hosted challenges to a closed or inactive Master Challenge.');
      }

      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const description = typeof body.description === 'string' ? body.description.trim() : '';
      const startMs = parseIsoTimestampMs(body.startDate) ?? Date.now();
      const endMs = parseIsoTimestampMs(body.endDate);
      const pointsReward = Number(body.pointsReward);
      const eligibilityRequirements =
        typeof body.eligibilityRequirements === 'string' && body.eligibilityRequirements.trim()
          ? body.eligibilityRequirements.trim()
          : String(parentData.eligibilityRequirements || 'Registered Master Challenge group members');
      const eligibleCategories = Array.isArray(body.eligibleCategories)
        ? body.eligibleCategories.filter((c): c is string => typeof c === 'string' && ALLOWED_CATEGORIES.has(c))
        : Array.isArray(parentData.eligibleCategories)
        ? parentData.eligibleCategories
        : [];
      const rules = Array.isArray(body.rules)
        ? body.rules.map((r) => String(r || '').trim()).filter(Boolean)
        : [];
      const requiredActions = Array.isArray(body.requiredActions)
        ? body.requiredActions.map((r) => String(r || '').trim()).filter(Boolean)
        : [];
      const peerReviewEnabled =
        typeof body.peerReviewEnabled === 'boolean'
          ? body.peerReviewEnabled
          : Boolean(parentData.peerReviewEnabled);

      if (title.length < 3 || title.length > 140) {
        throw new HttpAuthError(400, 'Hosted challenge title must be between 3 and 140 characters.');
      }
      if (description.length < 5) {
        throw new HttpAuthError(400, 'Hosted challenge description is required.');
      }
      if (!endMs || endMs <= startMs) {
        throw new HttpAuthError(400, 'Hosted challenge expiration date/time must be after its start date/time.');
      }
      if (!Number.isFinite(pointsReward) || pointsReward < 1 || pointsReward > 10000) {
        throw new HttpAuthError(400, 'Points reward must be between 1 and 10,000.');
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const childId = buildHostedChallengeId();
      const status = nowMs >= endMs ? 'COMPLETED' : nowMs < startMs ? 'UPCOMING' : 'ACTIVE';

      const childDoc: Record<string, any> = {
        id: childId,
        title,
        description,
        startDate: new Date(startMs).toISOString(),
        endDate: new Date(endMs).toISOString(),
        startAtMs: startMs,
        endAtMs: endMs,
        rules,
        requiredActions:
          requiredActions.length > 0
            ? requiredActions
            : ['Submit verified photo or video evidence for this Master Challenge event'],
        pointsReward: Math.round(pointsReward),
        eligibilityRequirements,
        eligibleCategories,
        peerReviewEnabled,
        isMasterChallenge: false,
        challengeType: 'MASTER_CHILD',
        parentMasterChallengeId,
        masterChallengeId: parentMasterChallengeId,
        masterChallengeTitle: String(parentData.title || ''),
        status,
        createdAt: nowIso,
        updatedAt: nowIso,
        createdBy: caller.uid,
      };

      await adminDb.collection('challenges').doc(childId).set(childDoc);
      const hostedChallengesCount = await syncHostedChallengesCount(adminDb, parentMasterChallengeId);

      const auditId = `audit_mcc_add_${Date.now()}_${randomBytes(2).toString('hex')}`;
      await adminDb.collection('auditLogs').doc(auditId).set({
        id: auditId,
        adminId: caller.uid,
        adminEmail: caller.email,
        action: 'MASTER_HOSTED_CHALLENGE_CREATED',
        targetId: childId,
        targetType: 'CHALLENGE',
        details: `Created hosted child challenge "${title}" inside Master Challenge "${parentData.title || parentMasterChallengeId}".`,
        timestamp: nowIso,
      });

      await bumpChallengesCatalogVersion(adminDb, nowIso);
      sendJson(res, 200, { success: true, challenge: childDoc, hostedChallengesCount });
      return;
    }

    // -----------------------------------------------------------------------
    // 3C. UPDATE / CLOSE / DELETE HOSTED CHILD CHALLENGE
    // -----------------------------------------------------------------------
    if (action === 'update-hosted-challenge' || action === 'close-hosted-challenge') {
      const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
      if (!isValidDocId(challengeId)) {
        throw new HttpAuthError(400, 'Valid hosted challenge ID is required.');
      }

      const chRef = adminDb.collection('challenges').doc(challengeId);
      const chSnap = await chRef.get();
      if (!chSnap.exists) {
        throw new HttpAuthError(404, 'Hosted challenge not found.');
      }
      const existing = chSnap.data() as Record<string, any>;
      if (!isHostedChildDoc(existing)) {
        throw new HttpAuthError(400, 'Target challenge is not a hosted child challenge.');
      }

      if (action === 'close-hosted-challenge') {
        const nextStatus = body.status === 'INACTIVE' ? 'INACTIVE' : 'COMPLETED';
        const nowIso = new Date().toISOString();
        await chRef.set({ status: nextStatus, updatedAt: nowIso }, { merge: true });
        await bumpChallengesCatalogVersion(adminDb, nowIso);
        sendJson(res, 200, {
          success: true,
          challenge: { ...existing, id: challengeId, status: nextStatus, updatedAt: nowIso },
        });
        return;
      }

      const title =
        typeof body.title === 'string' && body.title.trim() ? body.title.trim() : existing.title;
      const description =
        typeof body.description === 'string' && body.description.trim()
          ? body.description.trim()
          : existing.description;
      const startMs =
        parseIsoTimestampMs(body.startDate) ??
        parseIsoTimestampMs(existing.startAtMs) ??
        parseIsoTimestampMs(existing.startDate) ??
        Date.now();
      const endMs =
        parseIsoTimestampMs(body.endDate) ??
        parseIsoTimestampMs(existing.endAtMs) ??
        parseIsoTimestampMs(existing.endDate) ??
        startMs + 86400000;
      if (endMs <= startMs) {
        throw new HttpAuthError(400, 'Expiration date/time must be strictly after start date/time.');
      }

      const pointsReward =
        body.pointsReward !== undefined ? Number(body.pointsReward) : Number(existing.pointsReward || 10);
      if (!Number.isFinite(pointsReward) || pointsReward < 1 || pointsReward > 10000) {
        throw new HttpAuthError(400, 'Points reward must be between 1 and 10,000.');
      }

      const requestedStatus = typeof body.status === 'string' ? body.status : existing.status;
      const nowMs = Date.now();
      const nextStatus =
        requestedStatus === 'INACTIVE'
          ? 'INACTIVE'
          : requestedStatus === 'COMPLETED' || nowMs >= endMs
          ? 'COMPLETED'
          : nowMs < startMs
          ? 'UPCOMING'
          : 'ACTIVE';
      const nextPeerReviewEnabled =
        typeof body.peerReviewEnabled === 'boolean'
          ? body.peerReviewEnabled
          : Boolean(existing.peerReviewEnabled);

      const updates: Record<string, any> = {
        title,
        description,
        startDate: new Date(startMs).toISOString(),
        endDate: new Date(endMs).toISOString(),
        startAtMs: startMs,
        endAtMs: endMs,
        pointsReward: Math.round(pointsReward),
        eligibilityRequirements:
          typeof body.eligibilityRequirements === 'string'
            ? body.eligibilityRequirements.trim()
            : existing.eligibilityRequirements || '',
        eligibleCategories: Array.isArray(body.eligibleCategories)
          ? body.eligibleCategories.filter((c): c is string => typeof c === 'string' && ALLOWED_CATEGORIES.has(c))
          : existing.eligibleCategories || [],
        rules: Array.isArray(body.rules)
          ? body.rules.map((r) => String(r || '').trim()).filter(Boolean)
          : existing.rules || [],
        requiredActions: Array.isArray(body.requiredActions)
          ? body.requiredActions.map((r) => String(r || '').trim()).filter(Boolean)
          : existing.requiredActions || [],
        peerReviewEnabled: nextPeerReviewEnabled,
        status: nextStatus,
        isMasterChallenge: false,
        challengeType: 'MASTER_CHILD',
        updatedAt: new Date(nowMs).toISOString(),
      };

      await chRef.set(updates, { merge: true });

      if (typeof body.peerReviewEnabled === 'boolean' && nextPeerReviewEnabled !== Boolean(existing.peerReviewEnabled)) {
        const subsSnap = await adminDb
          .collection('submissions')
          .where('challengeId', '==', challengeId)
          .limit(300)
          .get();
        if (!subsSnap.empty) {
          for (let i = 0; i < subsSnap.docs.length; i += 400) {
            const batch = adminDb.batch();
            let dirty = 0;
            subsSnap.docs.slice(i, i + 400).forEach((docSnap) => {
              const sub = docSnap.data() as Record<string, any>;
              if (sub.status !== 'PENDING' || sub.peerReviewStatus === 'OVERRIDDEN') return;
              const completed = Number(
                sub.peerReviewCompletedCount ?? (Array.isArray(sub.peerReviewVotes) ? sub.peerReviewVotes.length : 0)
              );
              const nextPeerStatus = nextPeerReviewEnabled
                ? completed >= 5
                  ? 'FINALIZED'
                  : completed >= 4
                  ? 'AWAITING_OBLIGATION'
                  : 'PENDING_REVIEWS'
                : 'NOT_APPLICABLE';
              batch.update(docSnap.ref, {
                peerReviewEnabled: nextPeerReviewEnabled,
                peerReviewStatus: nextPeerStatus,
              });
              dirty += 1;
            });
            if (dirty > 0) await batch.commit();
          }
        }
      }

      await bumpChallengesCatalogVersion(adminDb, new Date(nowMs).toISOString());
      sendJson(res, 200, { success: true, challenge: { ...existing, ...updates, id: challengeId } });
      return;
    }

    if (action === 'delete-hosted-challenge') {
      const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
      if (!isValidDocId(challengeId)) {
        throw new HttpAuthError(400, 'Valid hosted challenge ID is required.');
      }

      const chRef = adminDb.collection('challenges').doc(challengeId);
      const chSnap = await chRef.get();
      if (!chSnap.exists) {
        throw new HttpAuthError(404, 'Hosted challenge not found.');
      }
      const existing = chSnap.data() as Record<string, any>;
      if (!isHostedChildDoc(existing)) {
        throw new HttpAuthError(400, 'Target challenge is not a hosted child challenge.');
      }

      await chRef.delete();
      const parentId = String(existing.parentMasterChallengeId || existing.masterChallengeId || '');
      const hostedChallengesCount = parentId ? await syncHostedChallengesCount(adminDb, parentId) : 0;
      await bumpChallengesCatalogVersion(adminDb);

      sendJson(res, 200, { success: true, hostedChallengesCount });
      return;
    }

    // -----------------------------------------------------------------------
    // 4. ADD GROUP TO EXISTING MASTER CHALLENGE
    // -----------------------------------------------------------------------
    if (action === 'add-group') {
      const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
      if (!isValidDocId(challengeId)) {
        throw new HttpAuthError(400, 'Valid Master Challenge ID is required.');
      }

      const chSnap = await adminDb.collection('challenges').doc(challengeId).get();
      if (!chSnap.exists) {
        throw new HttpAuthError(404, 'Master Challenge not found.');
      }
      const chData = chSnap.data() as Record<string, any>;
      if (!isMasterContainerDoc(chData)) {
        throw new HttpAuthError(400, 'Target challenge is not a Master Challenge.');
      }

      const groupName = normalizeGroupName(body.groupName);
      if (groupName.length < 2 || groupName.length > 120) {
        throw new HttpAuthError(400, 'Group name must be between 2 and 120 characters.');
      }

      const rawCode = normalizeGroupCode(body.secretCode);
      const secretCode = rawCode || generateSecretGroupCode(groupName);
      if (!GROUP_CODE_REGEX.test(secretCode)) {
        throw new HttpAuthError(
          400,
          'Secret Group ID must be 4–64 alphanumeric characters, hyphens, or underscores.'
        );
      }

      await assertGlobalCodeUnique(adminDb, secretCode);

      const nowIso = new Date().toISOString();
      const groupId = buildGroupId();
      const groupDoc = {
        id: groupId,
        challengeId,
        groupName,
        secretCode,
        normalizedCode: secretCode,
        status: 'ACTIVE' as GroupStatus,
        registrationCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        createdBy: caller.uid,
      };

      await adminDb.collection('masterChallengeGroups').doc(groupId).set(groupDoc);
      await syncChallengeGroupSummary(adminDb, challengeId);

      const auditId = `audit_mcg_add_${Date.now()}_${randomBytes(2).toString('hex')}`;
      await adminDb.collection('auditLogs').doc(auditId).set({
        id: auditId,
        adminId: caller.uid,
        adminEmail: caller.email,
        action: 'MASTER_GROUP_ADDED',
        targetId: groupId,
        targetType: 'MASTER_GROUP',
        details: `Added group "${groupName}" to Master Challenge "${chData.title || challengeId}".`,
        timestamp: nowIso,
      });

      await bumpChallengesCatalogVersion(adminDb, nowIso);
      sendJson(res, 200, { success: true, group: groupDoc });
      return;
    }

    // -----------------------------------------------------------------------
    // 5. UPDATE GROUP NAME / SECRET CODE
    // -----------------------------------------------------------------------
    if (action === 'update-group') {
      const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
      const groupId = typeof body.groupId === 'string' ? body.groupId.trim() : '';
      if (!isValidDocId(challengeId) || !isValidDocId(groupId)) {
        throw new HttpAuthError(400, 'Valid challenge ID and group ID are required.');
      }

      const groupRef = adminDb.collection('masterChallengeGroups').doc(groupId);
      const groupSnap = await groupRef.get();
      if (!groupSnap.exists) {
        throw new HttpAuthError(404, 'Participating group not found.');
      }
      const existing = groupSnap.data() as Record<string, any>;
      if (existing.challengeId !== challengeId) {
        throw new HttpAuthError(400, 'Group does not belong to the specified Master Challenge.');
      }

      const nextName =
        body.groupName !== undefined ? normalizeGroupName(body.groupName) : String(existing.groupName || '');
      if (nextName.length < 2 || nextName.length > 120) {
        throw new HttpAuthError(400, 'Group name must be between 2 and 120 characters.');
      }

      const nextCode =
        body.secretCode !== undefined
          ? normalizeGroupCode(body.secretCode)
          : normalizeGroupCode(existing.secretCode);
      if (!GROUP_CODE_REGEX.test(nextCode)) {
        throw new HttpAuthError(
          400,
          'Secret Group ID must be 4–64 alphanumeric characters, hyphens, or underscores.'
        );
      }

      if (nextCode !== normalizeGroupCode(existing.secretCode)) {
        await assertGlobalCodeUnique(adminDb, nextCode, groupId);
      }

      const nextStatus: GroupStatus =
        body.status === 'INACTIVE'
          ? 'INACTIVE'
          : body.status === 'ACTIVE'
          ? 'ACTIVE'
          : existing.status === 'INACTIVE'
          ? 'INACTIVE'
          : 'ACTIVE';

      const nowIso = new Date().toISOString();
      const updates = {
        groupName: nextName,
        secretCode: nextCode,
        normalizedCode: nextCode,
        status: nextStatus,
        updatedAt: nowIso,
      };

      await groupRef.set(updates, { merge: true });

      // Propagate renamed groupName to existing participant registrations
      if (nextName !== existing.groupName) {
        const regsSnap = await adminDb
          .collection('masterChallengeRegistrations')
          .where('groupRecordId', '==', groupId)
          .get();
        if (!regsSnap.empty) {
          for (let i = 0; i < regsSnap.docs.length; i += 400) {
            const batch = adminDb.batch();
            regsSnap.docs.slice(i, i + 400).forEach((docSnap) => {
              batch.update(docSnap.ref, { groupName: nextName });
            });
            await batch.commit();
          }
        }
      }

      await syncChallengeGroupSummary(adminDb, challengeId);

      const auditId = `audit_mcg_upd_${Date.now()}_${randomBytes(2).toString('hex')}`;
      await adminDb.collection('auditLogs').doc(auditId).set({
        id: auditId,
        adminId: caller.uid,
        adminEmail: caller.email,
        action: 'MASTER_GROUP_UPDATED',
        targetId: groupId,
        targetType: 'MASTER_GROUP',
        details: `Updated group "${nextName}" (${nextStatus}) in Master Challenge ${challengeId}.`,
        timestamp: nowIso,
      });

      await bumpChallengesCatalogVersion(adminDb, nowIso);
      sendJson(res, 200, { success: true, group: { ...existing, ...updates, id: groupId } });
      return;
    }

    // -----------------------------------------------------------------------
    // 6. TOGGLE GROUP ACTIVE / INACTIVE STATUS
    // -----------------------------------------------------------------------
    if (action === 'toggle-group-status') {
      const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
      const groupId = typeof body.groupId === 'string' ? body.groupId.trim() : '';
      if (!isValidDocId(challengeId) || !isValidDocId(groupId)) {
        throw new HttpAuthError(400, 'Valid challenge ID and group ID are required.');
      }

      const groupRef = adminDb.collection('masterChallengeGroups').doc(groupId);
      const groupSnap = await groupRef.get();
      if (!groupSnap.exists) {
        throw new HttpAuthError(404, 'Participating group not found.');
      }
      const existing = groupSnap.data() as Record<string, any>;
      if (existing.challengeId !== challengeId) {
        throw new HttpAuthError(400, 'Group does not belong to the specified Master Challenge.');
      }

      const nextStatus: GroupStatus =
        body.status === 'ACTIVE' || body.status === 'INACTIVE'
          ? body.status
          : existing.status === 'ACTIVE'
          ? 'INACTIVE'
          : 'ACTIVE';
      const nowIso = new Date().toISOString();

      await groupRef.update({
        status: nextStatus,
        updatedAt: nowIso,
      });
      await syncChallengeGroupSummary(adminDb, challengeId);

      const auditId = `audit_mcg_stat_${Date.now()}_${randomBytes(2).toString('hex')}`;
      await adminDb.collection('auditLogs').doc(auditId).set({
        id: auditId,
        adminId: caller.uid,
        adminEmail: caller.email,
        action: 'MASTER_GROUP_STATUS_CHANGED',
        targetId: groupId,
        targetType: 'MASTER_GROUP',
        details: `Set group "${existing.groupName || groupId}" status to ${nextStatus}.`,
        timestamp: nowIso,
      });

      await bumpChallengesCatalogVersion(adminDb, nowIso);
      sendJson(res, 200, {
        success: true,
        group: { ...existing, id: groupId, status: nextStatus, updatedAt: nowIso },
      });
      return;
    }

    // -----------------------------------------------------------------------
    // 7. DELETE MASTER CHALLENGE + CLEAN UP GROUPS & REGISTRATIONS
    // -----------------------------------------------------------------------
    if (action === 'delete-master-challenge') {
      const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
      if (!isValidDocId(challengeId)) {
        throw new HttpAuthError(400, 'Valid Master Challenge ID is required.');
      }

      const chRef = adminDb.collection('challenges').doc(challengeId);
      const chSnap = await chRef.get();
      if (!chSnap.exists) {
        throw new HttpAuthError(404, 'Master Challenge not found.');
      }
      const chData = chSnap.data() as Record<string, any>;

      const [groupsSnap, regsSnap, childrenSnap] = await Promise.all([
        adminDb.collection('masterChallengeGroups').where('challengeId', '==', challengeId).get(),
        adminDb.collection('masterChallengeRegistrations').where('challengeId', '==', challengeId).get(),
        adminDb.collection('challenges').where('parentMasterChallengeId', '==', challengeId).get(),
      ]);

      const refsToDelete = [
        chRef,
        ...childrenSnap.docs.map((d) => d.ref),
        ...groupsSnap.docs.map((d) => d.ref),
        ...regsSnap.docs.map((d) => d.ref),
      ];
      for (let i = 0; i < refsToDelete.length; i += 400) {
        const batch = adminDb.batch();
        refsToDelete.slice(i, i + 400).forEach((ref) => batch.delete(ref));
        await batch.commit();
      }

      const nowIso = new Date().toISOString();
      const auditId = `audit_mc_del_${Date.now()}_${randomBytes(2).toString('hex')}`;
      await adminDb.collection('auditLogs').doc(auditId).set({
        id: auditId,
        adminId: caller.uid,
        adminEmail: caller.email,
        action: 'MASTER_CHALLENGE_DELETED',
        targetId: challengeId,
        targetType: 'CHALLENGE',
        details: `Deleted Master Challenge "${chData.title || challengeId}" and ${groupsSnap.size} group(s).`,
        timestamp: nowIso,
      });

      await bumpChallengesCatalogVersion(adminDb, nowIso);
      sendJson(res, 200, { success: true });
      return;
    }

    throw new HttpAuthError(400, 'Unsupported POST action for Master Challenges.');
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[MasterChallengeManage] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Failed to process Master Challenge operation.' });
  }
}
