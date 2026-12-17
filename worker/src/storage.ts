// ==============================================================================
// Sculra Evidence Storage Adapter (worker/src/storage.ts)
// ==============================================================================
// Uploads binary evidence (screenshots, traces) strictly into the private
// Supabase Storage `test-evidence` bucket under tenant/project-scoped keys,
// with bounded MIME/size enforcement and no public bucket URLs.

import * as fs from 'fs';
import * as path from 'path';

export const DEFAULT_EVIDENCE_BUCKET = 'test-evidence';
export const MAX_EVIDENCE_OBJECT_BYTES = 10 * 1024 * 1024; // 10 MiB per object
export const MAX_INLINE_FALLBACK_BYTES = 128 * 1024; // 128 KiB dev/test-only inline cap

export const ALLOWED_EVIDENCE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/json',
  'text/plain',
]);

const SAFE_ID_SEGMENT = /^[a-zA-Z0-9_-]{1,64}$/;

export interface EvidenceUploadContext {
  organizationId?: string | null;
  projectId?: string | null;
  allowInlineFallback?: boolean;
}

export interface StorageUploadResult {
  storagePath: string;
  bucket?: string;
  uploaded?: boolean;
  /**
   * Populated only for non-production bounded inline fallback or local filesystem mode.
   * Live private `test-evidence` uploads intentionally omit `publicUrl` because objects
   * must be served via per-session short-lived signed URLs.
   */
  publicUrl?: string;
  error?: string;
}

export interface IEvidenceStorage {
  uploadScreenshot(
    testRunId: string,
    filename: string,
    buffer: Buffer,
    contentType?: string,
    context?: EvidenceUploadContext
  ): Promise<StorageUploadResult>;
}

export function normalizeEvidenceMimeType(contentType?: string): string {
  return (contentType || 'image/png').split(';')[0].trim().toLowerCase();
}

export function sanitizeEvidenceFilename(filename: string): string {
  const base = path.posix.basename(String(filename || '').replace(/\\/g, '/'));
  const cleaned = base
    .replace(/\.\./g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '');
  if (!cleaned) {
    return 'artifact.bin';
  }
  return cleaned.slice(0, 120);
}

function assertSafePathSegment(label: string, value: string): void {
  if (
    !value ||
    value.includes('..') ||
    value.includes('/') ||
    value.includes('\\') ||
    !SAFE_ID_SEGMENT.test(value)
  ) {
    throw new Error(`Invalid ${label} path segment for evidence storage.`);
  }
}

export function buildEvidenceObjectPath(params: {
  organizationId?: string | null;
  projectId?: string | null;
  testRunId: string;
  filename: string;
  timestampMs?: number;
}): string {
  const ts = params.timestampMs ?? Date.now();
  const safeFilename = sanitizeEvidenceFilename(params.filename);
  assertSafePathSegment('testRunId', params.testRunId);

  const orgId = params.organizationId ? String(params.organizationId).trim() : null;
  const projId = params.projectId ? String(params.projectId).trim() : null;

  if (orgId) {
    assertSafePathSegment('organizationId', orgId);
  }
  if (projId) {
    assertSafePathSegment('projectId', projId);
  }

  if (projId && orgId) {
    return `org/${orgId}/${projId}/${params.testRunId}/${ts}_${safeFilename}`;
  }
  if (projId) {
    return `personal/${projId}/${params.testRunId}/${ts}_${safeFilename}`;
  }
  return `${params.testRunId}/${ts}_${safeFilename}`;
}

export function validateEvidencePayload(
  buffer: Buffer,
  contentType?: string
): { mimeType: string; sizeBytes: number } {
  const mimeType = normalizeEvidenceMimeType(contentType);
  if (!ALLOWED_EVIDENCE_MIME_TYPES.has(mimeType)) {
    throw new Error(
      `Unsupported evidence MIME type "${mimeType}". Allowed: ${Array.from(ALLOWED_EVIDENCE_MIME_TYPES).join(', ')}`
    );
  }
  if (!Buffer.isBuffer(buffer)) {
    throw new Error('Evidence payload must be a valid Buffer.');
  }
  if (buffer.byteLength === 0) {
    throw new Error('Evidence payload cannot be empty.');
  }
  if (buffer.byteLength > MAX_EVIDENCE_OBJECT_BYTES) {
    throw new Error(
      `Evidence payload (${buffer.byteLength} bytes) exceeds maximum object size of ${MAX_EVIDENCE_OBJECT_BYTES} bytes.`
    );
  }
  return { mimeType, sizeBytes: buffer.byteLength };
}

