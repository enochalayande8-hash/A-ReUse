import {
  type ApiRequest,
  type ApiResponse,
  getQueryParam,
  sendJson,
} from '../_lib/notificationAuth.js';
import {
  handleAnalyzeEvidence,
  handleProofEdit,
  handleRecordFingerprint,
} from '../_lib/proofActionHandlers.js';

function resolveProofAction(req: ApiRequest): string {
  const actionParam = getQueryParam(req, 'action');
  if (actionParam) return actionParam.trim().toLowerCase();

  const pathname = String(req.url || '').split('?')[0].replace(/\/+$/, '').toLowerCase();
  const parts = pathname.split('/').filter(Boolean);
  const last = parts[parts.length - 1] || '';
  if (last && last !== 'actions') {
    return last;
  }
  return '';
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  const action = resolveProofAction(req);

  switch (action) {
    case 'edit':
      return handleProofEdit(req, res);
    case 'analyze-evidence':
      return handleAnalyzeEvidence(req, res);
    case 'record-fingerprint':
      return handleRecordFingerprint(req, res);
    default:
      sendJson(res, 404, { error: 'Unknown proof action endpoint.' });
  }
}
