import {
  readRawBodyBuffer,
  resolveUploadFolder,
  uploadBufferToCloudinary,
} from '../_lib/cloudinaryServer.js';
import { sanitizeServerErrorReason } from '../_lib/firebaseAdmin.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  getQueryParam,
  HttpAuthError,
  sendJson,
} from '../_lib/notificationAuth.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);

    const rawContentType = String(req.headers['content-type'] || '').toLowerCase();
    if (
      rawContentType &&
      !rawContentType.startsWith('image/') &&
      !rawContentType.startsWith('application/octet-stream')
    ) {
      sendJson(res, 400, { error: 'Unsupported content type for binary image upload.' });
      return;
    }

    const buffer = await readRawBodyBuffer(req, MAX_IMAGE_BYTES);
    if (!buffer || buffer.length === 0) {
      sendJson(res, 400, { error: 'Binary image payload is required.' });
      return;
    }

    const folderType = getQueryParam(req, 'folderType') || 'proof';
    const folder = resolveUploadFolder('image', folderType);

    const uploaded = await uploadBufferToCloudinary(buffer, {
      resourceType: 'image',
      folder,
      uploadedBy: caller.uid,
      system: 'awareness_global_movement',
    });

    sendJson(res, 200, {
      success: true,
      imageUrl: uploaded.secureUrl,
      proofImageUrl: uploaded.secureUrl,
      cloudinaryPublicId: uploaded.publicId,
      message: 'Image uploaded successfully.',
    });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[BinaryImageUpload] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, {
      error: err instanceof Error && err.message ? err.message : 'Failed to upload binary image.',
    });
  }
}
