import { type DocumentReference, FieldValue } from 'firebase-admin/firestore';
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
    const hasTokenArg =
      body?.token !== undefined && body?.token !== null && String(body.token).trim() !== '';

    const adminDb = getAdminFirestore();
    if (!adminDb || !hasServiceAccountCredentials()) {
      sendJson(res, 503, {
        error: 'Push unregistration database service is not configured on the server.',
      });
      return;
    }

    const nowIso = new Date().toISOString();
    const userRef = adminDb.collection('users').doc(caller.uid);

    if (hasTokenArg) {
      const rawToken = String(body.token).trim();
      if (!isValidFcmToken(rawToken)) {
        sendJson(res, 400, { error: 'Invalid push token format.' });
        return;
      }

      const tokenDocId = buildPushTokenDocId(caller.uid, rawToken);
      const tokenRef = adminDb.collection('pushTokens').doc(tokenDocId);

      const [docSnap, matchingDocsSnap] = await Promise.all([
        tokenRef.get(),
        adminDb
          .collection('pushTokens')
          .where('userId', '==', caller.uid)
          .where('token', '==', rawToken)
          .get(),
      ]);

      const refsToDelete = new Map<string, DocumentReference>();
      if (docSnap.exists && docSnap.data()?.userId === caller.uid) {
        refsToDelete.set(docSnap.id, tokenRef);
      }
      matchingDocsSnap.docs.forEach((d) => {
        if (d.data()?.userId === caller.uid) {
          refsToDelete.set(d.id, d.ref);
        }
      });

      const deletePromises = Array.from(refsToDelete.values()).map((ref) => ref.delete());
      await Promise.all([
        ...deletePromises,
        userRef.set(
          {
            fcmTokens: FieldValue.arrayRemove(rawToken),
            pushNotificationsEnabled: false,
            updatedAt: nowIso,
          },
          { merge: true }
        ),
      ]);

      sendJson(res, 200, { success: true });
      return;
    }

    // No specific token supplied: remove only the authenticated caller's own pushTokens
    const ownTokensSnap = await adminDb
      .collection('pushTokens')
      .where('userId', '==', caller.uid)
      .get();

    const batchSize = 400;
    for (let i = 0; i < ownTokensSnap.docs.length; i += batchSize) {
      const batch = adminDb.batch();
      ownTokensSnap.docs.slice(i, i + batchSize).forEach((d) => {
        if (d.data()?.userId === caller.uid) {
          batch.delete(d.ref);
        }
      });
      await batch.commit();
    }

    await userRef.set(
      {
        fcmTokens: [],
        pushNotificationsEnabled: false,
        updatedAt: nowIso,
      },
      { merge: true }
    );

    sendJson(res, 200, { success: true });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[UnregisterToken] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Unable to unregister device push token.' });
  }
}
