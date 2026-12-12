import type { Auth, UserRecord } from 'firebase-admin/auth';
import type { Firestore } from 'firebase-admin/firestore';

export type CanonicalRole = 'TOP_ADMIN' | 'ADMIN' | 'REGISTERED_USER';
export type AdminClaimStatus = 'ACTIVE' | 'INACTIVE';
export type AccountClaimStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED';

export const BOOTSTRAP_TOP_ADMIN_UID = 'Bo6cQS55HedBDEADJtcdTyaHqNa2';
export const BOOTSTRAP_TOP_ADMIN_EMAILS = new Set<string>([
  'enochalay8@gmail.com',
  'enochalayande8@gmail.com',
]);

export const CUSTOM_CLAIMS_VERSION = 1;
const MAX_CUSTOM_CLAIMS_BYTES = 1000;

export interface AdminDocInput {
  id?: string;
  userId?: string;
  email?: string;
  role?: string;
  status?: string;
}

export interface UserDocInput {
  id?: string;
  firebaseUid?: string;
  email?: string;
  role?: string;
  accountStatus?: string;
  adminStatus?: string;
}

export interface PlannedCustomClaimsResult {
  uid: string;
  email: string;
  targetRole: CanonicalRole;
  targetAdminStatus: AdminClaimStatus;
  targetAccountStatus: AccountClaimStatus;
  nextClaims: Record<string, unknown>;
  changed: boolean;
  shouldRevokeTokens: boolean;
  reason: string;
}

function normalizeEmail(raw?: string | null): string {
  return String(raw || '').toLowerCase().trim();
}

export function isBootstrapTopAdmin(uid?: string | null, email?: string | null): boolean {
  if (uid && uid.trim() === BOOTSTRAP_TOP_ADMIN_UID) {
    return true;
  }
  const cleanEmail = normalizeEmail(email);
  return Boolean(cleanEmail && BOOTSTRAP_TOP_ADMIN_EMAILS.has(cleanEmail));
}

function normalizeAccountStatus(raw?: string | null): AccountClaimStatus {
  const upper = String(raw || 'ACTIVE').toUpperCase().trim();
  if (upper === 'SUSPENDED') return 'SUSPENDED';
  if (upper === 'INACTIVE') return 'INACTIVE';
  return 'ACTIVE';
}

function isRecordActiveAdmin(record?: AdminDocInput | null): boolean {
  if (!record) return false;
  return String(record.status || '').toUpperCase().trim() === 'ACTIVE';
}

function isRecordInactiveAdmin(record?: AdminDocInput | null): boolean {
  if (!record) return false;
  return String(record.status || '').toUpperCase().trim() === 'INACTIVE';
}

/**
 * Pure deterministic planner that reconciles Firebase Auth custom claims
 * against `/admins` and `/users` records without clobbering unrelated claims.
 */
