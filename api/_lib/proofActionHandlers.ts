import { FieldValue } from 'firebase-admin/firestore';
import {
  getAdminFirestore,
  hasServiceAccountCredentials,
  sanitizeServerErrorReason,
} from './firebaseAdmin.js';
import { analyzeAndOptionallyRecordFingerprint } from './mediaFingerprint.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  HttpAuthError,
  isValidDocId,
  readJsonBody,
  sendJson,
} from './notificationAuth.js';

interface EditSubmissionBody {
  submissionId?: string;
  actionType?: string;
  description?: string;
  evidenceUrl?: string;
  proofImageUrl?: string;
  videoUrl?: string;
  mediaType?: 'image' | 'video';
  cloudinaryPublicId?: string;
}

const VALID_ACTION_TYPES = new Set([
  'USED_REUSABLE_BAG',
  'REFUSED_SINGLE_USE_BAG',
  'OTHER_ENVIRONMENTAL_ACTION',
]);

export async function handleProofEdit(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<EditSubmissionBody>(req);
    const submissionId = String(body?.submissionId || '').trim();
    const description = String(body?.description || '').trim();

    if (!isValidDocId(submissionId)) {
      sendJson(res, 400, { error: 'Valid submissionId is required.' });
      return;
    }
    if (!description || description.length > 2000) {
      sendJson(res, 400, { error: 'A valid description (1–2000 characters) is required.' });
      return;
    }

    const adminDb = getAdminFirestore();
    if (!adminDb || !hasServiceAccountCredentials()) {
      sendJson(res, 503, { error: 'Database service credentials are not configured on server.' });
      return;
    }

    const subRef = adminDb.collection('submissions').doc(submissionId);
    const userRef = adminDb.collection('users').doc(caller.uid);
    const nowIso = new Date().toISOString();

    const result = await adminDb.runTransaction(async (tx) => {
      const [subSnap, userSnap] = await Promise.all([tx.get(subRef), tx.get(userRef)]);
      if (!subSnap.exists) {
        throw new HttpAuthError(404, 'Submission not found.');
      }

      const currentSub = subSnap.data() as Record<string, any>;
      if (currentSub.userId !== caller.uid) {
        throw new HttpAuthError(403, 'Forbidden. You can only edit your own submissions.');
      }

      const nextActionType =
        body?.actionType && VALID_ACTION_TYPES.has(body.actionType)
          ? body.actionType
          : currentSub.actionType;
      const nextMediaType: 'image' | 'video' =
        body?.mediaType === 'video' || body?.mediaType === 'image'
          ? body.mediaType
          : currentSub.mediaType === 'video'
          ? 'video'
          : 'image';

      const nextEvidenceUrl =
        typeof body?.evidenceUrl === 'string' && body.evidenceUrl.trim()
          ? body.evidenceUrl.trim()
          : currentSub.evidenceUrl;
      const nextProofImageUrl =
        nextMediaType === 'image'
          ? typeof body?.proofImageUrl === 'string' && body.proofImageUrl.trim()
            ? body.proofImageUrl.trim()
            : nextEvidenceUrl
          : undefined;
      const nextVideoUrl =
        nextMediaType === 'video'
          ? typeof body?.videoUrl === 'string' && body.videoUrl.trim()
            ? body.videoUrl.trim()
            : nextEvidenceUrl
          : undefined;
      const nextCloudinaryPublicId =
        typeof body?.cloudinaryPublicId === 'string'
          ? body.cloudinaryPublicId.trim()
          : currentSub.cloudinaryPublicId;

      const prevCreditedPoints = Number(
        currentSub.creditedPoints ??
          (currentSub.status === 'APPROVED' ? currentSub.pointsAwarded || 0 : 0)
      );
      const prevActionCredited = Number(
        currentSub.actionCredited ?? (currentSub.status === 'APPROVED' ? 1 : 0)
      );
      const prevBagsCredited = Number(
        currentSub.bagsCountCredited ?? (currentSub.status === 'APPROVED' ? currentSub.bagsAvoided || 0 : 0)
      );
      const prevReusableCredited = Number(
        currentSub.reusableUsesCredited ??
          (currentSub.status === 'APPROVED' && currentSub.actionType === 'USED_REUSABLE_BAG' ? 1 : 0)
      );
      const prevCo2MinCredited = Number(
        currentSub.co2eMinCredited ?? (currentSub.status === 'APPROVED' ? currentSub.co2eGramsMin || 0 : 0)
      );
      const prevCo2MaxCredited = Number(
        currentSub.co2eMaxCredited ?? (currentSub.status === 'APPROVED' ? currentSub.co2eGramsMax || 0 : 0)
      );

      const editRecord = {
        editedAt: nowIso,
        editorId: caller.uid,
        previousDescription: String(currentSub.description || ''),
        previousActionType: currentSub.actionType,
        ...(currentSub.evidenceUrl ? { previousEvidenceUrl: currentSub.evidenceUrl } : {}),
        ...(currentSub.proofImageUrl ? { previousProofImageUrl: currentSub.proofImageUrl } : {}),
        ...(currentSub.videoUrl ? { previousVideoUrl: currentSub.videoUrl } : {}),
        ...(currentSub.mediaType ? { previousMediaType: currentSub.mediaType } : {}),
        previousStatus: currentSub.status,
        previousPoints: prevCreditedPoints,
        resetReviewsCount: Number(currentSub.peerReviewCompletedCount || 0),
        note: 'Edited by submitter; prior peer reviews and awarded points reset for re-verification.',
      };

      const isPersonalSub =
        currentSub.submissionCategory === 'PERSONAL' ||
        (!currentSub.challengeId && currentSub.submissionCategory !== 'CHALLENGE');
      const isPeer = isPersonalSub || currentSub.peerReviewEnabled === true;

      const updateFields: Record<string, any> = {
        actionType: nextActionType,
        description,
        evidenceUrl: nextEvidenceUrl,
        mediaType: nextMediaType,
        proofImageUrl: nextProofImageUrl ?? FieldValue.delete(),
        videoUrl: nextVideoUrl ?? FieldValue.delete(),
        ...(nextCloudinaryPublicId ? { cloudinaryPublicId: nextCloudinaryPublicId } : {}),
        status: 'PENDING',
        reviewedBy: FieldValue.delete(),
        reviewerEmail: FieldValue.delete(),
        reviewedAt: FieldValue.delete(),
        reviewNote: FieldValue.delete(),
        overriddenBy: FieldValue.delete(),
        overriddenAt: FieldValue.delete(),
        overrideNote: FieldValue.delete(),
        peerReviewEnabled: isPeer,
        peerReviewStatus: isPeer ? 'PENDING_REVIEWS' : 'NOT_APPLICABLE',
        peerReviewVotes: [],
        peerReviewCompletedCount: 0,
        peerReviewApprovalCount: 0,
        peerReviewRejectionCount: 0,
        calculatedPeerPoints: 0,
        peerReviewFallbackApplied: false,
        peerReviewFallbackAppliedAt: FieldValue.delete(),
        peerReviewAvailabilityWaitStartedAt: FieldValue.delete(),
        peerReviewAvailabilityReleasedAt: FieldValue.delete(),
        pointsEntitlementStatus: 'NONE',
        creditedPoints: 0,
        currentPointsEntitlement: 0,
        pointsAwarded: 0,
        bagsAvoided: 0,
        co2eGramsMin: 0,
        co2eGramsMax: 0,
        actionCredited: 0,
        bagsCountCredited: 0,
        reusableUsesCredited: 0,
        co2eMinCredited: 0,
        co2eMaxCredited: 0,
        deductedPoints:
          prevCreditedPoints > 0
            ? Number(((Number(currentSub.deductedPoints) || 0) + prevCreditedPoints).toFixed(2))
            : Number(currentSub.deductedPoints) || 0,
        editedAt: nowIso,
        lastSubmittedAt: nowIso,
        editCount: Number(currentSub.editCount || 0) + 1,
        editHistory: [...(Array.isArray(currentSub.editHistory) ? currentSub.editHistory : []), editRecord],
      };

      tx.update(subRef, updateFields);

      if (
        userSnap.exists &&
        (prevCreditedPoints > 0 ||
          prevActionCredited > 0 ||
          prevBagsCredited > 0 ||
          prevReusableCredited > 0)
      ) {
        const u = userSnap.data() as Record<string, any>;
        const prevBal = Number(u.verifiedPoints) || 0;
        const nextBal = Math.max(0, Number((prevBal - prevCreditedPoints).toFixed(2)));
        tx.update(userRef, {
          verifiedPoints: nextBal,
          verifiedActionsCount: Math.max(0, (Number(u.verifiedActionsCount) || 0) - prevActionCredited),
          verifiedReusableBagUses: Math.max(0, (Number(u.verifiedReusableBagUses) || 0) - prevReusableCredited),
          verifiedBagsAvoided: Math.max(0, (Number(u.verifiedBagsAvoided) || 0) - prevBagsCredited),
          verifiedCo2eAvoidedGramsMin: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMin) || 0) - prevCo2MinCredited),
          verifiedCo2eAvoidedGramsMax: Math.max(0, (Number(u.verifiedCo2eAvoidedGramsMax) || 0) - prevCo2MaxCredited),
          updatedAt: nowIso,
        });

        if (prevCreditedPoints > 0) {
          const txId = `tx_edit_rev_${submissionId}_${Date.now()}`;
          tx.set(adminDb.collection('pointsLedger').doc(txId), {
            id: txId,
            userId: caller.uid,
            submissionId,
            ...(currentSub.challengeId ? { challengeId: currentSub.challengeId } : {}),
            type: 'REVERSAL',
            pointsDelta: Number((-prevCreditedPoints).toFixed(2)),
            balanceBefore: prevBal,
            balanceAfter: nextBal,
            reason: 'Submission edited by submitter; prior points reversed pending re-verification.',
            actorId: caller.uid,
            actorEmail: caller.email,
            createdAt: nowIso,
          });
        }
      }

      return {
        submission: {
          ...currentSub,
          id: submissionId,
          actionType: nextActionType,
          description,
          evidenceUrl: nextEvidenceUrl,
          mediaType: nextMediaType,
          ...(nextProofImageUrl ? { proofImageUrl: nextProofImageUrl } : {}),
          ...(nextVideoUrl ? { videoUrl: nextVideoUrl } : {}),
          ...(nextCloudinaryPublicId ? { cloudinaryPublicId: nextCloudinaryPublicId } : {}),
          status: 'PENDING',
          peerReviewEnabled: isPeer,
          peerReviewStatus: isPeer ? 'PENDING_REVIEWS' : 'NOT_APPLICABLE',
          peerReviewVotes: [],
          peerReviewCompletedCount: 0,
          peerReviewApprovalCount: 0,
          peerReviewRejectionCount: 0,
          calculatedPeerPoints: 0,
          pointsEntitlementStatus: 'NONE',
          creditedPoints: 0,
          currentPointsEntitlement: 0,
          pointsAwarded: 0,
          editedAt: nowIso,
          lastSubmittedAt: nowIso,
          editCount: Number(currentSub.editCount || 0) + 1,
          editHistory: updateFields.editHistory,
        },
        reversedPoints: prevCreditedPoints,
      };
    });

    const oldVotesSnap = await adminDb
      .collection('peerReviews')
      .where('submissionId', '==', submissionId)
      .limit(100)
      .get();
    if (!oldVotesSnap.empty) {
      const batch = adminDb.batch();
      oldVotesSnap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit().catch(() => {});
    }

    sendJson(res, 200, {
      success: true,
      submission: result.submission,
      reversedPoints: result.reversedPoints,
      message:
        result.reversedPoints > 0
          ? `Submission updated and re-queued for verification (${result.reversedPoints} previous points reversed).`
          : 'Submission updated and re-queued for verification.',
    });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[EditSubmission] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Failed to update submission.' });
  }
}

