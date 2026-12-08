export interface CompressedImageResult {
  blob: Blob;
  dataUrl: string;
  sizeKb: number;
}

export interface VideoCompressionResult {
  file: File | Blob;
  wasCompressed: boolean;
  originalSizeMb: number;
  finalSizeMb: number;
  mimeType: string;
}

export function dataUrlToBlob(dataUrl: string): Blob {
  const [header, base64] = dataUrl.split(',');
  const mimeMatch = header.match(/data:([^;]+);base64/);
  const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
  const binary = atob(base64 || '');
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read media blob.'));
    reader.readAsDataURL(blob);
  });
}

export async function compressImageFile(
  file: File,
  maxDimension = 1000,
  quality = 0.78
): Promise<CompressedImageResult> {
  if (file.type === 'image/svg+xml') {
    const dataUrl = await blobToDataUrl(file);
    return {
      blob: file,
      dataUrl,
      sizeKb: Math.max(1, Math.round(file.size / 1024)),
    };
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Invalid image file.'));
      image.src = objectUrl;
    });

    let { width, height } = img;
    if (width > maxDimension || height > maxDimension) {
      if (width > height) {
        height = Math.max(2, Math.round((height * maxDimension) / width));
        width = maxDimension;
      } else {
        width = Math.max(2, Math.round((width * maxDimension) / height));
        height = maxDimension;
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      const dataUrl = await blobToDataUrl(file);
      return { blob: file, dataUrl, sizeKb: Math.max(1, Math.round(file.size / 1024)) };
    }

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, width, height);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Image compression failed.'))),
        'image/jpeg',
        quality
      );
    });

    const dataUrl = await blobToDataUrl(blob);
    return {
      blob,
      dataUrl,
      sizeKb: Math.max(1, Math.round(blob.size / 1024)),
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function getSupportedVideoMimeType(): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  const candidates = [
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm',
    'video/mp4',
  ];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || null;
}

/**
 * Compresses large, high-bitrate short video clips in-browser via Canvas + MediaRecorder
 * so mobile uploads finish much faster. Skips re-encoding for already-compact clips (<= 4 MB)
 * or long clips (> 22s) where direct binary streaming is faster than real-time transcoding.
 */
