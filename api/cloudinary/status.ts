import { isCloudinaryConfigured } from '../_lib/cloudinaryServer.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  sendJson,
} from '../_lib/notificationAuth.js';

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['GET'])) {
    return;
  }

  sendJson(res, 200, {
    configured: isCloudinaryConfigured(),
  });
}
