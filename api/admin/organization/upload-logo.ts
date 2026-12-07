import { uploadDataUriToCloudinary } from '../../_lib/cloudinaryServer.js';
import { sanitizeServerErrorReason } from '../../_lib/firebaseAdmin.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  HttpAuthError,
  isTopAdminCaller,
  readJsonBody,
  sendJson,
} from '../../_lib/notificationAuth.js';

const MAX_LOGO_BYTES = 10 * 1024 * 1024;
const MAX_JSON_BYTES = 15 * 1024 * 1024;

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    if (!isTopAdminCaller(caller)) {
      sendJson(res, 403, { error: 'Forbidden. Top Administrator authorization required.' });
      return;
    }

    const body = await readJsonBody<{ image?: unknown }>(req, MAX_JSON_BYTES);
    const image = typeof body?.image === 'string' ? body.image : '';

    if (!image) {
      sendJson(res, 400, { error: 'Valid image data is required.' });
      return;
    }

    if (!/^data:image\/(jpeg|jpg|png|webp|svg\+xml|gif);base64,/i.test(image)) {
      sendJson(res, 400, {
        error: 'Unsupported image type. Only JPEG, PNG, WEBP, GIF, and SVG images are permitted.',
      });
      return;
    }

    const approxSizeBytes = (image.length * 3) / 4;
    if (approxSizeBytes > MAX_LOGO_BYTES) {
      sendJson(res, 413, { error: 'Logo file size exceeds the maximum limit of 10MB.' });
      return;
    }

    const uploaded = await uploadDataUriToCloudinary(image, {
      resourceType: 'image',
      folder: 'awareness_movement/brand',
      uploadedBy: caller.uid,
      system: 'awareness_global_movement_brand',
      allowedFormats: ['jpg', 'jpeg', 'png', 'webp', 'svg'],
      transformAuto: false,
    });

    sendJson(res, 200, {
      success: true,
      logoUrl: uploaded.secureUrl,
      cloudinaryPublicId: uploaded.publicId,
      message: 'Organization logo uploaded successfully to Cloudinary.',
    });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[UploadOrgLogo] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, {
      error:
        err instanceof Error && err.message
          ? err.message
          : 'Failed to upload organization logo to Cloudinary.',
    });
  }
}
