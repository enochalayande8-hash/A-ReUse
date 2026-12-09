import {
  type ApiRequest,
  type ApiResponse,
  getQueryParam,
  sendJson,
} from './_lib/notificationAuth.js';
import {
  handleDispatchPush,
  handleEmitNotification,
  handlePushStatus,
  handleRegisterToken,
  handleUnregisterToken,
} from './_lib/notificationHandlers.js';

function resolveNotificationOperation(req: ApiRequest): string {
  const opParam = getQueryParam(req, 'op');
  if (opParam) return opParam.trim().toLowerCase();

  const pathname = String(req.url || '').split('?')[0].replace(/\/+$/, '');
  const parts = pathname.split('/').filter(Boolean);
  const last = parts[parts.length - 1]?.toLowerCase() || '';
  if (last && last !== 'notifications') {
    return last;
  }
  return '';
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  const op = resolveNotificationOperation(req);

  switch (op) {
    case 'push-status':
      return handlePushStatus(req, res);
    case 'register-token':
      return handleRegisterToken(req, res);
    case 'unregister-token':
      return handleUnregisterToken(req, res);
    case 'dispatch-push':
      return handleDispatchPush(req, res);
    case 'emit':
      return handleEmitNotification(req, res);
    default:
      sendJson(res, 404, { error: 'Unknown notifications endpoint operation.' });
  }
}
