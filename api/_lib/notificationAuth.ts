import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DecodedIdToken } from 'firebase-admin/auth';
import type { Firestore } from 'firebase-admin/firestore';
import {
  getAdminAuth,
  getAdminFirestore,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
} from './firebaseAdmin.js';

export type AppRole = 'TOP_ADMIN' | 'ADMIN' | 'REGISTERED_USER';
export type AccountStatus = 'ACTIVE' | 'INACTIVE' | 'SUSPENDED';

export const DESIGNATED_TOP_ADMIN_UID = 'Bo6cQS55HedBDEADJtcdTyaHqNa2';
export const DESIGNATED_TOP_ADMIN_EMAILS = new Set<string>([
  'enochalay8@gmail.com',
  'enochalayande8@gmail.com',
]);

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const EXPIRING_SOON_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_COMMUNITY_POST_AGE_MS = 30 * 60 * 1000;

export interface ApiRequest extends IncomingMessage {
  body?: unknown;
  query?: Record<string, string | string[] | undefined>;
}

export interface ApiResponse extends ServerResponse {
  status?: (code: number) => ApiResponse;
  json?: (data: unknown) => void;
}

export interface AuthenticatedCaller {
  uid: string;
  email: string;
  fullName: string;
  role: AppRole;
  isTopAdmin: boolean;
  isAdmin: boolean;
  accountStatus: AccountStatus;
  tokenClaimsRole?: string;
}

export class HttpAuthError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function sendJson(res: ApiResponse, statusCode: number, payload: Record<string, unknown>): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

export function allowMethods(
  req: ApiRequest,
  res: ApiResponse,
  allowed: Array<'GET' | 'POST' | 'PUT' | 'DELETE' | 'OPTIONS'>
): boolean {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Allow', allowed.join(', '));
    res.end();
    return false;
  }
  if (!allowed.includes(method as any)) {
    res.setHeader('Allow', allowed.join(', '));
    sendJson(res, 405, { error: `Method ${method} not allowed.` });
    return false;
  }
  return true;
}

export function getQueryParam(req: ApiRequest, key: string): string | undefined {
  const fromQueryObj = req.query?.[key];
  if (typeof fromQueryObj === 'string') return fromQueryObj;
  if (Array.isArray(fromQueryObj) && fromQueryObj.length > 0) return fromQueryObj[0];

  if (!req.url) return undefined;
  try {
    const parsed = new URL(req.url, 'http://localhost');
    const val = parsed.searchParams.get(key);
    return val === null ? undefined : val;
  } catch {
    return undefined;
  }
}

export async function readJsonBody<T = Record<string, unknown>>(
  req: ApiRequest,
  maxBytes = 64 * 1024
): Promise<T> {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      if (Array.isArray(req.body)) {
        throw new HttpAuthError(400, 'Request body must be a JSON object.');
      }
      return req.body as T;
    }
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
        throw new HttpAuthError(413, 'Request payload exceeds allowed size limit.');
      }
      try {
        return (req.body.trim() ? JSON.parse(req.body) : {}) as T;
      } catch {
        throw new HttpAuthError(400, 'Invalid JSON request body.');
      }
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        reject(new HttpAuthError(413, 'Request payload exceeds allowed size limit.'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve());
    req.on('error', (err) => reject(err));
  });

  if (chunks.length === 0) {
    return {} as T;
  }

  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  if (!rawText) {
    return {} as T;
  }

  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpAuthError(400, 'Request body must be a JSON object.');
    }
    return parsed as T;
  } catch (err) {
    if (err instanceof HttpAuthError) throw err;
    throw new HttpAuthError(400, 'Invalid JSON request body.');
  }
}

export function isValidDocId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 128 &&
    /^[a-zA-Z0-9_-]+$/.test(id)
  );
}

export function isValidFcmToken(token: unknown): token is string {
  if (typeof token !== 'string') return false;
  const trimmed = token.trim();
  if (trimmed.length < 20 || trimmed.length > 2048) return false;
  return !/\s/.test(trimmed);
}

