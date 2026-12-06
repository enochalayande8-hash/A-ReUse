import {
  checkServerFcmPermissionAsync,
  sanitizeServerErrorReason,
} from '../_lib/firebaseAdmin.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  getQueryParam,
  sendJson,
} from '../_lib/notificationAuth.js';

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['GET'])) {
    return;
  }

  try {
    const forceRefresh = getQueryParam(req, 'refresh') === '1';
    const status = await checkServerFcmPermissionAsync(forceRefresh);

    sendJson(res, 200, {
      serverFcmReady: status.available,
      ...(status.reason ? { serverFcmReason: status.reason } : {}),
    });
  } catch (err) {
    console.warn('[PushStatus] Unexpected error:', sanitizeServerErrorReason(err));
    sendJson(res, 200, {
      serverFcmReady: false,
      serverFcmReason: 'Server-side push status check is temporarily unavailable.',
    });
  }
}