export function resolveTargetCustomClaimsForAccount(input: {
  uid: string;
  email?: string | null;
  existingClaims?: Record<string, unknown> | null;
  adminRecords?: AdminDocInput[];
  userDoc?: UserDocInput | null;
}): PlannedCustomClaimsResult {
  const uid = input.uid.trim();
  const cleanEmail = normalizeEmail(input.email || input.userDoc?.email);
  const existingClaims =
    input.existingClaims && typeof input.existingClaims === 'object'
      ? { ...input.existingClaims }
      : {};

  const prevRoleRaw =
    typeof existingClaims.role === 'string' ? existingClaims.role.toUpperCase().trim() : '';
  const prevAccountStatus =
    typeof existingClaims.accountStatus === 'string'
      ? normalizeAccountStatus(existingClaims.accountStatus)
      : undefined;
  const prevAdminStatus =
    typeof existingClaims.adminStatus === 'string'
      ? (existingClaims.adminStatus.toUpperCase().trim() as AdminClaimStatus)
      : undefined;
  const prevVersion =
    typeof existingClaims.claimsVersion === 'number' ? existingClaims.claimsVersion : 0;

  const adminRecords = Array.isArray(input.adminRecords) ? input.adminRecords : [];
  const userDoc = input.userDoc || null;
  const accountStatus = normalizeAccountStatus(userDoc?.accountStatus);

  let targetRole: CanonicalRole = 'REGISTERED_USER';
  let targetAdminStatus: AdminClaimStatus = 'INACTIVE';
  let targetAccountStatus: AccountClaimStatus = accountStatus;
  let reason = 'Standard movement member';

  const hasActiveTopAdminDoc =
    adminRecords.some(
      (r) => isRecordActiveAdmin(r) && String(r.role || '').toUpperCase().trim() === 'TOP_ADMIN'
    ) ||
    (String(userDoc?.role || '').toUpperCase().trim() === 'TOP_ADMIN' &&
      accountStatus === 'ACTIVE' &&
      String(userDoc?.adminStatus || '').toUpperCase().trim() !== 'INACTIVE');

  if (isBootstrapTopAdmin(uid, cleanEmail) || hasActiveTopAdminDoc) {
    targetRole = 'TOP_ADMIN';
    targetAdminStatus = 'ACTIVE';
    targetAccountStatus = 'ACTIVE';
    reason = isBootstrapTopAdmin(uid, cleanEmail)
      ? 'Bootstrap Top Admin identity'
      : 'Active TOP_ADMIN record in Firestore';
  } else {
    const anyInactiveAdminDoc = adminRecords.some((r) => isRecordInactiveAdmin(r));
    const hasActiveAdminDoc = adminRecords.some(
      (r) =>
        isRecordActiveAdmin(r) &&
        ['ADMIN', 'TOP_ADMIN'].includes(String(r.role || 'ADMIN').toUpperCase().trim())
    );
    const userIsAdmin =
      String(userDoc?.role || '').toUpperCase().trim() === 'ADMIN' &&
      String(userDoc?.adminStatus || '').toUpperCase().trim() !== 'INACTIVE';

    const explicitlyDeactivated =
      accountStatus !== 'ACTIVE' ||
      String(userDoc?.adminStatus || '').toUpperCase().trim() === 'INACTIVE' ||
      (anyInactiveAdminDoc && !hasActiveAdminDoc);

    if (!explicitlyDeactivated && (hasActiveAdminDoc || userIsAdmin)) {
      targetRole = 'ADMIN';
      targetAdminStatus = 'ACTIVE';
      reason = hasActiveAdminDoc
        ? 'Active /admins record'
        : 'Active ADMIN role in /users';
    } else if (explicitlyDeactivated) {
      targetRole = 'REGISTERED_USER';
      targetAdminStatus = 'INACTIVE';
      reason = 'Revoked / inactive / suspended admin status';
    } else {
      targetRole = 'REGISTERED_USER';
      targetAdminStatus = 'INACTIVE';
      reason = 'No active admin clearance';
    }
  }

  // Merge cleanly without overwriting non-RBAC custom claims
  const nextClaims: Record<string, unknown> = {
    ...existingClaims,
    role: targetRole,
    adminStatus: targetAdminStatus,
    accountStatus: targetAccountStatus,
    claimsVersion: CUSTOM_CLAIMS_VERSION,
  };

  // Remove legacy boolean `admin` claim if present to prevent claim drift/bloat
  if ('admin' in nextClaims) {
    delete nextClaims.admin;
  }

  const changed =
    prevRoleRaw !== targetRole ||
    prevAdminStatus !== targetAdminStatus ||
    prevAccountStatus !== targetAccountStatus ||
    prevVersion !== CUSTOM_CLAIMS_VERSION ||
    'admin' in existingClaims;

  const hadElevatedClaim = prevRoleRaw === 'ADMIN' || prevRoleRaw === 'TOP_ADMIN';
  const downgradedOrBlocked =
    (hadElevatedClaim && targetRole === 'REGISTERED_USER') ||
    (hadElevatedClaim && targetAdminStatus === 'INACTIVE') ||
    targetAccountStatus === 'SUSPENDED' ||
    targetAccountStatus === 'INACTIVE';

  // Ensure serialized custom claims stay safely inside Firebase Auth's 1,000-byte limit
  const serializedLength = Buffer.byteLength(JSON.stringify(nextClaims), 'utf8');
  if (serializedLength > MAX_CUSTOM_CLAIMS_BYTES) {
    throw new Error(
      `Custom claims payload for ${uid} (${serializedLength} bytes) exceeds Firebase 1000-byte limit.`
    );
  }

  return {
    uid,
    email: cleanEmail,
    targetRole,
    targetAdminStatus,
    targetAccountStatus,
    nextClaims,
    changed,
    shouldRevokeTokens: changed && downgradedOrBlocked,
    reason,
  };
}

