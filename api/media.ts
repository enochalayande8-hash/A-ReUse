import {
  type ApiRequest,
  type ApiResponse,
  getQueryParam,
  sendJson,
} from './_lib/notificationAuth.js';
import {
  handleCloudinarySignature,
  handleCloudinaryStatus,
  handleProofUploadImage,
  handleUploadOrgLogo,
  handleUploadVideo,
} from './_lib/mediaHandlers.js';

function resolveMediaAction(req: ApiRequest): string {
  const actionParam = getQueryParam(req, 'action');
  if (actionParam) return actionParam.trim().toLowerCase();

  const pathname = String(req.url || '').split('?')[0].replace(/\/+$/, '').toLowerCase();
  if (pathname.endsWith('/cloudinary/status')) return 'cloudinary-status';
  if (pathname.endsWith('/upload/cloudinary-signature')) return 'cloudinary-signature';
  if (pathname.endsWith('/upload/video')) return 'upload-video';
  if (pathname.endsWith('/proof/upload-image')) return 'proof-upload-image';
  if (pathname.endsWith('/admin/organization/upload-logo')) return 'org-upload-logo';
  return '';
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  const action = resolveMediaAction(req);

  switch (action) {
    case 'cloudinary-status':
      return handleCloudinaryStatus(req, res);
    case 'cloudinary-signature':
      return handleCloudinarySignature(req, res);
    case 'upload-video':
      return handleUploadVideo(req, res);
    case 'proof-upload-image':
      return handleProofUploadImage(req, res);
    case 'org-upload-logo':
      return handleUploadOrgLogo(req, res);
    default:
      sendJson(res, 404, { error: 'Unknown media endpoint action.' });
  }
}
