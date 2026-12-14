import process from 'node:process';
import {
  checkServerFcmPermissionAsync,
  getAdminAuth,
  getAdminFirestore,
  getAdminRuntimeSummary,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
} from '../_lib/firebaseAdmin.js';
import { syncUserCustomClaimFromDatabase } from '../_lib/customClaims.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  HttpAuthError,
  isActiveAdminCaller,
  isTopAdminCaller,
  readJsonBody,
  sendJson,
} from '../_lib/notificationAuth.js';
import {
  recoverUserAccountRecords,
  type AuthUserEvidence,
} from '../_lib/userRecovery.js';

export async function buildSystemHealthPayload(options: {
  role: 'ADMIN' | 'TOP_ADMIN';
  localFallbackMode?: boolean;
}) {
  const checkedAt = new Date().toISOString();
  const runtimeSummary = getAdminRuntimeSummary();

  const cloudNameConfigured = Boolean((process.env.CLOUDINARY_CLOUD_NAME || '').trim());
  const apiKeyConfigured = Boolean((process.env.CLOUDINARY_API_KEY || '').trim());
  const apiSecretConfigured = Boolean((process.env.CLOUDINARY_API_SECRET || '').trim());
  const cloudinaryConfigured = cloudNameConfigured && apiKeyConfigured && apiSecretConfigured;

  let firestoreReachable = false;
  let firestoreLatencyMs: number | null = null;
  let firestoreErrorSummary: string | null = null;
  let isQuotaIssue = false;

  const db = runtimeSummary.credentialsConfigured ? getAdminFirestore() : null;
  if (db) {
    const startMs = Date.now();
    try {
      await db.collection('settings').doc('catalogVersions').get();
      firestoreLatencyMs = Math.max(0, Date.now() - startMs);
      firestoreReachable = true;
    } catch (err: any) {
      firestoreLatencyMs = Math.max(0, Date.now() - startMs);
      const rawMsg = String(err?.message || '');
      isQuotaIssue = err?.code === 8 || /resource-exhausted|quota/i.test(rawMsg);
      firestoreErrorSummary = isQuotaIssue
        ? 'Firestore quota limit reached; client cache fallback active.'
        : sanitizeServerErrorReason(err);
    }
  } else if (options.localFallbackMode) {
    firestoreErrorSummary = 'Running with local server store; Firebase Admin service account not set in this runtime.';
  } else {
    firestoreErrorSummary = 'Firestore Admin client unavailable.';
  }

  const fcmCheck = await checkServerFcmPermissionAsync(false).catch(() => ({
    available: false,
    reason: 'Push permission status could not be evaluated.',
  }));

  const databaseStatus: 'operational' | 'degraded' | 'unavailable' = firestoreReachable
    ? 'operational'
    : isQuotaIssue || options.localFallbackMode
    ? 'degraded'
    : 'unavailable';

  const pushStatus: 'available' | 'limited' | 'unconfigured' = !runtimeSummary.credentialsConfigured
    ? 'unconfigured'
    : fcmCheck.available
    ? 'available'
    : 'limited';

  const mediaStatus: 'configured' | 'unconfigured' = cloudinaryConfigured
    ? 'configured'
    : 'unconfigured';

  let overallStatus: 'HEALTHY' | 'DEGRADED' | 'LIMITED' | 'UNAVAILABLE' = 'HEALTHY';
  if (databaseStatus === 'unavailable' && !options.localFallbackMode) {
    overallStatus = 'LIMITED';
  } else if (databaseStatus === 'degraded' || mediaStatus === 'unconfigured' || pushStatus === 'limited') {
    overallStatus = 'DEGRADED';
  }

  const notices: string[] = [];
  if (isQuotaIssue) {
    notices.push('Database read quota reached; cached data remains available.');
  } else if (databaseStatus === 'unavailable') {
    notices.push('Database backend check did not complete; local-first cache fallback applies.');
  }
  if (mediaStatus === 'unconfigured') {
    notices.push('Cloud media storage credentials are incomplete in this runtime.');
  }
  if (pushStatus === 'limited') {
    notices.push('Server-side push delivery is currently limited.');
  }

  // Strictly sanitized payload for standard ADMIN role (no internal traces, IDs, memory telemetry, or runtime internals)
  if (options.role === 'ADMIN') {
    return {
      role: 'ADMIN' as const,
      overallStatus,
      checkedAt,
      services: {
        api: 'operational' as const,
        database: databaseStatus,
        mediaStorage: mediaStatus,
        pushDelivery: pushStatus,
      },
      notices,
    };
  }

  const mem = process.memoryUsage();
  const vercelRegion = (process.env.VERCEL_REGION || '').trim();
  return {
    role: 'TOP_ADMIN' as const,
    overallStatus,
    checkedAt,
    services: {
      api: 'operational' as const,
      database: databaseStatus,
      mediaStorage: mediaStatus,
      pushDelivery: pushStatus,
    },
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      uptimeSeconds: Math.round(process.uptime()),
      memoryRssMb: Math.round(mem.rss / (1024 * 1024)),
      heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
      heapTotalMb: Math.round(mem.heapTotal / (1024 * 1024)),
      environment: process.env.NODE_ENV || 'development',
      ...(vercelRegion ? { vercelRegion } : {}),
    },
    firebaseAdmin: {
      projectId: runtimeSummary.projectId,
      databaseId: runtimeSummary.databaseId,
      credentialsConfigured: runtimeSummary.credentialsConfigured,
      authReady: runtimeSummary.authReady,
      firestoreReady: runtimeSummary.firestoreReady,
      messagingReady: runtimeSummary.messagingReady,
      firestoreLatencyMs,
      firestoreReachable,
      firestoreErrorSummary,
      fcmPermissionAvailable: Boolean(fcmCheck.available),
      fcmStatusReason: fcmCheck.reason ? sanitizeServerErrorReason(fcmCheck.reason) : null,
    },
    cloudinary: {
      configured: cloudinaryConfigured,
      cloudNameConfigured,
      apiKeyConfigured,
      apiSecretConfigured,
    },
    notices,
  };
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['GET', 'POST', 'OPTIONS'])) return;

  try {
    const caller = await authenticateRequest(req);
    if (!isActiveAdminCaller(caller)) {
      sendJson(res, 403, { error: 'Administrator clearance is required to view system health.' });
      return;
    }

    if ((req.method || 'GET').toUpperCase() === 'POST') {
      if (!isTopAdminCaller(caller)) {
        sendJson(res, 403, { error: 'Only Top Admin can perform system health maintenance actions.' });
        return;
      }
      const body = await readJsonBody<{ action?: string; uid?: string; email?: string }>(req);
      const adminAuth = getAdminAuth();
      const db = hasServiceAccountCredentials() ? getAdminFirestore() : null;

      if (body.action === 'sync-custom-claim') {
        if (!adminAuth || !db) {
          sendJson(res, 503, { error: 'Firebase Admin SDK credentials are required to sync custom claims.' });
          return;
        }
        const outcome = await syncUserCustomClaimFromDatabase({
          auth: adminAuth,
          db,
          uid: typeof body.uid === 'string' ? body.uid : undefined,
          email: typeof body.email === 'string' ? body.email : undefined,
        });
        sendJson(res, 200, { success: true, ...outcome });
        return;
      }

      if (body.action === 'recover-users') {
        if (!adminAuth || !db) {
          sendJson(res, 503, { error: 'Firebase Admin SDK credentials are required to recover user metadata.' });
          return;
        }

        // 1. Collect all Firebase Auth users (holds original immutable creationTime & email; 0 Firestore reads)
        const authUsers: AuthUserEvidence[] = [];
        let pageToken: string | undefined = undefined;
        let authPages = 0;
        do {
          const listRes = await adminAuth.listUsers(1000, pageToken);
          for (const rec of listRes.users || []) {
            authUsers.push({
              uid: rec.uid,
              email: rec.email || null,
              creationTime: rec.metadata?.creationTime || null,
              displayName: rec.displayName || null,
            });
          }
          pageToken = listRes.pageToken;
          authPages += 1;
        } while (pageToken && authPages < 5);

        // 2. Load Firestore users, admins, and historical activity timestamps once
        const [usersSnap, adminsSnap, subsSnap, postsSnap] = await Promise.all([
          db.collection('users').limit(1000).get(),
          db.collection('admins').limit(200).get(),
          db
            .collection('submissions')
            .select('userId', 'userEmail', 'submittedAt')
            .limit(2000)
            .get(),
          db
            .collection('communityPosts')
            .select('userId', 'createdAt')
            .limit(1000)
            .get(),
        ]);

        const recovery = recoverUserAccountRecords({
          users: usersSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) })),
          authUsers,
          admins: adminsSnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) })),
          submissions: subsSnap.docs.map((d) => d.data() || {}),
          communityPosts: postsSnap.docs.map((d) => d.data() || {}),
        });

        // 3. Apply updates in Firestore batches
        for (let i = 0; i < recovery.patches.length; i += 400) {
          const chunk = recovery.patches.slice(i, i + 400);
          const batch = db.batch();
          for (const patch of chunk) {
            batch.update(db.collection('users').doc(patch.docId), patch.updates);
          }
          await batch.commit();
        }

        sendJson(res, 200, {
          success: true,
          updatedCount: recovery.patches.length,
          emailsRecoveredCount: recovery.emailsRecoveredCount,
          datesRecoveredCount: recovery.datesRecoveredCount,
          recoveredUsers: recovery.recoveredUsers,
        });
        return;
      }

      sendJson(res, 400, { error: 'Unsupported system health action.' });
      return;
    }

    const payload = await buildSystemHealthPayload({
      role: caller.isTopAdmin ? 'TOP_ADMIN' : 'ADMIN',
    });
    sendJson(res, 200, payload);
  } catch (err: any) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[SystemHealthAPI] Unhandled error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Unable to evaluate system health.' });
  }
}