export interface SyncUserClaimOutcome {
  foundAuthUser: boolean;
  uid?: string;
  email?: string;
  role?: CanonicalRole;
  changed: boolean;
  revokedTokens: boolean;
  reason: string;
}

/**
 * Resolves a single user's Firebase Auth account and synchronizes their Custom Claims
 * from the authoritative `/admins` and `/users` collections in the named Firestore database.
 */
export async function syncUserCustomClaimFromDatabase(options: {
  auth: Auth;
  db: Firestore;
  uid?: string | null;
  email?: string | null;
  dryRun?: boolean;
}): Promise<SyncUserClaimOutcome> {
  const { auth, db, dryRun = false } = options;
  const rawUid = options.uid?.trim() || '';
  const rawEmail = normalizeEmail(options.email);

  let userRecord: UserRecord | null = null;
  if (rawUid && !rawUid.includes('@') && !rawUid.includes('/')) {
    try {
      userRecord = await auth.getUser(rawUid);
    } catch (err: any) {
      if (err?.code !== 'auth/user-not-found') {
        throw err;
      }
    }
  }

  const lookupEmail = normalizeEmail(userRecord?.email || rawEmail);
  if (!userRecord && lookupEmail) {
    try {
      userRecord = await auth.getUserByEmail(lookupEmail);
    } catch (err: any) {
      if (err?.code !== 'auth/user-not-found') {
        throw err;
      }
    }
  }

  if (!userRecord) {
    return {
      foundAuthUser: false,
      ...(rawEmail ? { email: rawEmail } : {}),
      changed: false,
      revokedTokens: false,
      reason: 'User has not registered a Firebase Auth account yet.',
    };
  }

  const uid = userRecord.uid;
  const cleanEmail = normalizeEmail(userRecord.email || rawEmail);

  const [userSnap, adminUidSnap, adminEmailSnap] = await Promise.all([
    db.collection('users').doc(uid).get(),
    db.collection('admins').doc(uid).get(),
    cleanEmail && cleanEmail !== uid && !cleanEmail.includes('/')
      ? db.collection('admins').doc(cleanEmail).get()
      : Promise.resolve(null),
  ]);

  const adminRecords: AdminDocInput[] = [];
  if (adminUidSnap.exists) {
    adminRecords.push({ id: adminUidSnap.id, ...(adminUidSnap.data() as AdminDocInput) });
  }
  if (adminEmailSnap && adminEmailSnap.exists) {
    adminRecords.push({ id: adminEmailSnap.id, ...(adminEmailSnap.data() as AdminDocInput) });
  }

  const userDoc = userSnap.exists
    ? ({ id: userSnap.id, ...(userSnap.data() as UserDocInput) } as UserDocInput)
    : null;

  const plan = resolveTargetCustomClaimsForAccount({
    uid,
    email: cleanEmail,
    existingClaims: (userRecord.customClaims || {}) as Record<string, unknown>,
    adminRecords,
    userDoc,
  });

  if (!plan.changed || dryRun) {
    return {
      foundAuthUser: true,
      uid,
      email: cleanEmail,
      role: plan.targetRole,
      changed: plan.changed,
      revokedTokens: false,
      reason: plan.reason,
    };
  }

  await auth.setCustomUserClaims(uid, plan.nextClaims);
  let revokedTokens = false;
  if (plan.shouldRevokeTokens) {
    await auth.revokeRefreshTokens(uid);
    revokedTokens = true;
  }

  return {
    foundAuthUser: true,
    uid,
    email: cleanEmail,
    role: plan.targetRole,
    changed: true,
    revokedTokens,
    reason: plan.reason,
  };
}