export function buildPushTokenDocId(userId: string, token: string): string {
  const safeUser = userId.replace(/[^a-zA-Z0-9_-]/g, '');
  const suffix = token.slice(-24).replace(/[^a-zA-Z0-9_-]/g, '');
  return `${safeUser}_${suffix}`;
}

export function isDesignatedTopAdminIdentity(uid?: string | null, email?: string | null): boolean {
  if (uid && uid.trim() === DESIGNATED_TOP_ADMIN_UID) {
    return true;
  }
  if (!email) return false;
  const cleanEmail = email.toLowerCase().trim();
  return DESIGNATED_TOP_ADMIN_EMAILS.has(cleanEmail);
}

function extractBearerToken(req: ApiRequest): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  if (!token || token.startsWith('agm_token_')) {
    return null;
  }
  return token;
}

async function lookupRoleAndStatusInFirestore(
  db: Firestore,
  uid: string,
  cleanEmail: string,
  decoded: DecodedIdToken
): Promise<{
  role: AppRole;
  accountStatus: AccountStatus;
  fullName: string;
}> {
  const userRef = db.collection('users').doc(uid);
  const adminByUidRef = db.collection('admins').doc(uid);
  const adminByEmailRef =
    cleanEmail && cleanEmail !== uid && !cleanEmail.includes('/')
      ? db.collection('admins').doc(cleanEmail)
      : null;

  const [userSnap, adminUidSnap, adminEmailSnap] = await Promise.all([
    userRef.get(),
    adminByUidRef.get(),
    adminByEmailRef ? adminByEmailRef.get() : Promise.resolve(null),
  ]);

  const userData = userSnap.exists ? (userSnap.data() as Record<string, any>) : null;
  const adminUidData = adminUidSnap.exists ? (adminUidSnap.data() as Record<string, any>) : null;
  const adminEmailData =
    adminEmailSnap && adminEmailSnap.exists
      ? (adminEmailSnap.data() as Record<string, any>)
      : null;

  const accountStatusRaw = String(userData?.accountStatus || 'ACTIVE').toUpperCase();
  const accountStatus: AccountStatus =
    accountStatusRaw === 'SUSPENDED'
      ? 'SUSPENDED'
      : accountStatusRaw === 'INACTIVE'
      ? 'INACTIVE'
      : 'ACTIVE';

  const fullName =
    String(
      userData?.fullName ||
        adminUidData?.name ||
        adminEmailData?.name ||
        decoded.name ||
        (cleanEmail ? cleanEmail.split('@')[0] : 'Movement Member')
    ).trim() || 'Movement Member';

  const claimsRole = typeof decoded.role === 'string' ? decoded.role.toUpperCase() : undefined;

  const hasTopAdminDoc =
    (adminUidData?.role === 'TOP_ADMIN' && adminUidData?.status === 'ACTIVE') ||
    (adminEmailData?.role === 'TOP_ADMIN' && adminEmailData?.status === 'ACTIVE') ||
    userData?.role === 'TOP_ADMIN';

  if (
    isDesignatedTopAdminIdentity(uid, cleanEmail) ||
    claimsRole === 'TOP_ADMIN' ||
    hasTopAdminDoc
  ) {
    return {
      role: 'TOP_ADMIN',
      accountStatus: 'ACTIVE',
      fullName,
    };
  }

  // Mirror AuthContext.tsx & firestore.rules: explicit INACTIVE status revokes ADMIN clearance
  const explicitlyInactiveAdmin =
    accountStatus !== 'ACTIVE' ||
    userData?.adminStatus === 'INACTIVE' ||
    adminUidData?.status === 'INACTIVE' ||
    adminEmailData?.status === 'INACTIVE';

  if (explicitlyInactiveAdmin) {
    return {
      role: 'REGISTERED_USER',
      accountStatus,
      fullName,
    };
  }

  const hasActiveAdminDoc =
    adminUidData?.status === 'ACTIVE' ||
    adminEmailData?.status === 'ACTIVE' ||
    userData?.role === 'ADMIN' ||
    claimsRole === 'ADMIN';

  if (hasActiveAdminDoc) {
    return {
      role: 'ADMIN',
      accountStatus,
      fullName,
    };
  }

  return {
    role: 'REGISTERED_USER',
    accountStatus,
    fullName,
  };
}

