import { FieldValue } from 'firebase-admin/firestore';
import {
  checkServerFcmPermissionAsync,
  getAdminFirestore,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
} from '../_lib/firebaseAdmin.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  buildPushTokenDocId,
  HttpAuthError,
  isValidFcmToken,
  readJsonBody,
  sendJson,
} from '../_lib/notificationAuth.js';

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<{ token?: unknown }>(req);
    const rawToken = typeof body?.token === 'string' ? body.token.trim() : '';

    if (!isValidFcmToken(rawToken)) {
      sendJson(res, 400, { error: 'Valid push token is required.' });
      return;
    }

    const adminDb = getAdminFirestore();
    if (!adminDb || !hasServiceAccountCredentials()) {
      sendJson(res, 503, {
        error: 'Push registration database service is not configured on the server.',
      });
      return;
    }

    const tokenDocId = buildPushTokenDocId(caller.uid, rawToken);
    const nowIso = new Date().toISOString();
    const userAgentHeader = req.headers['user-agent'];
    const platform =
      typeof userAgentHeader === 'string' && userAgentHeader.trim()
        ? userAgentHeader.trim().slice(0, 120)
        : 'web';

    const tokenRef = adminDb.collection('pushTokens').doc(tokenDocId);
    const existingTokenSnap = await tokenRef.get();
    if (existingTokenSnap.exists && existingTokenSnap.data()?.userId !== caller.uid) {
      sendJson(res, 403, { error: 'Forbidden. Token record belongs to another user.' });
      return;
    }

    await Promise.all([
      tokenRef.set(
        {
          id: tokenDocId,
          userId: caller.uid,
          token: rawToken,
          platform,
          updatedAt: nowIso,
          serverUpdatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      ),
      adminDb.collection('users').doc(caller.uid).set(
        {
          fcmTokens: FieldValue.arrayUnion(rawToken),
          pushNotificationsEnabled: true,
          updatedAt: nowIso,
        },
        { merge: true }
      ),
    ]);

    const fcmStatus = await checkServerFcmPermissionAsync(false);

    sendJson(res, 200, {
      success: true,
      serverFcmReady: fcmStatus.available,
      ...(fcmStatus.reason ? { serverFcmReason: fcmStatus.reason } : {}),
      message: fcmStatus.available
        ? 'Device push token registered.'
        : 'Device push token saved, but server-side push permission is unavailable.',
    });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[RegisterToken] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Unable to register device push token.' });
  }
}