export async function compressVideoIfNeeded(
  file: File,
  onProgress?: (percent: number) => void
): Promise<VideoCompressionResult> {
  const originalSizeMb = Number((file.size / (1024 * 1024)).toFixed(2));
  const passThrough: VideoCompressionResult = {
    file,
    wasCompressed: false,
    originalSizeMb,
    finalSizeMb: originalSizeMb,
    mimeType: file.type || 'video/mp4',
  };

  // Fast pass-through for small files (<= 4 MB) or large files (> 12 MB, e.g., 32 MB clips):
  // real-time Canvas+MediaRecorder transcoding of large/4K mobile videos risks memory pressure,
  // tab-switch stalls, or audio dropouts; direct signed upload to Cloudinary is faster and safer.
  if (file.size <= 4 * 1024 * 1024 || file.size > 12 * 1024 * 1024) {
    onProgress?.(100);
    return passThrough;
  }

  const mimeType = getSupportedVideoMimeType();
  if (!mimeType || typeof document === 'undefined') {
    onProgress?.(100);
    return passThrough;
  }

  const objectUrl = URL.createObjectURL(file);
  let videoEl: HTMLVideoElement | null = null;
  let audioCtx: AudioContext | null = null;
  let activeTracks: MediaStreamTrack[] = [];
  let rafId = 0;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  try {
    videoEl = document.createElement('video');
    videoEl.preload = 'auto';
    videoEl.playsInline = true;
    videoEl.crossOrigin = 'anonymous';
    videoEl.src = objectUrl;

    await new Promise<void>((resolve, reject) => {
      const onLoaded = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error('Unable to decode video metadata.'));
      };
      const cleanup = () => {
        videoEl?.removeEventListener('loadedmetadata', onLoaded);
        videoEl?.removeEventListener('error', onError);
      };
      videoEl?.addEventListener('loadedmetadata', onLoaded);
      videoEl?.addEventListener('error', onError);
    });

    const duration = Number(videoEl.duration) || 0;
    const srcW = videoEl.videoWidth || 1280;
    const srcH = videoEl.videoHeight || 720;
    const approxBitrate = duration > 0 ? (file.size * 8) / duration : 0;

    // Skip real-time re-encode if duration > 15s, tab is hidden, or video is already compact
    const isAlreadyCompact =
      Math.max(srcW, srcH) <= 720 && approxBitrate > 0 && approxBitrate <= 1_600_000 && file.size <= 8 * 1024 * 1024;
    if (duration <= 0 || duration > 15 || document.hidden || isAlreadyCompact) {
      onProgress?.(100);
      return passThrough;
    }

    const maxSide = 720;
    let targetW = srcW;
    let targetH = srcH;
    if (Math.max(srcW, srcH) > maxSide) {
      if (srcW >= srcH) {
        targetW = maxSide;
        targetH = Math.round((srcH * maxSide) / srcW);
      } else {
        targetH = maxSide;
        targetW = Math.round((srcW * maxSide) / srcH);
      }
    }
    // Ensure even dimensions for encoders
    targetW = Math.max(2, targetW - (targetW % 2));
    targetH = Math.max(2, targetH - (targetH % 2));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx || typeof (canvas as any).captureStream !== 'function') {
      onProgress?.(100);
      return passThrough;
    }

    const canvasStream: MediaStream = (canvas as any).captureStream(24);
    const combinedTracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];
    activeTracks = combinedTracks;

    // Capture audio silently via AudioContext without playing aloud
    let audioPlayable = true;
    try {
      const AudioContextCtor = window.AudioContext || (window as any).webkitAudioContext;
      if (AudioContextCtor) {
        audioCtx = new AudioContextCtor();
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume().catch(() => {});
        }
        const sourceNode = audioCtx.createMediaElementSource(videoEl);
        const destNode = audioCtx.createMediaStreamDestination();
        sourceNode.connect(destNode);
        destNode.stream.getAudioTracks().forEach((t) => combinedTracks.push(t));
      }
    } catch {
      audioPlayable = false;
    }

    const stream = new MediaStream(combinedTracks);
    activeTracks = stream.getTracks();
    const recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: 1_000_000,
      audioBitsPerSecond: 64_000,
    });

    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    const recordedBlob = await new Promise<Blob>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        cancelAnimationFrame(rafId);
        if (timeoutId) clearTimeout(timeoutId);
        if (err) reject(err);
      };

      recorder.onstop = () => {
        if (settled) return;
        settled = true;
        cancelAnimationFrame(rafId);
        if (timeoutId) clearTimeout(timeoutId);
        resolve(new Blob(chunks, { type: mimeType }));
      };

      recorder.onerror = () => finish(new Error('Video compression failed during encoding.'));

      const drawFrame = () => {
        if (!videoEl || settled) return;
        if (videoEl.ended || videoEl.paused) {
          if (recorder.state === 'recording') {
            recorder.stop();
          }
          return;
        }
        ctx.drawImage(videoEl, 0, 0, targetW, targetH);
        if (duration > 0) {
          const pct = Math.min(99, Math.max(1, Math.round((videoEl.currentTime / duration) * 100)));
          onProgress?.(pct);
        }
        rafId = requestAnimationFrame(drawFrame);
      };

      videoEl!.onended = () => {
        onProgress?.(100);
        if (recorder.state === 'recording') {
          recorder.stop();
        }
      };

      const maxWaitMs = Math.min(20000, Math.max(10000, Math.round(duration * 1500)));
      timeoutId = setTimeout(() => {
        if (recorder.state === 'recording') {
          try {
            recorder.stop();
          } catch {
            // ignore
          }
        }
        finish(new Error('Compression timeout'));
      }, maxWaitMs);

      recorder.start(250);
      videoEl!.muted = !audioPlayable;
      videoEl!
        .play()
        .then(() => {
          rafId = requestAnimationFrame(drawFrame);
        })
        .catch(() => {
          // If unmuted autoplay is blocked, retry muted
          videoEl!.muted = true;
          videoEl!
            .play()
            .then(() => {
              rafId = requestAnimationFrame(drawFrame);
            })
            .catch((err) => {
              if (recorder.state === 'recording') recorder.stop();
              finish(err instanceof Error ? err : new Error('Playback blocked'));
            });
        });
    });

    if (recordedBlob.size > 0 && recordedBlob.size < file.size * 0.88) {
      const ext = mimeType.includes('mp4') ? 'mp4' : 'webm';
      const compressedFile = new File(
        [recordedBlob],
        file.name.replace(/\.[^.]+$/, '') + `_compressed.${ext}`,
        { type: mimeType }
      );
      onProgress?.(100);
      return {
        file: compressedFile,
        wasCompressed: true,
        originalSizeMb,
        finalSizeMb: Number((compressedFile.size / (1024 * 1024)).toFixed(2)),
        mimeType,
      };
    }

    onProgress?.(100);
    return passThrough;
  } catch {
    onProgress?.(100);
    return passThrough;
  } finally {
    cancelAnimationFrame(rafId);
    if (timeoutId) clearTimeout(timeoutId);
    activeTracks.forEach((t) => {
      try {
        t.stop();
      } catch {
        // ignore
      }
    });
    if (videoEl) {
      try {
        videoEl.pause();
        videoEl.src = '';
      } catch {
        // ignore
      }
    }
    if (audioCtx) {
      audioCtx.close().catch(() => {});
    }
    URL.revokeObjectURL(objectUrl);
  }
}