export class SupabaseEvidenceStorage implements IEvidenceStorage {
  private supabaseClient: any;
  private bucketName: string;

  constructor(supabaseClient: any, bucketName = DEFAULT_EVIDENCE_BUCKET) {
    this.supabaseClient = supabaseClient;
    this.bucketName = bucketName;
  }

  async uploadScreenshot(
    testRunId: string,
    filename: string,
    buffer: Buffer,
    contentType = 'image/png',
    context?: EvidenceUploadContext
  ): Promise<StorageUploadResult> {
    const { mimeType, sizeBytes } = validateEvidencePayload(buffer, contentType);
    const objectKey = buildEvidenceObjectPath({
      organizationId: context?.organizationId,
      projectId: context?.projectId,
      testRunId,
      filename,
    });

    let uploadErrorMessage = 'Supabase storage client unavailable';

    try {
      if (this.supabaseClient?.storage) {
        const { data, error } = await this.supabaseClient.storage
          .from(this.bucketName)
          .upload(objectKey, buffer, {
            contentType: mimeType,
            upsert: true,
          });

        if (!error) {
          const uploadedKey = typeof data?.path === 'string' && data.path.length > 0 ? data.path : objectKey;
          const fullStoragePath = uploadedKey.startsWith(`${this.bucketName}/`)
            ? uploadedKey
            : `${this.bucketName}/${uploadedKey}`;

          return {
            storagePath: fullStoragePath,
            bucket: this.bucketName,
            uploaded: true,
          };
        }
        uploadErrorMessage = error.message || 'Unknown Supabase Storage upload failure';
      }
    } catch (err: any) {
      uploadErrorMessage = err?.message || 'Storage upload threw unexpected error';
      console.warn('[Storage Warning]: Failed uploading to private test-evidence bucket.', uploadErrorMessage);
    }

    const allowInline =
      context?.allowInlineFallback !== undefined
        ? context.allowInlineFallback
        : process.env.NODE_ENV !== 'production';

    if (!allowInline) {
      return {
        storagePath: 'unavailable://storage_upload_failed',
        bucket: this.bucketName,
        uploaded: false,
        error: uploadErrorMessage,
      };
    }

    if (sizeBytes > MAX_INLINE_FALLBACK_BYTES) {
      return {
        storagePath: 'unavailable://inline_cap_exceeded',
        bucket: this.bucketName,
        uploaded: false,
        error: `Inline evidence fallback capped at ${MAX_INLINE_FALLBACK_BYTES} bytes`,
      };
    }

    const base64 = buffer.toString('base64');
    return {
      storagePath: `inline://${objectKey}`,
      bucket: this.bucketName,
      uploaded: false,
      publicUrl: `data:${mimeType};base64,${base64}`,
      error: uploadErrorMessage,
    };
  }
}

export class LocalEvidenceStorage implements IEvidenceStorage {
  private baseDir: string;

  constructor(baseDir = path.join(process.cwd(), '.storage', DEFAULT_EVIDENCE_BUCKET)) {
    this.baseDir = baseDir;
    try {
      if (!fs.existsSync(this.baseDir)) {
        fs.mkdirSync(this.baseDir, { recursive: true });
      }
    } catch {
      // ignore local directory errors
    }
  }

  async uploadScreenshot(
    testRunId: string,
    filename: string,
    buffer: Buffer,
    contentType = 'image/png',
    context?: EvidenceUploadContext
  ): Promise<StorageUploadResult> {
    const { mimeType, sizeBytes } = validateEvidencePayload(buffer, contentType);
    const objectKey = buildEvidenceObjectPath({
      organizationId: context?.organizationId,
      projectId: context?.projectId,
      testRunId,
      filename,
    });
    const safeDiskName = objectKey.replace(/\//g, '_');
    const filePath = path.join(this.baseDir, safeDiskName);

    try {
      fs.writeFileSync(filePath, buffer);
    } catch {
      // fallback to bounded inline if permitted
    }

    const allowInline =
      context?.allowInlineFallback !== undefined
        ? context.allowInlineFallback
        : process.env.NODE_ENV !== 'production';

    if (allowInline && sizeBytes <= MAX_INLINE_FALLBACK_BYTES) {
      const base64 = buffer.toString('base64');
      return {
        storagePath: filePath,
        bucket: DEFAULT_EVIDENCE_BUCKET,
        uploaded: true,
        publicUrl: `data:${mimeType};base64,${base64}`,
      };
    }

    return {
      storagePath: filePath,
      bucket: DEFAULT_EVIDENCE_BUCKET,
      uploaded: true,
    };
  }
}
