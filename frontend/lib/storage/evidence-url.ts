export const EVIDENCE_BUCKET_NAME = 'test-evidence';
export const EVIDENCE_SIGNED_URL_TTL_SECONDS = 300;
const MAX_SAFE_INLINE_DATA_URL_LENGTH = 190_000; // ~128 KiB base64 payload

const SAFE_INLINE_IMAGE_DATA_URL = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

export function getConfiguredSupabaseOrigin(): string | null {
  const raw = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * Validates that an image URL rendered by UI `<img src>` is either a signed Supabase URL
 * for the `test-evidence` bucket, an internal evidence route, or a strictly bounded non-SVG
 * raster inline fallback (`<= 128 KiB`). Arbitrary external http(s) URLs from untrusted
 * evidence records are rejected.
 */
export function sanitizeEvidenceImageUrl(
  candidate: string | null | undefined,
  options?: { expectedOrigin?: string | null; allowBoundedInline?: boolean }
): string | null {
  if (!candidate || typeof candidate !== 'string') {
    return null;
  }

  const trimmed = candidate.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('/api/test-runs/')) {
    return trimmed;
  }

  if (options?.allowBoundedInline !== false && trimmed.startsWith('data:')) {
    if (
      trimmed.length <= MAX_SAFE_INLINE_DATA_URL_LENGTH &&
      SAFE_INLINE_IMAGE_DATA_URL.test(trimmed)
    ) {
      return trimmed;
    }
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }

  const configuredOrigin = options?.expectedOrigin ?? getConfiguredSupabaseOrigin();
  if (configuredOrigin && parsed.origin !== configuredOrigin) {
    return null;
  }

  if (
    !parsed.pathname.includes(`/storage/v1/object/sign/${EVIDENCE_BUCKET_NAME}/`) &&
    !(parsed.searchParams.has('token') && parsed.pathname.includes(EVIDENCE_BUCKET_NAME))
  ) {
    return null;
  }

  return parsed.toString();
}