export async function authenticateRequest(req: ApiRequest): Promise<AuthenticatedCaller> {
  const token = extractBearerToken(req);
  if (!token) {
    throw new HttpAuthError(401, 'Valid Firebase authentication token required.');
  }

  const adminAuth = getAdminAuth();
  if (!adminAuth) {
    throw new HttpAuthError(503, 'Authentication service is temporarily unavailable.');
  }

  let decoded: DecodedIdToken;
  try {
    decoded = await adminAuth.verifyIdToken(token);
  } catch (err) {
    console.warn('[NotificationAuth] Token verification failed:', sanitizeServerErrorReason(err));
    throw new HttpAuthError(401, 'Session expired or invalid Firebase authentication token.');
  }

  if (!decoded?.uid || !isValidDocId(decoded.uid)) {
    throw new HttpAuthError(401, 'Authenticated user identity is missing or invalid.');
  }

  const cleanEmail = String(decoded.email || '').toLowerCase().trim();
  const claimsRole = typeof decoded.role === 'string' ? decoded.role.toUpperCase() : undefined;
  const claimsAccountStatusRaw =
    typeof decoded.accountStatus === 'string' ? decoded.accountStatus.toUpperCase().trim() : '';
  const claimsAdminStatusRaw =
    typeof decoded.adminStatus === 'string' ? decoded.adminStatus.toUpperCase().trim() : '';
  const hasSyncedClaims =
    typeof decoded.claimsVersion === 'number' &&
    decoded.claimsVersion >= 1 &&
    (claimsRole === 'TOP_ADMIN' || claimsRole === 'ADMIN' || claimsRole === 'REGISTERED_USER');

  const claimAccountStatus: AccountStatus =
    claimsAccountStatusRaw === 'SUSPENDED'
      ? 'SUSPENDED'
      : claimsAccountStatusRaw === 'INACTIVE'
      ? 'INACTIVE'
      : 'ACTIVE';

  let role: AppRole =
    isDesignatedTopAdminIdentity(decoded.uid, cleanEmail) || claimsRole === 'TOP_ADMIN'
      ? 'TOP_ADMIN'
      : claimsRole === 'ADMIN' && claimsAdminStatusRaw !== 'INACTIVE' && claimAccountStatus === 'ACTIVE'
      ? 'ADMIN'
      : 'REGISTERED_USER';
  let accountStatus: AccountStatus = role === 'TOP_ADMIN' ? 'ACTIVE' : claimAccountStatus;
  let fullName =
    String(decoded.name || (cleanEmail ? cleanEmail.split('@')[0] : 'Movement Member')).trim() ||
    'Movement Member';

  if (!hasSyncedClaims) {
    const db = getAdminFirestore();
    if (db && hasServiceAccountCredentials()) {
      try {
        const resolved = await lookupRoleAndStatusInFirestore(db, decoded.uid, cleanEmail, decoded);
        role = resolved.role;
        accountStatus = resolved.accountStatus;
        fullName = resolved.fullName;
      } catch (err) {
        console.warn(
          '[NotificationAuth] Firestore role lookup failed:',
          sanitizeServerErrorReason(err)
        );
        throw new HttpAuthError(503, 'Unable to verify user authorization against database.');
      }
    }
  }

  if (accountStatus === 'SUSPENDED' && role !== 'TOP_ADMIN') {
    throw new HttpAuthError(403, 'This account is suspended and cannot perform this action.');
  }

  return {
    uid: decoded.uid,
    email: cleanEmail,
    fullName,
    role,
    isTopAdmin: role === 'TOP_ADMIN',
    isAdmin: role === 'TOP_ADMIN' || role === 'ADMIN',
    accountStatus,
    ...(claimsRole ? { tokenClaimsRole: claimsRole } : {}),
  };
}

