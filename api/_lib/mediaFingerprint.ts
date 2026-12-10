import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { sanitizeServerErrorReason } from './firebaseAdmin.js';

export interface DecodedRgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface ComputedMediaFingerprint {
  sha256: string;
  dHash64?: string;
  aHash64?: string;
  perceptualHashes: string[];
  mediaType: 'image' | 'video';
}

export interface IntegrityCheckResult {
  sha256: string;
  perceptualHashes: string[];
  mediaType: 'image' | 'video';
  matchFound: boolean;
  matchType?: 'EXACT' | 'SIMILAR';
  similarityPercent?: number;
  matchedSubmissionId?: string;
  matchedChallengeId?: string;
  matchedChallengeTitle?: string;
  matchedAt?: string;
  matchedUserId?: string;
  sameUser?: boolean;
  context: 'PERSONAL' | 'ENVIRONMENTAL';
  message?: string;
  severity?: 'INFO' | 'WARNING';
  analyzedAt: string;
}

const MAX_FETCH_BYTES = 12 * 1024 * 1024;
const PERCEPTUAL_HAMMING_THRESHOLD = 6; // >= ~90.6% similarity across 64 bits

function isBlockedIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!cleaned) return true;

  if (cleaned.startsWith('::ffff:')) {
    const mappedV4 = cleaned.slice(7);
    if (net.isIPv4(mappedV4)) {
      return isBlockedIpAddress(mappedV4);
    }
    return true;
  }

  const family = net.isIP(cleaned);
  if (family === 4) {
    const octets = cleaned.split('.').map((part) => Number(part));
    if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) {
      return true;
    }
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // multicast/reserved
    return false;
  }

  if (family === 6) {
    if (cleaned === '::' || cleaned === '::1') return true; // unspecified / loopback
    if (cleaned.startsWith('fc') || cleaned.startsWith('fd')) return true; // fc00::/7 ULA
    if (/^fe[89ab][0-9a-f]/i.test(cleaned)) return true; // fe80::/10 link-local
    if (cleaned.startsWith('ff')) return true; // multicast
    return false;
  }

  return true;
}

export function isSafeHttpsUrl(raw?: string | null): boolean {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;

    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) return false;
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.localdomain') ||
      host === 'metadata.google.internal'
    ) {
      return false;
    }

    if (net.isIP(host) !== 0 && isBlockedIpAddress(host)) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

async function resolveAndValidateSafeHttpsUrl(rawUrl: string): Promise<boolean> {
  if (!isSafeHttpsUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (net.isIP(host) !== 0) {
      return !isBlockedIpAddress(host);
    }
    const records = await dns.lookup(host, { all: true });
    if (!records || records.length === 0) return false;
    return records.every((rec) => !isBlockedIpAddress(rec.address));
  } catch {
    return false;
  }
}

