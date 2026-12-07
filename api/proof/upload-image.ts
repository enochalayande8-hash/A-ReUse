import { uploadDataUriToCloudinary } from '../_lib/cloudinaryServer.js';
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

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_JSON_BYTES = 15 * 1024 * 1024;

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<{ image?: unknown }>(req, MAX_JSON_BYTES);
    const image = typeof body?.image === 'string' ? body.image : '';

    if (!image) {
      sendJson(res, 400, { error: 'Image data is required.' });
      return;
    }

    if (!image.startsWith('data:image/')) {
      sendJson(res, 400, {
        error: 'Invalid image format. Must be a valid image Data URI (JPEG, PNG, WEBP, or GIF).',
      });
      return;
    }

    if (!/^data:image\/[a-zA-Z0-9.+_-]+;base64,/i.test(image)) {
      sendJson(res, 400, {
        error: 'Unsupported image type. Only valid image base64 data URIs are permitted.',
      });
      return;
    }

    const approxSizeBytes = (image.length * 3) / 4;
    if (approxSizeBytes > MAX_IMAGE_BYTES) {
      sendJson(res, 413, { error: 'Image file size exceeds the maximum limit of 10MB.' });
      return;
    }

    const uploaded = await uploadDataUriToCloudinary(image, {
      resourceType: 'image',
      folder: 'awareness_movement/proofs',
      uploadedBy: caller.uid,
      system: 'awareness_global_movement',
      allowedFormats: ['jpg', 'jpeg', 'png', 'webp', 'gif'],
      transformAuto: true,
    });

    sendJson(res, 200, {
      success: true,
      proofImageUrl: uploaded.secureUrl,
      cloudinaryPublicId: uploaded.publicId,
      cloudinarySecureUrl: uploaded.secureUrl,
      message: 'Proof image uploaded successfully to Cloudinary.',
    });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[ProofUploadImage] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, {
      error: err instanceof Error && err.message ? err.message : 'Failed to upload image to Cloudinary.',
    });
  }
}