export function isActiveAdminCaller(caller: AuthenticatedCaller): boolean {
  return caller.isTopAdmin || (caller.role === 'ADMIN' && caller.accountStatus === 'ACTIVE');
}

export function isTopAdminCaller(caller: AuthenticatedCaller): boolean {
  return caller.isTopAdmin;
}

export async function isTargetUserActiveAdmin(db: Firestore, targetUserId: string): Promise<boolean> {
  if (!isValidDocId(targetUserId)) return false;
  if (targetUserId === DESIGNATED_TOP_ADMIN_UID) return true;

  const [adminSnap, userSnap] = await Promise.all([
    db.collection('admins').doc(targetUserId).get(),
    db.collection('users').doc(targetUserId).get(),
  ]);

  if (adminSnap.exists) {
    const a = adminSnap.data() as Record<string, any>;
    if (a?.status === 'ACTIVE' && (a?.role === 'ADMIN' || a?.role === 'TOP_ADMIN')) {
      return true;
    }
  }

  if (userSnap.exists) {
    const u = userSnap.data() as Record<string, any>;
    if (u?.role === 'TOP_ADMIN') return true;
    if (
      u?.role === 'ADMIN' &&
      u?.adminStatus !== 'INACTIVE' &&
      u?.accountStatus !== 'INACTIVE' &&
      u?.accountStatus !== 'SUSPENDED'
    ) {
      return true;
    }
  }

  return false;
}

export interface VerifiedDispatchNotification {
  id: string;
  userId: string;
  title: string;
  message: string;
  type: string;
  linkTab: string;
  eventKey: string;
  metadata?: Record<string, any>;
}

const ADMIN_ONLY_NOTIFICATION_TYPES = new Set<string>([
  'NEW_CHALLENGE',
  'CHALLENGE_RENEWED',
  'ACTION_APPROVED',
  'ACTION_REJECTED',
  'ADMIN_OVERRIDE',
  'POINTS_RESTORED',
  'POINTS_DEDUCTED',
  'BADGE_UNLOCKED',
  'SYSTEM_ANNOUNCEMENT',
  'ADMIN_ALERT',
]);

const KNOWN_NOTIFICATION_TYPES = new Set<string>([
  'ACTION_SUBMITTED',
  'ACTION_APPROVED',
  'ACTION_REJECTED',
  'POINTS_AWARDED',
  'POINTS_DEDUCTED',
  'POINTS_RESTORED',
  'BADGE_UNLOCKED',
  'COMMUNITY_POST',
  'COMMUNITY_COMMENT',
  'COMMUNITY_REPLY',
  'COMMUNITY_REACTION',
  'ACHIEVEMENT_SHARED',
  'NEW_CHALLENGE',
  'CHALLENGE_EXPIRING_SOON',
  'CHALLENGE_EXPIRED',
  'CHALLENGE_RENEWED',
  'CHALLENGE_COMPLETED',
  'CHALLENGE_MILESTONE',
  'MEMBERSHIP_COMPLETED',
  'TERMS_UPDATED',
  'PEER_REVIEW_ASSIGNED',
  'PEER_REVIEW_OBLIGATION',
  'PEER_REVIEW_REMINDER',
  'ADMIN_OVERRIDE',
  'ADMIN_ALERT',
  'SYSTEM_ANNOUNCEMENT',
]);

function extractSubmissionId(notifDoc: Record<string, any>): string | null {
  const metaSubId = notifDoc?.metadata?.submissionId;
  if (isValidDocId(metaSubId)) return metaSubId;

  const eventKey = String(notifDoc?.eventKey || '');
  const selfMatch = eventKey.match(/^sub_self_([a-zA-Z0-9_-]+)$/);
  if (selfMatch && isValidDocId(selfMatch[1])) return selfMatch[1];

  const adminMatch = eventKey.match(/^sub_admin_.+?_(sub_[a-zA-Z0-9_-]+)$/);
  if (adminMatch && isValidDocId(adminMatch[1])) return adminMatch[1];

  const docId = String(notifDoc?.id || '');
  const idMatch = docId.match(/^notif_.+?_sub_(sub_[a-zA-Z0-9_-]+)$/);
  if (idMatch && isValidDocId(idMatch[1])) return idMatch[1];

  return null;
}

