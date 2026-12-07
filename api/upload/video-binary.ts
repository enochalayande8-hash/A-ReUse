import {
  readRawBodyBuffer,
  uploadBufferToCloudinary,
} from '../_lib/cloudinaryServer.js';
import { sanitizeServerErrorReason } from '../_lib/firebaseAdmin.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  HttpAuthError,
  sendJson,
} from '../_lib/notificationAuth.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const MAX_VIDEO_BYTES = 35 * 1024 * 1024;

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);

    const rawContentType = String(req.headers['content-type'] || '').toLowerCase();
    if (
      rawContentType &&
      !rawContentType.startsWith('video/') &&
      !rawContentType.startsWith('application/octet-stream')
    ) {
      sendJson(res, 400, { error: 'Unsupported content type for binary video upload.' });
      return;
    }

    const buffer = await readRawBodyBuffer(req, MAX_VIDEO_BYTES);
    if (!buffer || buffer.length === 0) {
      sendJson(res, 400, { error: 'Binary video payload is required.' });
      return;
    }

    const uploaded = await uploadBufferToCloudinary(buffer, {
      resourceType: 'video',
      folder: 'awareness_movement/videos',
      uploadedBy: caller.uid,
      system: 'awareness_global_movement_video',
    });

    sendJson(res, 200, {
      success: true,
      videoUrl: uploaded.secureUrl,
      cloudinaryPublicId: uploaded.publicId,
      message: 'Video uploaded successfully.',
    });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[BinaryVideoUpload] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, {
      error: err instanceof Error && err.message ? err.message : 'Failed to upload binary video.',
    });
  }
}
