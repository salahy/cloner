import type { MediaAsset, MediaKind } from '@cloner/shared';
import { api, ApiError } from '../api/client';

/** Blobs/files larger than 4 MB use chunked streaming uploads instead of a single multipart body. */
export const CHUNKED_UPLOAD_THRESHOLD_BYTES = 4 * 1024 * 1024;
/** Fallback chunk size if server omits chunkSizeBytes (5 MB). */
export const DEFAULT_CHUNK_SIZE_BYTES = 5 * 1024 * 1024;
/** Maximum retry attempts per chunk on transient failure. */
export const MAX_CHUNK_UPLOAD_RETRIES = 2;

export interface ChunkedUploadProgress {
  partNumber: number;
  totalParts: number;
  uploadedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface UploadBlobChunkedOptions {
  sessionId: string;
  blob: Blob;
  filename: string;
  kind: MediaKind;
  mimeType?: string;
  durationMs?: number;
  capturedAtMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: ChunkedUploadProgress) => void;
}

export interface UploadMediaSmartOptions extends UploadBlobChunkedOptions {
  label?: string;
  timestampMs?: number;
  thresholdBytes?: number;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

/** Determine whether a chunk PUT failure is transient and safe to retry. */
function isRetryableChunkError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (err instanceof ApiError) {
    // Retry network/timeout (0), rate-limited (429), or 5xx server failures.
    // Do not retry auth/permission/validation/payload-limit 4xx errors.
    return err.status === 0 || err.status === 429 || err.status >= 500;
  }
  return true;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('Upload aborted', 'AbortError'));
    };
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Upload a single chunk part with bounded retries on transient errors.
 */
export async function uploadChunkWithRetry(params: {
  sessionId: string;
  uploadId: string;
  partNumber: number;
  chunk: Blob;
  maxRetries?: number;
  retryDelayMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  const maxRetries = Math.max(0, params.maxRetries ?? MAX_CHUNK_UPLOAD_RETRIES);
  const baseDelayMs = Math.max(0, params.retryDelayMs ?? 300);

  let attempt = 0;
  while (true) {
    if (params.signal?.aborted) {
      throw new DOMException('Upload aborted', 'AbortError');
    }
    try {
      await api.uploadMediaChunk(
        params.sessionId,
        params.uploadId,
        params.partNumber,
        params.chunk,
        { signal: params.signal }
      );
      return;
    } catch (err) {
      if (attempt >= maxRetries || !isRetryableChunkError(err)) {
        throw err;
      }
      attempt += 1;
      await sleep(baseDelayMs * attempt, params.signal);
    }
  }
}

/**
 * Uploads a Blob/File in sequential 5 MB (server-negotiated) raw octet-stream chunks
 * with progress reporting, per-chunk retry (up to 2 retries), and automatic
 * DELETE cleanup on failure or abort.
 */
export async function uploadBlobInChunks(
  options: UploadBlobChunkedOptions
): Promise<MediaAsset> {
  const {
    sessionId,
    blob,
    filename,
    kind,
    mimeType = blob.type || 'application/octet-stream',
    durationMs,
    capturedAtMs,
    maxRetries = MAX_CHUNK_UPLOAD_RETRIES,
    retryDelayMs = 300,
    signal,
    onProgress,
  } = options;

  if (signal?.aborted) {
    throw new DOMException('Upload aborted', 'AbortError');
  }

  const init = await api.initChunkedMediaUpload(sessionId, {
    kind,
    filename,
    mimeType,
    durationMs,
    capturedAtMs,
  });

  const { uploadId } = init;
  const chunkSizeBytes =
    init.chunkSizeBytes > 0 ? init.chunkSizeBytes : DEFAULT_CHUNK_SIZE_BYTES;

  try {
    if (init.maxTotalBytes > 0 && blob.size > init.maxTotalBytes) {
      const limitMb = Math.round(init.maxTotalBytes / (1024 * 1024));
      throw new Error(
        `Media file "${filename}" exceeds the ${limitMb} MB server upload limit.`
      );
    }

    const totalParts = Math.max(1, Math.ceil(blob.size / chunkSizeBytes));
    let uploadedBytes = 0;

    for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
      const start = (partNumber - 1) * chunkSizeBytes;
      const end = Math.min(blob.size, start + chunkSizeBytes);
      const partBlob = blob.slice(start, end);

      await uploadChunkWithRetry({
        sessionId,
        uploadId,
        partNumber,
        chunk: partBlob,
        maxRetries,
        retryDelayMs,
        signal,
      });

      uploadedBytes = end;
      const percent =
        blob.size > 0
          ? Math.min(100, Math.round((uploadedBytes / blob.size) * 100))
          : 100;
      onProgress?.({
        partNumber,
        totalParts,
        uploadedBytes,
        totalBytes: blob.size,
        percent,
      });
    }

    const completed = await api.completeChunkedMediaUpload(sessionId, uploadId, {
      totalParts,
      durationMs,
    });
    return completed.asset;
  } catch (err) {
    // Always clean up staged server chunks on failure or abort.
    await api.abortChunkedMediaUpload(sessionId, uploadId).catch(() => {
      // Best-effort cleanup; preserve original upload failure
    });
    throw err;
  }
}

/**
 * Automatically selects chunked streaming upload for media > 4 MB and standard
 * multipart upload for small blobs/files (<= 4 MB).
 */
export async function uploadMediaSmart(
  options: UploadMediaSmartOptions
): Promise<MediaAsset> {
  const threshold = options.thresholdBytes ?? CHUNKED_UPLOAD_THRESHOLD_BYTES;
  if (options.blob.size > threshold) {
    return uploadBlobInChunks(options);
  }
  return api.uploadMedia(options.sessionId, options.blob, options.filename, {
    kind: options.kind,
    durationMs: options.durationMs,
    timestampMs: options.timestampMs ?? options.capturedAtMs,
    label: options.label,
  });
}
