import type { TestEvidence } from '@/lib/demoData';
import { getSupabaseUserClient } from '@/lib/supabase';
import {
  EVIDENCE_BUCKET_NAME,
  EVIDENCE_SIGNED_URL_TTL_SECONDS,
  getConfiguredSupabaseOrigin,
  sanitizeEvidenceImageUrl,
} from './evidence-url';

export {
  EVIDENCE_BUCKET_NAME,
  EVIDENCE_SIGNED_URL_TTL_SECONDS,
  getConfiguredSupabaseOrigin,
  sanitizeEvidenceImageUrl,
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_OBJECT_BASENAME = /^[a-zA-Z0-9._-]+$/;

export interface EvidenceProjectOwnership {
  id: string;
  organizationId?: string | null;
  runId?: string;
}

/**
 * Extracts and strictly validates a relative object key inside the private `test-evidence` bucket.
 * Rejects path traversal, arbitrary URLs, legacy un-scoped keys, and keys whose tenant/project
 * prefix does not match the authorized project's ownership.
 */
export function resolveEvidenceObjectKey(
  storagePath: string | null | undefined,
  project: EvidenceProjectOwnership
): string | null {
  if (!storagePath || typeof storagePath !== 'string') {
    return null;
  }

  const trimmed = storagePath.trim();
  if (
    !trimmed ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('inline://') ||
    trimmed.startsWith('unavailable://') ||
    trimmed.startsWith('rejected://') ||
    trimmed.startsWith('data:')
  ) {
    return null;
  }

  const relative = trimmed.startsWith(`${EVIDENCE_BUCKET_NAME}/`)
    ? trimmed.slice(EVIDENCE_BUCKET_NAME.length + 1)
    : trimmed;

  const segments = relative.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return null;
  }

  if (segments[0] === 'org') {
    if (segments.length < 5) return null;
    const [, orgId, projId, runId, filename] = segments;
    if (!UUID_PATTERN.test(orgId) || !UUID_PATTERN.test(projId) || !UUID_PATTERN.test(runId)) {
      return null;
    }
    if (!SAFE_OBJECT_BASENAME.test(filename)) {
      return null;
    }
    if (!project.organizationId || project.organizationId !== orgId || project.id !== projId) {
      return null;
    }
    if (project.runId && project.runId !== runId) {
      return null;
    }
    return relative;
  }

  if (segments[0] === 'personal') {
    if (segments.length < 4) return null;
    const [, projId, runId, filename] = segments;
    if (!UUID_PATTERN.test(projId) || !UUID_PATTERN.test(runId)) {
      return null;
    }
    if (!SAFE_OBJECT_BASENAME.test(filename)) {
      return null;
    }
    if (project.organizationId || project.id !== projId) {
      return null;
    }
    if (project.runId && project.runId !== runId) {
      return null;
    }
    return relative;
  }

  return null;
}

/**
 * Mints a short-lived (300s) signed download URL for a single verified evidence record.
 */
export async function createSignedEvidenceDownloadUrl(
  clerkToken: string,
  evidence: Pick<TestEvidence, 'id' | 'projectId' | 'storagePath'>,
  project: EvidenceProjectOwnership,
  ttlSeconds = EVIDENCE_SIGNED_URL_TTL_SECONDS
): Promise<{ signedUrl: string | null; reason?: string }> {
  if (evidence.projectId !== project.id) {
    return { signedUrl: null, reason: 'EVIDENCE_PROJECT_MISMATCH' };
  }

  const objectKey = resolveEvidenceObjectKey(evidence.storagePath, project);
  if (!objectKey) {
    return { signedUrl: null, reason: 'INVALID_OR_UNOWNED_STORAGE_PATH' };
  }

  const supabase = getSupabaseUserClient(clerkToken);
  if (!supabase?.storage) {
    return { signedUrl: null, reason: 'STORAGE_CLIENT_UNAVAILABLE' };
  }

  const { data, error } = await supabase.storage
    .from(EVIDENCE_BUCKET_NAME)
    .createSignedUrl(objectKey, ttlSeconds);

  if (error || !data?.signedUrl) {
    return { signedUrl: null, reason: error?.message || 'SIGNED_URL_GENERATION_FAILED' };
  }

  const safeUrl = sanitizeEvidenceImageUrl(data.signedUrl, { allowBoundedInline: false });
  if (!safeUrl) {
    return { signedUrl: null, reason: 'UNSAFE_SIGNED_URL_ORIGIN' };
  }

  return { signedUrl: safeUrl };
}

/**
 * Enriches screenshot/visual evidence records with short-lived per-session signed URLs
 * and strips untrusted or oversized non-raster payloads from `signedUrl`.
 */
export async function attachSignedEvidenceUrls(
  clerkToken: string,
  evidenceList: TestEvidence[],
  project: EvidenceProjectOwnership,
  ttlSeconds = EVIDENCE_SIGNED_URL_TTL_SECONDS
): Promise<TestEvidence[]> {
  const candidates = evidenceList.map((item) => ({
    item,
    objectKey:
      item.projectId === project.id ? resolveEvidenceObjectKey(item.storagePath, project) : null,
  }));

  const hasSignableObject = candidates.some((entry) => entry.objectKey !== null);
  let supabase: ReturnType<typeof getSupabaseUserClient> | null = null;
  if (hasSignableObject) {
    try {
      supabase = getSupabaseUserClient(clerkToken);
    } catch {
      supabase = null;
    }
  }

  return Promise.all(
    candidates.map(async ({ item, objectKey }) => {
      if (objectKey && supabase?.storage) {
        try {
          const { data, error } = await supabase.storage
            .from(EVIDENCE_BUCKET_NAME)
            .createSignedUrl(objectKey, ttlSeconds);

          if (!error && data?.signedUrl) {
            const safeSigned = sanitizeEvidenceImageUrl(data.signedUrl, {
              allowBoundedInline: false,
            });
            if (safeSigned) {
              return { ...item, signedUrl: safeSigned };
            }
          }
        } catch {
          // Non-fatal: fall through to null or bounded inline preview
        }
      }

      const inlinePreview =
        item.storagePath?.startsWith('inline://') && item.message
          ? sanitizeEvidenceImageUrl(item.message, { allowBoundedInline: true })
          : null;

      return {
        ...item,
        signedUrl: inlinePreview,
      };
    })
  );
}
