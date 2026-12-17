import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  SupabaseEvidenceStorage,
  DEFAULT_EVIDENCE_BUCKET,
  MAX_EVIDENCE_OBJECT_BYTES,
  MAX_INLINE_FALLBACK_BYTES,
  buildEvidenceObjectPath,
  sanitizeEvidenceFilename,
} from '../src/storage';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const PROJ_ID = '22222222-2222-4222-8222-222222222222';
const RUN_ID = '33333333-3333-4333-8333-333333333333';

describe('Prompt 92 Phase B — Private Evidence Storage', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('targets canonical private bucket "test-evidence" and builds org-scoped and personal paths', () => {
    expect(DEFAULT_EVIDENCE_BUCKET).toBe('test-evidence');

    const orgPath = buildEvidenceObjectPath({
      organizationId: ORG_ID,
      projectId: PROJ_ID,
      testRunId: RUN_ID,
      filename: '../../etc/passwd screenshot 1.png',
      timestampMs: 1700000000000,
    });
    expect(orgPath).toBe(`org/${ORG_ID}/${PROJ_ID}/${RUN_ID}/1700000000000_passwd_screenshot_1.png`);

    const personalPath = buildEvidenceObjectPath({
      organizationId: null,
      projectId: PROJ_ID,
      testRunId: RUN_ID,
      filename: 'viewport.webp',
      timestampMs: 1700000000000,
    });
    expect(personalPath).toBe(`personal/${PROJ_ID}/${RUN_ID}/1700000000000_viewport.webp`);
    expect(sanitizeEvidenceFilename('..\\..\\secret.png')).toBe('secret.png');
  });

  it('rejects traversal segments, empty buffers, oversized payloads (>10 MiB), and unsafe MIME types', async () => {
    const storage = new SupabaseEvidenceStorage({});

    expect(() =>
      buildEvidenceObjectPath({
        organizationId: ORG_ID,
        projectId: PROJ_ID,
        testRunId: '../escape',
        filename: 'a.png',
      })
    ).toThrow(/Invalid testRunId/);

    await expect(
      storage.uploadScreenshot(RUN_ID, 'empty.png', Buffer.alloc(0), 'image/png', {
        organizationId: ORG_ID,
        projectId: PROJ_ID,
      })
    ).rejects.toThrow(/empty/i);

    await expect(
      storage.uploadScreenshot(RUN_ID, 'xss.svg', Buffer.from('<svg></svg>'), 'image/svg+xml', {
        organizationId: ORG_ID,
        projectId: PROJ_ID,
      })
    ).rejects.toThrow(/Unsupported evidence MIME type/i);

    const oversized = Buffer.alloc(MAX_EVIDENCE_OBJECT_BYTES + 1, 1);
    await expect(
      storage.uploadScreenshot(RUN_ID, 'huge.png', oversized, 'image/png', {
        organizationId: ORG_ID,
        projectId: PROJ_ID,
      })
    ).rejects.toThrow(/exceeds maximum object size/i);
  });

  it('never calls getPublicUrl() and returns private object key on live upload', async () => {
    const getPublicUrl = vi.fn(() => ({ data: { publicUrl: 'https://should-never-be-called.example' } }));
    const upload = vi.fn(async (key: string) => ({ data: { path: key }, error: null }));
    const from = vi.fn(() => ({ upload, getPublicUrl }));

    const storage = new SupabaseEvidenceStorage({ storage: { from } });
    const res = await storage.uploadScreenshot(RUN_ID, 'shot.png', Buffer.from('pngbytes'), 'image/png', {
      organizationId: ORG_ID,
      projectId: PROJ_ID,
    });

    expect(from).toHaveBeenCalledWith('test-evidence');
    expect(upload).toHaveBeenCalledTimes(1);
    const [uploadedKey] = upload.mock.calls[0];
    expect(uploadedKey).toMatch(new RegExp(`^org/${ORG_ID}/${PROJ_ID}/${RUN_ID}/\\d+_shot\\.png$`));
    expect(getPublicUrl).not.toHaveBeenCalled();
    expect(res.uploaded).toBe(true);
    expect(res.publicUrl).toBeUndefined();
    expect(res.storagePath).toBe(`test-evidence/${uploadedKey}`);
  });

  it('suppresses inline base64 fallback in production and caps dev inline fallback at 128 KiB', async () => {
    const failingFrom = vi.fn(() => ({
      upload: vi.fn(async () => ({ data: null, error: { message: 'bucket unavailable' } })),
    }));
    const storage = new SupabaseEvidenceStorage({ storage: { from: failingFrom } });

    (process.env as Record<string, string>).NODE_ENV = 'production';
    const prodRes = await storage.uploadScreenshot(RUN_ID, 'shot.png', Buffer.from('small-png'), 'image/png', {
      organizationId: ORG_ID,
      projectId: PROJ_ID,
    });
    expect(prodRes.uploaded).toBe(false);
    expect(prodRes.storagePath).toBe('unavailable://storage_upload_failed');
    expect(prodRes.publicUrl).toBeUndefined();

    (process.env as Record<string, string>).NODE_ENV = 'test';
    const tooLargeForInline = Buffer.alloc(MAX_INLINE_FALLBACK_BYTES + 1, 2);
    const devOverCap = await storage.uploadScreenshot(RUN_ID, 'big.png', tooLargeForInline, 'image/png', {
      organizationId: ORG_ID,
      projectId: PROJ_ID,
    });
    expect(devOverCap.uploaded).toBe(false);
    expect(devOverCap.storagePath).toBe('unavailable://inline_cap_exceeded');
    expect(devOverCap.publicUrl).toBeUndefined();

    const smallRes = await storage.uploadScreenshot(RUN_ID, 'ok.png', Buffer.from('ok'), 'image/png', {
      organizationId: ORG_ID,
      projectId: PROJ_ID,
    });
    expect(smallRes.uploaded).toBe(false);
    expect(smallRes.storagePath).toMatch(/^inline:\/\/org\//);
    expect(smallRes.publicUrl).toMatch(/^data:image\/png;base64,/);
  });
});
