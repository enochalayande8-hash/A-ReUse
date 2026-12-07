import { signCloudinaryUpload } from '../_lib/cloudinaryServer.js';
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

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    await authenticateRequest(req);
    const body = await readJsonBody<{ resourceType?: unknown; folderType?: unknown }>(req);
    const resolvedResourceType = body?.resourceType === 'video' ? 'video' : 'image';
    const rawFolderType = typeof body?.folderType === 'string' ? body.folderType.trim() : 'proof';
    const resolvedFolderType =
      rawFolderType === 'community' ||
      rawFolderType === 'profile' ||
      rawFolderType === 'brand' ||
      rawFolderType === 'proof'
        ? rawFolderType
        : 'proof';

    const signed = signCloudinaryUpload(resolvedResourceType, resolvedFolderType);
    sendJson(res, 200, { ...signed });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[CloudinarySignature] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, { error: 'Failed to generate upload signature.' });
  }
}