export async function handleAnalyzeEvidence(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) return;

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<Record<string, unknown>>(req, 64 * 1024);

    const mediaUrl = typeof body.mediaUrl === 'string' ? body.mediaUrl.trim() : '';
    const mediaType: 'image' | 'video' = body.mediaType === 'video' ? 'video' : 'image';
    const submissionId =
      typeof body.submissionId === 'string' && isValidDocId(body.submissionId.trim())
        ? body.submissionId.trim()
        : undefined;
    const submissionCategory =
      typeof body.submissionCategory === 'string' ? body.submissionCategory.trim() : undefined;
    const challengeId =
      typeof body.challengeId === 'string' ? body.challengeId.trim() : undefined;
    const challengeTitle =
      typeof body.challengeTitle === 'string' ? body.challengeTitle.trim() : undefined;
    const cloudinaryPublicId =
      typeof body.cloudinaryPublicId === 'string' ? body.cloudinaryPublicId.trim() : undefined;

    if (!mediaUrl || !/^https?:\/\//i.test(mediaUrl)) {
      sendJson(res, 400, { error: 'A valid HTTPS mediaUrl is required for analysis.' });
      return;
    }

    const db = getAdminFirestore();
    if (!db || !hasServiceAccountCredentials()) {
      sendJson(res, 503, { error: 'Media integrity database service is temporarily unavailable.' });
      return;
    }

    const result = await analyzeAndOptionallyRecordFingerprint(db, {
      submissionId,
      userId: caller.uid,
      submissionCategory,
      challengeId,
      challengeTitle,
      mediaUrl,
      mediaType,
      cloudinaryPublicId,
      record: false,
    });

    sendJson(res, 200, {
      success: true,
      integrityFlag: result,
    });
  } catch (err: any) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[AnalyzeEvidence] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Unable to analyze evidence media.' });
  }
}

export async function handleRecordFingerprint(req: ApiRequest, res: ApiResponse): Promise<void> {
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
