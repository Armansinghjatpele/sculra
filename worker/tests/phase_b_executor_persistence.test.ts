import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CancellationToken } from '../src/types';
import { IEvidenceStorage, StorageUploadResult } from '../src/storage';

const mockRun = vi.fn();

vi.mock('../src/runner', () => ({
  BrowserRunner: vi.fn().mockImplementation(() => ({
    run: mockRun,
  })),
}));

import { JobExecutor } from '../src/executor';

function createMockSupabase(options: { failScreenshotDbInserts?: boolean } = {}) {
  const insertedEvidence: any[] = [];
  const runUpdates: any[] = [];

  const from = vi.fn((table: string) => {
    const chain: any = {
      _table: table,
      select: vi.fn(() => chain),
      eq: vi.fn(() => chain),
      neq: vi.fn(() => chain),
      in: vi.fn(() => chain),
      order: vi.fn(() => chain),
      limit: vi.fn(() => chain),
      single: vi.fn(async () => {
        if (table === 'test_runs') {
          return {
            data: {
              id: 'run-ev-1',
              project_id: 'proj-ev-1',
              status: 'queued',
              projects: {
                id: 'proj-ev-1',
                organization_id: 'org-ev-1',
                source_type: 'website',
                source_url: 'https://example.com',
              },
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }),
      maybeSingle: vi.fn(async () => ({ data: null, error: null })),
      insert: vi.fn(async (payload: any) => {
        if (table === 'test_evidence') {
          insertedEvidence.push(payload);
          if (options.failScreenshotDbInserts && payload.type === 'screenshot') {
            return { error: { message: 'simulated test_evidence DB write failure' } };
          }
        }
        return { data: payload, error: null };
      }),
      update: vi.fn((payload: any) => {
        if (table === 'test_runs') {
          runUpdates.push(payload);
        }
        return chain;
      }),
      then: (resolve: any) => resolve({ data: [], error: null }),
    };
    return chain;
  });

  return { client: { from } as any, insertedEvidence, runUpdates };
}

function makeScreenshots(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    title: `Step ${idx + 1}`,
    buffer: Buffer.from(`png-bytes-${idx + 1}`),
    mimeType: 'image/png',
  }));
}

describe('Prompt 93 Phase B — JobExecutor Evidence Persistence Integrity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports evidenceStatus=FAILED with degradation observation when all uploads fail, without falsifying test verdict', async () => {
    const db = createMockSupabase();
    mockRun.mockResolvedValue({
      status: 'passed',
      durationMs: 500,
      finalUrl: 'https://example.com',
      pageTitle: 'Example',
      statusCode: 200,
      screenshots: makeScreenshots(2),
      consoleErrors: [],
      networkErrors: [],
    });

    const failingStorage: IEvidenceStorage = {
      uploadScreenshot: vi.fn(async (): Promise<StorageUploadResult> => ({
        storagePath: 'unavailable://storage_upload_failed',
        bucket: 'test-evidence',
        uploaded: false,
        error: 'Bucket write error 503',
      })),
    };

    const executor = new JobExecutor({
      supabaseClient: db.client,
      storage: failingStorage,
    });

    const outcome = await executor.executeTestRun('run-ev-1');
    expect(outcome.status).toBe('passed');
    expect(outcome.success).toBe(true);
    expect(outcome.evidenceStatus).toBe('FAILED');
    expect(outcome.evidenceUploadFailedCount).toBe(2);
    expect(outcome.evidenceDbFailedCount).toBe(0);

    const degradationNotice = db.insertedEvidence.find(
      (ev) => ev.type === 'observation' && ev.title === 'Evidence Persistence Degraded'
    );
    expect(degradationNotice).toBeDefined();
    expect(degradationNotice.message).toContain('2 screenshot upload(s)');
  });

  it('reports evidenceStatus=DEGRADED when one upload succeeds and one rejects', async () => {
    const db = createMockSupabase();
    mockRun.mockResolvedValue({
      status: 'passed',
      durationMs: 320,
      finalUrl: 'https://example.com',
      screenshots: makeScreenshots(2),
      consoleErrors: [],
      networkErrors: [],
    });

    let attempt = 0;
    const partialStorage: IEvidenceStorage = {
      uploadScreenshot: vi.fn(async () => {
        attempt++;
        if (attempt === 1) {
          return {
            storagePath: 'test-evidence/org/org-ev-1/proj-ev-1/run-ev-1/shot_1.png',
            bucket: 'test-evidence',
            uploaded: true,
          };
        }
        throw new Error('Payload too large');
      }),
    };

    const executor = new JobExecutor({
      supabaseClient: db.client,
      storage: partialStorage,
    });

    const outcome = await executor.executeTestRun('run-ev-1');
    expect(outcome.evidenceStatus).toBe('DEGRADED');
    expect(outcome.evidenceUploadFailedCount).toBe(1);
    expect(outcome.evidenceDbFailedCount).toBe(0);
  });

  it('counts test_evidence DB insert failures so failed DB persistence cannot report COMPLETE', async () => {
    const db = createMockSupabase({ failScreenshotDbInserts: true });
    mockRun.mockResolvedValue({
      status: 'passed',
      durationMs: 300,
      finalUrl: 'https://example.com',
      screenshots: makeScreenshots(2),
      consoleErrors: [],
      networkErrors: [],
    });

    const okStorage: IEvidenceStorage = {
      uploadScreenshot: vi.fn(async (_runId, name) => ({
        storagePath: `test-evidence/org/org-ev-1/proj-ev-1/run-ev-1/${name}`,
        bucket: 'test-evidence',
        uploaded: true,
      })),
    };

    const executor = new JobExecutor({
      supabaseClient: db.client,
      storage: okStorage,
    });

    const outcome = await executor.executeTestRun('run-ev-1');
    expect(outcome.evidenceUploadFailedCount).toBe(0);
    expect(outcome.evidenceDbFailedCount).toBe(2);
    expect(outcome.evidenceStatus).toBe('FAILED');
  });

  it('aborts pending screenshot uploads immediately when CancellationToken is triggered mid-upload', async () => {
    const db = createMockSupabase();
    mockRun.mockResolvedValue({
      status: 'cancelled',
      durationMs: 250,
      finalUrl: 'https://example.com',
      screenshots: makeScreenshots(3),
      consoleErrors: [],
      networkErrors: [],
    });

    const token: CancellationToken = {
      isCancelled: false,
      onCancel: undefined,
    };
    const storage: IEvidenceStorage = {
      uploadScreenshot: vi.fn(async () => {
        token.isCancelled = true;
        return {
          storagePath: 'test-evidence/org/org-ev-1/proj-ev-1/run-ev-1/shot_1.png',
          bucket: 'test-evidence',
          uploaded: true,
        };
      }),
    };

    const executor = new JobExecutor({
      supabaseClient: db.client,
      storage,
    });

    const outcome = await executor.executeTestRun('run-ev-1', token);
    expect(storage.uploadScreenshot).toHaveBeenCalledTimes(1);
    expect(outcome.status).toBe('cancelled');
    expect(outcome.evidenceStatus).toBe('DEGRADED');
  });
});
