import process from 'node:process';
import { v2 as cloudinary } from 'cloudinary';
import { HttpAuthError, type ApiRequest } from './notificationAuth.js';

export type UploadResourceType = 'image' | 'video';
export type UploadFolderType = 'proof' | 'community' | 'profile' | 'brand';

export interface CloudinaryEnvConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
}

export interface SignedUploadPayload {
  configured: true;
  cloudName: string;
  apiKey: string;
  timestamp: number;
  signature: string;
  folder: string;
  resourceType: UploadResourceType;
}

export interface CloudinaryUploadResult {
  secureUrl: string;
  publicId: string;
}

export function getCloudinaryConfig(): CloudinaryEnvConfig | null {
  const cloudName = (process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const apiKey = (process.env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = (process.env.CLOUDINARY_API_SECRET || '').trim();
  if (!cloudName || !apiKey || !apiSecret) {
    return null;
  }
  return { cloudName, apiKey, apiSecret };
}

export function isCloudinaryConfigured(): boolean {
  return getCloudinaryConfig() !== null;
}

export function ensureCloudinaryConfigured(): CloudinaryEnvConfig {
  const config = getCloudinaryConfig();
  if (!config) {
    throw new HttpAuthError(
      503,
      'Cloudinary storage service is not configured on the server. Please set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.'
    );
  }
  cloudinary.config({
    cloud_name: config.cloudName,
    api_key: config.apiKey,
    api_secret: config.apiSecret,
    secure: true,
  });
  return config;
}

export function resolveUploadFolder(
  resourceType: UploadResourceType,
  folderType?: string
): string {
  if (resourceType === 'video') {
    return 'awareness_movement/videos';
  }
  if (folderType === 'community') return 'awareness_movement/community';
  if (folderType === 'profile') return 'awareness_movement/profiles';
  if (folderType === 'brand') return 'awareness_movement/brand';
  return 'awareness_movement/proofs';
}

export function signCloudinaryUpload(
  resourceType: UploadResourceType,
  folderType?: string
): SignedUploadPayload {
  const config = ensureCloudinaryConfigured();
  const folder = resolveUploadFolder(resourceType, folderType);
  const timestamp = Math.round(Date.now() / 1000);
  const signature = cloudinary.utils.api_sign_request(
    { folder, timestamp },
    config.apiSecret
  );

  return {
    configured: true,
    cloudName: config.cloudName,
    apiKey: config.apiKey,
    timestamp,
    signature,
    folder,
    resourceType,
  };
}

export async function readRawBodyBuffer(req: ApiRequest, maxBytes: number): Promise<Buffer> {
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) {
      throw new HttpAuthError(413, 'Uploaded file exceeds maximum allowed size limit.');
    }
    return req.body;
  }

  if (req.body instanceof Uint8Array) {
    const buf = Buffer.from(req.body);
    if (buf.length > maxBytes) {
      throw new HttpAuthError(413, 'Uploaded file exceeds maximum allowed size limit.');
    }
    return buf;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        reject(new HttpAuthError(413, 'Uploaded file exceeds maximum allowed size limit.'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve());
    req.on('error', (err) => reject(err));
  });

  return Buffer.concat(chunks);
}

export async function uploadBufferToCloudinary(
  buffer: Buffer,
  options: {
    resourceType: UploadResourceType;
    folder: string;
    uploadedBy: string;
    system?: string;
  }
): Promise<CloudinaryUploadResult> {
  ensureCloudinaryConfigured();

  return new Promise<CloudinaryUploadResult>((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: options.folder,
        resource_type: options.resourceType,
        ...(options.resourceType === 'image'
          ? { transformation: [{ quality: 'auto', fetch_format: 'auto' }] }
          : {}),
        context: {
          uploadedBy: options.uploadedBy,
          system: options.system || 'awareness_global_movement',
        },
      },
      (err, result) => {
        if (err || !result?.secure_url) {
          reject(
            new Error(err?.message || `Cloudinary ${options.resourceType} stream upload failed.`)
          );
        } else {
          resolve({
            secureUrl: result.secure_url,
            publicId: result.public_id,
          });
        }
      }
    );
    uploadStream.end(buffer);
  });
}

export async function uploadDataUriToCloudinary(
  dataUri: string,
  options: {
    resourceType: UploadResourceType;
    folder: string;
    uploadedBy: string;
    system?: string;
    allowedFormats?: string[];
    transformAuto?: boolean;
  }
): Promise<CloudinaryUploadResult> {
  ensureCloudinaryConfigured();

  const uploadRes = await cloudinary.uploader.upload(dataUri, {
    folder: options.folder,
    resource_type: options.resourceType,
    ...(options.allowedFormats ? { allowed_formats: options.allowedFormats } : {}),
    ...(options.transformAuto
      ? { transformation: [{ quality: 'auto', fetch_format: 'auto' }] }
      : {}),
    context: {
      uploadedBy: options.uploadedBy,
      system: options.system || 'awareness_global_movement',
    },
  });

  if (!uploadRes?.secure_url) {
    throw new Error('Cloudinary upload did not return a secure URL.');
  }

  return {
    secureUrl: uploadRes.secure_url,
    publicId: uploadRes.public_id,
  };
}

export function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
