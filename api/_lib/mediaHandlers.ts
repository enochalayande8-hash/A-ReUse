import {
  isCloudinaryConfigured,
  isSafeHttpUrl,
  signCloudinaryUpload,
  uploadDataUriToCloudinary,
} from './cloudinaryServer.js';
import { sanitizeServerErrorReason } from './firebaseAdmin.js';
import {
  allowMethods,
  type ApiRequest,
  type ApiResponse,
  authenticateRequest,
  HttpAuthError,
  isTopAdminCaller,
  readJsonBody,
  sendJson,
} from './notificationAuth.js';

export async function handleCloudinaryStatus(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['GET'])) {
    return;
  }

  sendJson(res, 200, {
    configured: isCloudinaryConfigured(),
  });
}

export async function handleCloudinarySignature(req: ApiRequest, res: ApiResponse): Promise<void> {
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

const MAX_VIDEO_BYTES = 35 * 1024 * 1024;
const MAX_VIDEO_JSON_BYTES = 50 * 1024 * 1024;

export async function handleUploadVideo(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<{ video?: unknown }>(req, MAX_VIDEO_JSON_BYTES);
    const video = typeof body?.video === 'string' ? body.video.trim() : '';

    if (!video) {
      sendJson(res, 400, { error: 'Video data is required.' });
      return;
    }

    const isDataVideo = /^data:video\/[a-zA-Z0-9.+_-]+(?:;[a-zA-Z0-9.=_-]+)*;base64,/i.test(video);
    const isHttpUrl = isSafeHttpUrl(video);

    if (!isDataVideo && !isHttpUrl) {
      sendJson(res, 400, {
        error: 'Invalid video format. Must be a valid video Data URI or HTTP(S) URL (MP4, WebM, MOV).',
      });
      return;
    }

    if (isDataVideo) {
      const approxSizeBytes = (video.length * 3) / 4;
      if (approxSizeBytes > MAX_VIDEO_BYTES) {
        sendJson(res, 413, {
          error: 'Video file size exceeds maximum limit of 35MB. Please upload a shorter clip.',
        });
        return;
      }

      if (!isCloudinaryConfigured()) {
        sendJson(res, 503, {
          error: 'Cloudinary storage service is not configured on the server.',
        });
        return;
      }

      const uploaded = await uploadDataUriToCloudinary(video, {
        resourceType: 'video',
        folder: 'awareness_movement/videos',
        uploadedBy: caller.uid,
        system: 'awareness_global_movement_video',
      });

      sendJson(res, 200, {
        success: true,
        videoUrl: uploaded.secureUrl,
        cloudinaryPublicId: uploaded.publicId,
        message: 'Video uploaded successfully to Cloudinary.',
      });
      return;
    }

    sendJson(res, 200, {
      success: true,
      videoUrl: video,
      message: 'Video attached successfully.',
    });
  } catch (err) {
    if (err instanceof HttpAuthError) {
      sendJson(res, err.statusCode, { error: err.message });
      return;
    }
    console.warn('[UploadVideo] Error:', sanitizeServerErrorReason(err));
    sendJson(res, 500, {
      error: err instanceof Error && err.message ? err.message : 'Failed to upload video.',
    });
  }
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_JSON_BYTES = 15 * 1024 * 1024;

export async function handleProofUploadImage(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    const body = await readJsonBody<{ image?: unknown }>(req, MAX_IMAGE_JSON_BYTES);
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

export async function handleUploadOrgLogo(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!allowMethods(req, res, ['POST'])) {
    return;
  }

  try {
    const caller = await authenticateRequest(req);
    if (!isTopAdminCaller(caller)) {
      sendJson(res, 403, { error: 'Forbidden. Top Administrator authorization required.' });
      return;
    }

    const body = await readJsonBody<{ image?: unknown }>(req, MAX_IMAGE_JSON_BYTES);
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
    if (approxSizeBytes > MAX_IMAGE_BYTES) {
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