function extractChallengeId(notifDoc: Record<string, any>): string | null {
  const metaChallengeId = notifDoc?.metadata?.challengeId;
  if (isValidDocId(metaChallengeId)) return metaChallengeId;

  const docId = String(notifDoc?.id || '');
  const relMatch = docId.match(/^notif_[a-zA-Z0-9-]+_rel_([a-zA-Z0-9-]+?)_\d+_\d+$/);
  if (relMatch && isValidDocId(relMatch[1])) return relMatch[1];

  return null;
}

function parseTimestampMs(raw?: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Verifies that a push notification request corresponds to a real, stored notification
 * in the named Firestore database and that the caller is authorized for that event.
 */
export async function verifyPushDispatchAuthorization(
  db: Firestore,
  caller: AuthenticatedCaller,
  notificationId: string
): Promise<VerifiedDispatchNotification> {
  if (!isValidDocId(notificationId)) {
    throw new HttpAuthError(400, 'A valid notification ID is required for push dispatch.');
  }

  const notifSnap = await db.collection('notifications').doc(notificationId).get();
  if (!notifSnap.exists) {
    throw new HttpAuthError(404, 'Referenced notification record was not found.');
  }

  const data = notifSnap.data() as Record<string, any>;
  const targetUserId = String(data?.userId || '').trim();
  const title = String(data?.title || '').trim();
  const message = String(data?.message || '').trim();
  const type = String(data?.type || '').trim();
  const linkTab = String(data?.linkTab || 'home').trim() || 'home';
  const eventKey = String(data?.eventKey || notifSnap.id).trim();
  const metadata =
    data?.metadata && typeof data.metadata === 'object'
      ? (data.metadata as Record<string, any>)
      : undefined;

  if (!targetUserId || (targetUserId !== 'ALL' && !isValidDocId(targetUserId))) {
    throw new HttpAuthError(400, 'Notification target recipient is invalid.');
  }
  if (!title || title.length > 200 || !message || message.length > 1000) {
    throw new HttpAuthError(400, 'Notification title or message fails validation constraints.');
  }
  if (!type || !KNOWN_NOTIFICATION_TYPES.has(type)) {
    throw new HttpAuthError(400, 'Unsupported notification event type.');
  }

  const callerIsAdmin = isActiveAdminCaller(caller);

  // 1. Authorized Active Admins & Top Admin: verify referenced entity existence when metadata specifies one.
  if (callerIsAdmin) {
    const challengeId = extractChallengeId({ id: notifSnap.id, ...data });
    if (
      (type === 'NEW_CHALLENGE' ||
        type === 'CHALLENGE_RENEWED' ||
        type === 'CHALLENGE_EXPIRED' ||
        type === 'CHALLENGE_EXPIRING_SOON') &&
      challengeId
    ) {
      const chSnap = await db.collection('challenges').doc(challengeId).get();
      if (!chSnap.exists) {
        throw new HttpAuthError(404, 'Referenced challenge record was not found.');
      }
    }

    const submissionId = extractSubmissionId({ id: notifSnap.id, ...data });
    if (
      (type === 'ACTION_APPROVED' ||
        type === 'ACTION_REJECTED' ||
        type === 'ADMIN_OVERRIDE' ||
        type === 'POINTS_RESTORED' ||
        type === 'POINTS_DEDUCTED') &&
      submissionId
    ) {
      const subSnap = await db.collection('submissions').doc(submissionId).get();
      if (!subSnap.exists) {
        throw new HttpAuthError(404, 'Referenced submission record was not found.');
      }
      if (targetUserId !== 'ALL' && subSnap.data()?.userId !== targetUserId) {
        throw new HttpAuthError(403, 'Notification recipient does not match submission owner.');
      }
    }

    return {
      id: notifSnap.id,
      userId: targetUserId,
      title,
      message,
      type,
      linkTab,
      eventKey,
      metadata,
    };
  }

  // 2. Non-Admin Callers: strictly disallow admin-only broadcasts and administrative decisions
  // (with an explicit verified exception for a peer reviewer finalizing a PERSONAL submission)
  if (ADMIN_ONLY_NOTIFICATION_TYPES.has(type)) {
    if (type === 'ACTION_REJECTED') {
      const submissionId = extractSubmissionId({ id: notifSnap.id, ...data });
      if (submissionId) {
        const subSnap = await db.collection('submissions').doc(submissionId).get();
        if (subSnap.exists) {
          const sub = subSnap.data() as Record<string, any>;
          const isPersonalSub =
            sub.submissionCategory === 'PERSONAL' ||
            (!sub.challengeId && sub.submissionCategory !== 'CHALLENGE');
          if (
            isPersonalSub &&
            sub.userId === targetUserId &&
            targetUserId !== caller.uid &&
            Number(sub.peerReviewCompletedCount || 0) >= 1
          ) {
            const voteSnap = await db
              .collection('peerReviews')
              .doc(`${submissionId}_${caller.uid}`)
              .get();
            if (voteSnap.exists) {
              return { id: notifSnap.id, userId: targetUserId, title, message, type, linkTab, eventKey, metadata };
            }
          }
        }
      }
    }

    throw new HttpAuthError(
      403,
      'Forbidden. Only active administrators can dispatch this notification type.'
    );
  }

  // 3. Member-triggered broadcast workflows (strictly verified against Firestore state)
  if (targetUserId === 'ALL') {
    if (type === 'COMMUNITY_POST') {
      const postId = metadata?.postId;
      if (!isValidDocId(postId)) {
        throw new HttpAuthError(400, 'Community post reference is required.');
      }
      const postSnap = await db.collection('communityPosts').doc(postId).get();
      if (!postSnap.exists) {
        throw new HttpAuthError(404, 'Referenced community post was not found.');
      }
      const postData = postSnap.data() as Record<string, any>;
      if (postData.userId !== caller.uid) {
        throw new HttpAuthError(403, 'Forbidden. You can only dispatch alerts for your own post.');
      }
      const postCreatedMs = parseTimestampMs(postData.createdAt);
      if (postCreatedMs !== null && Date.now() - postCreatedMs > MAX_COMMUNITY_POST_AGE_MS) {
        throw new HttpAuthError(403, 'Community post push window has expired.');
      }
      return { id: notifSnap.id, userId: targetUserId, title, message, type, linkTab, eventKey, metadata };
    }

    if (type === 'CHALLENGE_EXPIRED' || type === 'CHALLENGE_EXPIRING_SOON') {
      const challengeId = extractChallengeId({ id: notifSnap.id, ...data });
      if (!challengeId) {
        throw new HttpAuthError(400, 'Challenge reference is required.');
      }
      const chSnap = await db.collection('challenges').doc(challengeId).get();
      if (!chSnap.exists) {
        throw new HttpAuthError(404, 'Referenced challenge was not found.');
      }
      const ch = chSnap.data() as Record<string, any>;
      if (ch.status === 'INACTIVE') {
        throw new HttpAuthError(403, 'Inactive challenges do not dispatch lifecycle alerts.');
      }
      const startMs =
        (typeof ch.startAtMs === 'number' && Number.isFinite(ch.startAtMs) ? ch.startAtMs : null) ??
        parseTimestampMs(ch.startDate) ??
        parseTimestampMs(ch.createdAt) ??
        Date.now();
      const isMaster =
        ch.isMasterChallenge === true ||
        ch.challengeType === 'MASTER' ||
        ch.challengeType === 'MASTER_CHILD' ||
        Boolean(ch.parentMasterChallengeId);
      const customEndMs =
        (typeof ch.endAtMs === 'number' && Number.isFinite(ch.endAtMs) ? ch.endAtMs : null) ??
        parseTimestampMs(ch.endDate);
      const effectiveEndMs =
        isMaster && customEndMs !== null && customEndMs > startMs ? customEndMs : startMs + SEVEN_DAYS_MS;
      const nowMs = Date.now();

      if (type === 'CHALLENGE_EXPIRED') {
        const isActuallyExpired = ch.status === 'COMPLETED' || nowMs >= effectiveEndMs;
        if (!isActuallyExpired) {
          throw new HttpAuthError(403, 'Challenge has not expired yet.');
        }
      } else {
        const remainingMs = effectiveEndMs - nowMs;
        const isActuallyExpiringSoon =
          ch.status === 'ACTIVE' &&
          nowMs >= startMs &&
          remainingMs > 0 &&
          remainingMs <= EXPIRING_SOON_WINDOW_MS;
        if (!isActuallyExpiringSoon) {
          throw new HttpAuthError(403, 'Challenge is not inside the 24-hour expiring window.');
        }
      }

      return { id: notifSnap.id, userId: targetUserId, title, message, type, linkTab, eventKey, metadata };
    }

    throw new HttpAuthError(403, 'Forbidden. Unauthorized community-wide push broadcast.');
  }

  // 4. Member-triggered targeted workflows
  if (type === 'ACTION_SUBMITTED') {
    const submissionId = extractSubmissionId({ id: notifSnap.id, ...data });
    if (!submissionId) {
      throw new HttpAuthError(400, 'Submission reference is required for action notification.');
    }
    const subSnap = await db.collection('submissions').doc(submissionId).get();
    if (!subSnap.exists) {
      throw new HttpAuthError(404, 'Referenced submission was not found.');
    }
    const sub = subSnap.data() as Record<string, any>;
    if (sub.userId !== caller.uid) {
      throw new HttpAuthError(403, 'Forbidden. Submission does not belong to caller.');
    }
    if (targetUserId !== caller.uid) {
      const recipientIsAdmin = await isTargetUserActiveAdmin(db, targetUserId);
      if (!recipientIsAdmin) {
        throw new HttpAuthError(403, 'Forbidden. Target recipient must be an active administrator.');
      }
    }
    return { id: notifSnap.id, userId: targetUserId, title, message, type, linkTab, eventKey, metadata };
  }

  if (type === 'PEER_REVIEW_OBLIGATION' || type === 'PEER_REVIEW_ASSIGNED') {
    const submissionId = extractSubmissionId({ id: notifSnap.id, ...data });
    if (!submissionId) {
      throw new HttpAuthError(400, 'Submission reference is required for peer review notification.');
    }
    const subSnap = await db.collection('submissions').doc(submissionId).get();
    if (!subSnap.exists) {
      throw new HttpAuthError(404, 'Referenced submission was not found.');
    }
    const sub = subSnap.data() as Record<string, any>;
    if (!sub.peerReviewEnabled) {
      throw new HttpAuthError(403, 'Peer review is not enabled for this submission.');
    }

    if (targetUserId === caller.uid && sub.userId === caller.uid) {
      return { id: notifSnap.id, userId: targetUserId, title, message, type, linkTab, eventKey, metadata };
    }

    // Peer reviewer notifying submitter after reaching >= 4 reviews
    if (sub.userId === targetUserId && targetUserId !== caller.uid) {
      const voteSnap = await db
        .collection('peerReviews')
        .doc(`${submissionId}_${caller.uid}`)
        .get();
      if (!voteSnap.exists || Number(sub.peerReviewCompletedCount || 0) < 4) {
        throw new HttpAuthError(403, 'Peer review state does not authorize this notification.');
      }
      return { id: notifSnap.id, userId: targetUserId, title, message, type, linkTab, eventKey, metadata };
    }

    throw new HttpAuthError(403, 'Forbidden. Invalid peer review notification recipient.');
  }

  if (type === 'POINTS_AWARDED') {
    const submissionId = extractSubmissionId({ id: notifSnap.id, ...data });
    if (submissionId) {
      const subSnap = await db.collection('submissions').doc(submissionId).get();
      if (!subSnap.exists) {
        throw new HttpAuthError(404, 'Referenced submission was not found.');
      }
      const sub = subSnap.data() as Record<string, any>;
      const isPersonalSub =
        sub.submissionCategory === 'PERSONAL' ||
        (!sub.challengeId && sub.submissionCategory !== 'CHALLENGE');
      const peerActive = isPersonalSub || Boolean(sub.peerReviewEnabled);
      if (sub.userId !== targetUserId || !peerActive) {
        throw new HttpAuthError(403, 'Submission state does not authorize points notification.');
      }
      const minRequiredVotes = isPersonalSub ? 1 : 4;
      if (targetUserId !== caller.uid) {
        const voteSnap = await db
          .collection('peerReviews')
          .doc(`${submissionId}_${caller.uid}`)
          .get();
        if (!voteSnap.exists || Number(sub.peerReviewCompletedCount || 0) < minRequiredVotes) {
          throw new HttpAuthError(403, 'Caller is not an eligible peer reviewer for this submission.');
        }
      } else if (Number(sub.creditedPoints || 0) <= 0 && sub.pointsEntitlementStatus !== 'CREDITED') {
        throw new HttpAuthError(403, 'Submission points are not credited.');
      }
      return { id: notifSnap.id, userId: targetUserId, title, message, type, linkTab, eventKey, metadata };
    }

    // Reviewer unlocking their own held challenge points after completing >= 5 peer reviews
    if (targetUserId === caller.uid) {
      const challengeId = extractChallengeId({ id: notifSnap.id, ...data });
      if (!challengeId) {
        throw new HttpAuthError(400, 'Challenge or submission reference required.');
      }
      const votesSnap = await db
        .collection('peerReviews')
        .where('challengeId', '==', challengeId)
        .where('reviewerId', '==', caller.uid)
        .limit(5)
        .get();
      if (votesSnap.size < 5) {
        throw new HttpAuthError(403, 'Reviewer obligation (5 reviews) has not been reached.');
      }
      return { id: notifSnap.id, userId: targetUserId, title, message, type, linkTab, eventKey, metadata };
    }

    throw new HttpAuthError(403, 'Forbidden. Unauthorized points notification.');
  }

  if (
    type === 'COMMUNITY_COMMENT' ||
    type === 'COMMUNITY_REPLY' ||
    type === 'COMMUNITY_REACTION'
  ) {
    const postId = metadata?.postId;
    if (!isValidDocId(postId) || targetUserId === caller.uid) {
      throw new HttpAuthError(403, 'Invalid community interaction notification target.');
    }
    const postSnap = await db.collection('communityPosts').doc(postId).get();
    if (!postSnap.exists) {
      throw new HttpAuthError(404, 'Referenced community post was not found.');
    }
    if (type === 'COMMUNITY_COMMENT' || type === 'COMMUNITY_REPLY') {
      const commentId = metadata?.commentId;
      if (!isValidDocId(commentId)) {
        throw new HttpAuthError(400, 'Comment reference is required.');
      }
      const commentSnap = await db
        .collection('communityPosts')
        .doc(postId)
        .collection('comments')
        .doc(commentId)
        .get();
      if (!commentSnap.exists || commentSnap.data()?.authorId !== caller.uid) {
        throw new HttpAuthError(403, 'Caller did not author the referenced comment.');
      }
    }
    return { id: notifSnap.id, userId: targetUserId, title, message, type, linkTab, eventKey, metadata };
  }

  if (
    (type === 'MEMBERSHIP_COMPLETED' ||
      type === 'TERMS_UPDATED' ||
      type === 'ACHIEVEMENT_SHARED' ||
      type === 'CHALLENGE_COMPLETED' ||
      type === 'CHALLENGE_MILESTONE') &&
    targetUserId === caller.uid
  ) {
    return { id: notifSnap.id, userId: targetUserId, title, message, type, linkTab, eventKey, metadata };
  }

  throw new HttpAuthError(403, 'Forbidden. Caller is not authorized to dispatch this notification.');
}