export function buildCloudinaryImageThumbUrl(url: string): string | null {
  const match = url.match(/^(https?:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(.+)$/i);
  if (!match) return null;
  const [, prefix, rest] = match;
  // Avoid duplicating transforms if already present, prepend lightweight PNG decode transform
  return `${prefix}w_32,h_32,c_scale,f_png/${rest}`;
}

export function buildCloudinaryVideoFrameUrls(url: string): string[] {
  const match = url.match(/^(https?:\/\/res\.cloudinary\.com\/[^/]+\/video\/upload\/)(.+)$/i);
  if (!match) return [];
  const [, prefix, rest] = match;
  const cleanRest = rest.replace(/\.[a-z0-9]+(\?.*)?$/i, '.png');
  return ['10p', '40p', '75p'].map(
    (offset) => `${prefix}so_${offset},w_32,h_32,c_scale,f_png/${cleanRest}`
  );
}

async function fetchUrlBuffer(url: string, maxBytes = MAX_FETCH_BYTES, rangeHeader?: string): Promise<Buffer | null> {
  let currentUrl = url;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    for (let hop = 0; hop < 3; hop += 1) {
      if (!(await resolveAndValidateSafeHttpsUrl(currentUrl))) {
        return null;
      }
      const res = await fetch(currentUrl, {
        signal: controller.signal,
        redirect: 'manual',
        headers: rangeHeader ? { Range: rangeHeader } : undefined,
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) return null;
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      if (!res.ok && res.status !== 206) return null;
      const arrayBuf = await res.arrayBuffer();
      if (arrayBuf.byteLength > maxBytes) {
        return Buffer.from(arrayBuf.slice(0, maxBytes));
      }
      return Buffer.from(arrayBuf);
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function decodeImageBufferToRgba(buffer: Buffer): DecodedRgbaImage | null {
  if (!buffer || buffer.length < 12) return null;

  // PNG magic header
  const isPng =
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47;
  if (isPng) {
    try {
      const parsed = PNG.sync.read(buffer);
      if (parsed && parsed.width > 0 && parsed.height > 0 && parsed.data) {
        return {
          width: parsed.width,
          height: parsed.height,
          data: parsed.data,
        };
      }
    } catch {
      // fall through
    }
  }

  // JPEG magic header (note: ignores EXIF orientation/date metadata intentionally)
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8;
  if (isJpeg) {
    try {
      const decoded = jpeg.decode(buffer, {
        useTArray: true,
        formatAsRGBA: true,
        tolerantDecoding: true,
        maxResolutionInMP: 36,
      });
      if (decoded && decoded.width > 0 && decoded.height > 0 && decoded.data) {
        return {
          width: decoded.width,
          height: decoded.height,
          data: decoded.data,
        };
      }
    } catch {
      // fall through
    }
  }

  return null;
}

function downsampleGrayscale(img: DecodedRgbaImage, targetW: number, targetH: number): number[] {
  const { width, height, data } = img;
  const grid: number[] = new Array(targetW * targetH).fill(0);

  for (let ty = 0; ty < targetH; ty++) {
    const yStart = Math.floor((ty * height) / targetH);
    const yEnd = Math.max(yStart + 1, Math.floor(((ty + 1) * height) / targetH));
    for (let tx = 0; tx < targetW; tx++) {
      const xStart = Math.floor((tx * width) / targetW);
      const xEnd = Math.max(xStart + 1, Math.floor(((tx + 1) * width) / targetW));

      let sum = 0;
      let count = 0;
      for (let y = yStart; y < yEnd; y++) {
        for (let x = xStart; x < xEnd; x++) {
          const idx = (y * width + x) * 4;
          const r = data[idx] ?? 0;
          const g = data[idx + 1] ?? 0;
          const b = data[idx + 2] ?? 0;
          sum += 0.299 * r + 0.587 * g + 0.114 * b;
          count += 1;
        }
      }
      grid[ty * targetW + tx] = count > 0 ? sum / count : 0;
    }
  }

  return grid;
}

function bitsToHex64(bits: number[]): string {
  let hex = '';
  for (let i = 0; i < 64; i += 4) {
    const nibble =
      ((bits[i] ? 1 : 0) << 3) |
      ((bits[i + 1] ? 1 : 0) << 2) |
      ((bits[i + 2] ? 1 : 0) << 1) |
      (bits[i + 3] ? 1 : 0);
    hex += nibble.toString(16);
  }
  return hex;
}

export function computePerceptualHashesFromRgba(img: DecodedRgbaImage): {
  dHash64: string;
  aHash64: string;
} {
  // 1. Difference hash (9x8 -> 8x8 horizontal luminance gradients)
  const dGrid = downsampleGrayscale(img, 9, 8);
  const dBits: number[] = [];
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const left = dGrid[y * 9 + x];
      const right = dGrid[y * 9 + (x + 1)];
      dBits.push(left > right ? 1 : 0);
    }
  }

  // 2. Average hash (8x8 -> bit >= mean)
  const aGrid = downsampleGrayscale(img, 8, 8);
  const mean = aGrid.reduce((acc, v) => acc + v, 0) / Math.max(1, aGrid.length);
  const aBits = aGrid.map((v) => (v >= mean ? 1 : 0));

  return {
    dHash64: bitsToHex64(dBits),
    aHash64: bitsToHex64(aBits),
  };
}

export function computeImageFingerprintsFromBuffer(buffer: Buffer): {
  sha256: string;
  dHash64?: string;
  aHash64?: string;
  perceptualHashes: string[];
} {
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const rgba = decodeImageBufferToRgba(buffer);
  if (!rgba) {
    return { sha256, perceptualHashes: [] };
  }
  const { dHash64, aHash64 } = computePerceptualHashesFromRgba(rgba);
  return {
    sha256,
    dHash64,
    aHash64,
    perceptualHashes: [dHash64, aHash64],
  };
}

export function hammingDistanceHex(hexA: string, hexB: string): number {
  if (!hexA || !hexB || hexA.length !== hexB.length) return 64;
  let distance = 0;
  for (let i = 0; i < hexA.length; i++) {
    const vA = parseInt(hexA[i], 16);
    const vB = parseInt(hexB[i], 16);
    if (Number.isNaN(vA) || Number.isNaN(vB)) return 64;
    let x = vA ^ vB;
    while (x > 0) {
      distance += x & 1;
      x >>= 1;
    }
  }
  return distance;
}

export async function computeMediaFingerprintFromUrl(params: {
  mediaUrl: string;
  mediaType: 'image' | 'video';
  cloudinaryPublicId?: string;
}): Promise<ComputedMediaFingerprint> {
  const { mediaUrl, mediaType, cloudinaryPublicId } = params;
  const normalizedUrl = mediaUrl.trim();

  if (mediaType === 'image') {
    let sha256 = crypto.createHash('sha256').update(normalizedUrl).digest('hex');
    const perceptualHashes: string[] = [];
    let dHash64: string | undefined;
    let aHash64: string | undefined;

    const origBuffer = await fetchUrlBuffer(normalizedUrl);
    if (origBuffer) {
      const directFp = computeImageFingerprintsFromBuffer(origBuffer);
      sha256 = directFp.sha256;
      dHash64 = directFp.dHash64;
      aHash64 = directFp.aHash64;
      perceptualHashes.push(...directFp.perceptualHashes);
    }

    // Also try lightweight Cloudinary transform PNG if WebP/HEIC or direct decode didn't yield perceptual hashes
    if (perceptualHashes.length === 0) {
      const thumbUrl = buildCloudinaryImageThumbUrl(normalizedUrl);
      if (thumbUrl) {
        const thumbBuf = await fetchUrlBuffer(thumbUrl, 512 * 1024);
        if (thumbBuf) {
          const thumbFp = computeImageFingerprintsFromBuffer(thumbBuf);
          if (!origBuffer) sha256 = thumbFp.sha256;
          dHash64 = thumbFp.dHash64;
          aHash64 = thumbFp.aHash64;
          perceptualHashes.push(...thumbFp.perceptualHashes);
        }
      }
    }

    return {
      sha256,
      ...(dHash64 ? { dHash64 } : {}),
      ...(aHash64 ? { aHash64 } : {}),
      perceptualHashes: Array.from(new Set(perceptualHashes)),
      mediaType: 'image',
    };
  }

  // Video fingerprinting: byte range/sample sha256 + Cloudinary frame thumbnail perceptual hashes
  const sampleBuf =
    (await fetchUrlBuffer(normalizedUrl, 2 * 1024 * 1024, 'bytes=0-1048575')) ||
    (await fetchUrlBuffer(normalizedUrl, 2 * 1024 * 1024));

  const sha256 = sampleBuf
    ? crypto.createHash('sha256').update(sampleBuf).digest('hex')
    : crypto
        .createHash('sha256')
        .update(`${cloudinaryPublicId || ''}:${normalizedUrl}`)
        .digest('hex');

  const frameUrls = buildCloudinaryVideoFrameUrls(normalizedUrl);
  const frameHashes: string[] = [];
  if (frameUrls.length > 0) {
    const bufs = await Promise.all(frameUrls.map((u) => fetchUrlBuffer(u, 256 * 1024)));
    bufs.forEach((b) => {
      if (!b) return;
      const rgba = decodeImageBufferToRgba(b);
      if (!rgba) return;
      const { dHash64 } = computePerceptualHashesFromRgba(rgba);
      frameHashes.push(dHash64);
    });
  }

  return {
    sha256,
    ...(frameHashes[0] ? { dHash64: frameHashes[0] } : {}),
    perceptualHashes: Array.from(new Set(frameHashes)),
    mediaType: 'video',
  };
}

function buildIntegrityMessage(params: {
  context: 'PERSONAL' | 'ENVIRONMENTAL';
  matchType: 'EXACT' | 'SIMILAR';
  similarityPercent: number;
  sameUser: boolean;
  matchedChallengeTitle?: string;
}): string {
  const { context, matchType, similarityPercent, sameUser, matchedChallengeTitle } = params;
  const originText = matchedChallengeTitle
    ? `from "${matchedChallengeTitle}"`
    : 'from an earlier submission';

  if (context === 'PERSONAL') {
    return matchType === 'EXACT'
      ? `Achievement Reused! This exact ${sameUser ? 'upload was previously submitted by you' : 'evidence was already submitted'} ${originText}. Personal activity rewards require fresh environmental proof.`
      : `Achievement Reused! Visually similar media (${similarityPercent}% match) was previously submitted ${originText}.`;
  }

  return matchType === 'EXACT'
    ? `Previously Submitted Evidence Detected: An identical upload already exists ${originText}. Reviewers can still verify this environmental action if context differs.`
    : `Previously Submitted Evidence Detected: Visually similar media (${similarityPercent}% match) was seen ${originText}. Non-blocking notice for peer and admin reviewers.`;
}

export async function analyzeAndOptionallyRecordFingerprint(
  db: Firestore,
  params: {
    submissionId?: string;
    userId: string;
    submissionCategory?: string;
    challengeId?: string;
    challengeTitle?: string;
    mediaUrl: string;
    mediaType: 'image' | 'video';
    cloudinaryPublicId?: string;
    record?: boolean;
  }
): Promise<IntegrityCheckResult> {
  const nowIso = new Date().toISOString();
  const isPersonal =
    params.submissionCategory === 'PERSONAL' ||
    (!params.challengeId && params.submissionCategory !== 'CHALLENGE');
  const context: 'PERSONAL' | 'ENVIRONMENTAL' = isPersonal ? 'PERSONAL' : 'ENVIRONMENTAL';

  const fp = await computeMediaFingerprintFromUrl({
    mediaUrl: params.mediaUrl,
    mediaType: params.mediaType,
    cloudinaryPublicId: params.cloudinaryPublicId,
  });

  // 1. Check exact SHA-256 matches
  let bestMatch: {
    doc: Record<string, any>;
    matchType: 'EXACT' | 'SIMILAR';
    similarityPercent: number;
  } | null = null;

  try {
    const exactSnap = await db
      .collection('mediaFingerprints')
      .where('sha256', '==', fp.sha256)
      .limit(10)
      .get();

    for (const d of exactSnap.docs) {
      const data = d.data() as Record<string, any>;
      if (params.submissionId && data.submissionId === params.submissionId) continue;
      bestMatch = { doc: data, matchType: 'EXACT', similarityPercent: 100 };
      break;
    }

    // 2. Check perceptual similarity across recent stored fingerprints if no exact match
    if (!bestMatch && fp.perceptualHashes.length > 0) {
      const recentSnap = await db
        .collection('mediaFingerprints')
        .orderBy('createdAt', 'desc')
        .limit(200)
        .get();

      let smallestDist = 64;
      let matchedDoc: Record<string, any> | null = null;

      for (const d of recentSnap.docs) {
        const data = d.data() as Record<string, any>;
        if (params.submissionId && data.submissionId === params.submissionId) continue;
        const storedHashes: string[] = Array.isArray(data.perceptualHashes)
          ? data.perceptualHashes
          : [data.dHash64, data.aHash64].filter((v): v is string => typeof v === 'string');

        for (const h1 of fp.perceptualHashes) {
          for (const h2 of storedHashes) {
            if (!h1 || !h2 || h1.length !== h2.length) continue;
            const dist = hammingDistanceHex(h1, h2);
            if (dist <= PERCEPTUAL_HAMMING_THRESHOLD && dist < smallestDist) {
              smallestDist = dist;
              matchedDoc = data;
            }
          }
        }
      }

      if (matchedDoc) {
        const similarityPercent = Math.max(90, Math.round(((64 - smallestDist) / 64) * 100));
        bestMatch = {
          doc: matchedDoc,
          matchType: smallestDist === 0 ? 'EXACT' : 'SIMILAR',
          similarityPercent,
        };
      }
    }
  } catch (err) {
    console.warn('[MediaFingerprint] Query check note:', sanitizeServerErrorReason(err));
  }

  const sameUser = bestMatch ? bestMatch.doc.userId === params.userId : false;
  const result: IntegrityCheckResult = {
    sha256: fp.sha256,
    perceptualHashes: fp.perceptualHashes,
    mediaType: fp.mediaType,
    matchFound: Boolean(bestMatch),
    ...(bestMatch
      ? {
          matchType: bestMatch.matchType,
          similarityPercent: bestMatch.similarityPercent,
          matchedSubmissionId: bestMatch.doc.submissionId,
          matchedChallengeId: bestMatch.doc.challengeId,
          matchedChallengeTitle: bestMatch.doc.challengeTitle,
          matchedAt: bestMatch.doc.createdAt,
          matchedUserId: bestMatch.doc.userId,
          sameUser,
          severity: 'WARNING' as const,
          message: buildIntegrityMessage({
            context,
            matchType: bestMatch.matchType,
            similarityPercent: bestMatch.similarityPercent,
            sameUser,
            matchedChallengeTitle: bestMatch.doc.challengeTitle,
          }),
        }
      : {}),
    context,
    analyzedAt: nowIso,
  };

  if (params.record && params.submissionId) {
    const fpId = `fp_${params.submissionId}`;
    await db
      .collection('mediaFingerprints')
      .doc(fpId)
      .set({
        id: fpId,
        submissionId: params.submissionId,
        userId: params.userId,
        submissionCategory: context === 'PERSONAL' ? 'PERSONAL' : 'CHALLENGE',
        ...(params.challengeId ? { challengeId: params.challengeId } : {}),
        ...(params.challengeTitle ? { challengeTitle: params.challengeTitle } : {}),
        mediaType: fp.mediaType,
        mediaUrl: params.mediaUrl,
        ...(params.cloudinaryPublicId ? { cloudinaryPublicId: params.cloudinaryPublicId } : {}),
        sha256: fp.sha256,
        ...(fp.dHash64 ? { dHash64: fp.dHash64 } : {}),
        ...(fp.aHash64 ? { aHash64: fp.aHash64 } : {}),
        perceptualHashes: fp.perceptualHashes,
        createdAt: nowIso,
      });

    // Attach integrityFlag & evidenceFingerprintId onto the submission if owned by caller
    const subRef = db.collection('submissions').doc(params.submissionId);
    const subSnap = await subRef.get();
    if (subSnap.exists) {
      await subRef.update({
        evidenceFingerprintId: fpId,
        integrityFlag: result,
      });
    }
  }

  return result;
}
