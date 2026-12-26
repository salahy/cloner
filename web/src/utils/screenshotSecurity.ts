const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_UPLOADS_PATH_RE = /^\/uploads\/[A-Za-z0-9._/-]+$/;
const RAW_BASE64_RE = /^[A-Za-z0-9+/=\s]{16,}$/;

/**
 * Only allow raster data URLs or same-origin /uploads/ paths (no external http(s)://,
 * protocol-relative //host, or SVG data URIs) so agent output cannot leak data via image beacons.
 */
export function normalizeScreenshotSrc(content: string): string | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return trimmed;
  }
  if (
    SAFE_UPLOADS_PATH_RE.test(trimmed) &&
    !trimmed.startsWith('//') &&
    !trimmed.includes('..')
  ) {
    return trimmed;
  }
  if (RAW_BASE64_RE.test(trimmed)) {
    return `data:image/png;base64,${trimmed.replace(/\s+/g, '')}`;
  }
  return null;
}
