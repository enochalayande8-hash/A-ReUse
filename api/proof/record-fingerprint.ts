import {
  getAdminFirestore,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
} from '../_lib/firebaseAdmin.js';
import {
  allowMethods,
  authenticateRequest,
  HttpAuthError,
  isValidDocId,
  readJsonBody,
  sendJson,
  type ApiRequest,
  type ApiResponse,
} from '../_lib/notificationAuth.js';
import { analyzeAndOptionallyRecordFingerprint } from '../_lib/mediaFingerprint.js';

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) return;

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<Record<string, unknown>>(req, 64 * 1024);

    const submissionId =
      typeof body.submissionId === 'string' ? body.submissionId.trim() : '';
    const mediaUrl = typeof body.mediaUrl === 'string' ? body.mediaUrl.trim() : '';
    const mediaType: 'image' | 'video' = body.mediaType === 'video' ? 'video' : 'image';
    const submissionCategory =
      typeof body.submissionCategory === 'string' ? body.submissionCategory.trim() : undefined;
    const challengeId =
      typeof body.challengeId === 'string' ? body.challengeId.trim() : undefined;
    const challengeTitle =
      typeof body.challengeTitle === 'string' ? body.challengeTitle.trim() : undefined;
    const cloudinaryPublicId =
      typeof body.cloudinaryPublicId === 'string' ? body.cloudinaryPublicId.trim() : undefined;

    if (!isValidDocId(submissionId)) {
      sendJson(res, 400, { error: 'Valid submissionId is required.' });
      return;
    }
    if (!mediaUrl || !/^https?:\/\//i.test(mediaUrl)) {
      sendJson(res, 400, { error: 'Valid HTTPS mediaUrl is required.' });
      return;
    }

    const db = getAdminFirestore();
    if (!db || !hasServiceAccountCredentials()) {
      sendJson(res, 503, { error: 'Media integrity database service is temporarily unavailable.' });
      return;
    }

    // Verify caller owns submission or is active admin
    const subSnap = await db.collection('submissions').doc(submissionId).get();
    if (!subSnap.exists) {
      sendJson(res, 404, { error: 'Referenced submission was not found.' });
      return;
    }
    const subData = subSnap.data() as Record<string, any>;
    if (subData.userId !== caller.uid && !caller.isAdmin) {
      sendJson(res, 403, { error: 'Forbidden. You can only record fingerprints for your own submissions.' });
      return;
    }

    const result = await analyzeAndOptionallyRecordFingerprint(db, {
      submissionId,
      userId: String(subData.userId || caller.uid),
      submissionCategory: submissionCategory || subData.submissionCategory,
      challengeId: challengeId || subData.challengeId,
      challengeTitle: challengeTitle || subData.challengeTitle,
      mediaUrl,
      mediaType,
      cloudinaryPublicId,
      record: true,
    });

    sendJson(res, 200, {
      success: true,
      evidenceFingerprintId: `fp_${submissionId}`,
      integrityFlag: result,
    });
  } catch (err: any) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[RecordFingerprint] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Unable to record evidence fingerprint.' });
  }
}
