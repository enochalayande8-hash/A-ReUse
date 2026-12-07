import {
  isCloudinaryConfigured,
  isSafeHttpUrl,
  uploadDataUriToCloudinary,
} from '../_lib/cloudinaryServer.js';
import { sanitizeServerErrorReason } from '../_lib/firebaseAdmin.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  HttpAuthError,
  readJsonBody,
  sendJson,
} from '../_lib/notificationAuth.js';

const MAX_VIDEO_BYTES = 35 * 1024 * 1024;
const MAX_JSON_BYTES = 50 * 1024 * 1024;

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<{ video?: unknown }>(req, MAX_JSON_BYTES);
    const video = typeof body?.video === 'string' ? body.video.trim() : '';

    if (!video) {
      sendJson(res, 400, { error: 'Video data is required.' });
      return;
    }

    const isDataVideo = /^data:video\/[a-zA-Z0-9.+_-]+(?:;[a-zA-Z0-9.=_-]+)*;base64,/i.test(
      video
    );
    const isHttpUrl = isSafeHttpUrl(video);

    if (!isDataVideo && !isHttpUrl) {
      sendJson(res, 400, {
        error: 'Invalid video format. Must be a valid video Data URI or HTTP(S) URL (MP4, WebM, MOV).',
      });
      return;
    }

    if (isDataVideo) {
      const approxSizeBytes = (video.length * 3) / 4;
      if (approxSizeBytes > MAX_VIDEO_BYTES) {
        sendJson(res, 413, {
          error: 'Video file size exceeds maximum limit of 35MB. Please upload a shorter clip.',
        });
        return;
      }

      if (!isCloudinaryConfigured()) {
        sendJson(res, 503, {
          error: 'Cloudinary storage service is not configured on the server.',
        });
        return;
      }

      const uploaded = await uploadDataUriToCloudinary(video, {
        resourceType: 'video',
        folder: 'awareness_movement/videos',
        uploadedBy: caller.uid,
        system: 'awareness_global_movement_video',
      });

      sendJson(res, 200, {
        success: true,
        videoUrl: uploaded.secureUrl,
        cloudinaryPublicId: uploaded.publicId,
        message: 'Video uploaded successfully to Cloudinary.',
      });
      return;
    }

    sendJson(res, 200, {
      success: true,
      videoUrl: video,
      message: 'Video attached successfully.',
    });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[UploadVideo] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, {
      error: err instanceof Error && err.message ? err.message : 'Failed to upload video.',
    });
  }
}
