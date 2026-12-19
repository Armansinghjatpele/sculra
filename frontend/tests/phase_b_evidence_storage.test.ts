import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { sanitizeEvidenceImageUrl } from '@/lib/storage/evidence-url';
import * as evidenceStorage from '@/lib/storage/evidence';

const mockCreateSignedUrl = vi.fn();

vi.mock('@/lib/supabase', () => ({
  getSupabaseUserClient: vi.fn(() => ({
    storage: {
      from: vi.fn(() => ({
        createSignedUrl: mockCreateSignedUrl,
      })),
    },
  })),
}));

vi.mock('@/services/db', () => ({
  getTestRun: vi.fn(),
  getTestEvidence: vi.fn(),
  getTestEvidenceById: vi.fn(),
  getTestRunIssues: vi.fn(),
  getTestRunHistorySignals: vi.fn(),
}));

vi.mock('@/lib/authz', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/authz')>();
  return {
    ...actual,
    getAuthContext: vi.fn(),
    requirePermission: vi.fn(),
    requireProjectPermission: vi.fn(),
  };
});

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJ_A = '22222222-2222-4222-8222-222222222222';
const PROJ_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const RUN_A = '33333333-3333-4333-8333-333333333333';
const EV_1 = '44444444-4444-4444-8444-444444444444';

describe('Prompt 92 Phase B — Frontend Private Evidence & Signed URLs', () => {
  const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://local.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';
  });

  afterEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
  });

  it('validates org/personal object keys and denies cross-tenant, cross-project, and traversal paths', () => {
    const validOrg = evidenceStorage.resolveEvidenceObjectKey(
      `test-evidence/org/${ORG_A}/${PROJ_A}/${RUN_A}/1700_shot.png`,
      { id: PROJ_A, organizationId: ORG_A }
    );
    expect(validOrg).toBe(`org/${ORG_A}/${PROJ_A}/${RUN_A}/1700_shot.png`);

    const validPersonal = evidenceStorage.resolveEvidenceObjectKey(
      `personal/${PROJ_A}/${RUN_A}/1700_shot.png`,
      { id: PROJ_A, organizationId: null }
    );
    expect(validPersonal).toBe(`personal/${PROJ_A}/${RUN_A}/1700_shot.png`);

    // Cross-tenant & cross-project mismatches must return null
    expect(
      evidenceStorage.resolveEvidenceObjectKey(
        `test-evidence/org/${ORG_B}/${PROJ_A}/${RUN_A}/1700_shot.png`,
        { id: PROJ_A, organizationId: ORG_A }
      )
    ).toBeNull();
    expect(
      evidenceStorage.resolveEvidenceObjectKey(
        `test-evidence/org/${ORG_A}/${PROJ_B}/${RUN_A}/1700_shot.png`,
        { id: PROJ_A, organizationId: ORG_A }
      )
    ).toBeNull();
    expect(
      evidenceStorage.resolveEvidenceObjectKey(
        `test-evidence/personal/${PROJ_A}/${RUN_A}/1700_shot.png`,
        { id: PROJ_A, organizationId: ORG_A }
      )
    ).toBeNull();
    expect(
      evidenceStorage.resolveEvidenceObjectKey(
        `test-evidence/org/${ORG_A}/../${PROJ_B}/${RUN_A}/shot.png`,
        { id: PROJ_A, organizationId: ORG_A }
      )
    ).toBeNull();
    expect(
      evidenceStorage.resolveEvidenceObjectKey(
        `test-evidence/org/${ORG_A}/${PROJ_A}/${RUN_A}/1700_shot.png`,
        { id: PROJ_A, organizationId: ORG_A, runId: '99999999-9999-4999-8999-999999999999' }
      )
    ).toBeNull();
    expect(evidenceStorage.resolveEvidenceObjectKey).toBeTypeOf('function');
  });

  it('rejects untrusted external URLs, SVG/XSS payloads, and oversized inline strings', () => {
    expect(sanitizeEvidenceImageUrl('https://attacker.example/tracker.png')).toBeNull();
    expect(sanitizeEvidenceImageUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeEvidenceImageUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull();
    expect(sanitizeEvidenceImageUrl(`data:image/png;base64,${'A'.repeat(200_000)}`)).toBeNull();

    const validSigned =
      'https://local.supabase.test/storage/v1/object/sign/test-evidence/org/a/b/c/s.png?token=signed123';
    expect(sanitizeEvidenceImageUrl(validSigned)).toBe(validSigned);
    expect(sanitizeEvidenceImageUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(
      'data:image/png;base64,iVBORw0KGgo='
    );
  });

  it('serves short-lived signed URLs from GET /api/test-runs/[id] and refreshes via evidence route', async () => {
    const authz = await import('@/lib/authz');
    const db = await import('@/services/db');

    vi.mocked(authz.getAuthContext).mockResolvedValue({
      userId: 'user_a',
      orgId: 'org_clerk_a',
      internalOrgId: ORG_A,
      isPersonalWorkspace: false,
      membershipStatus: 'ACTIVE',
      role: 'DEVELOPER',
      orgRole: 'org:developer',
      actorType: 'HUMAN_ACTOR',
      permissions: new Set(),
      clerkToken: 'tok_a',
    });
    vi.mocked(authz.requireProjectPermission).mockResolvedValue({
      authContext: {} as any,
      project: { id: PROJ_A, organization_id: ORG_A },
    });
    vi.mocked(db.getTestRun).mockResolvedValue({
      id: RUN_A,
      projectId: PROJ_A,
      projectName: 'App',
      status: 'passed',
      issuesCount: 0,
      releaseScore: 95,
      durationMs: 1200,
      createdAt: 'now',
    });
    vi.mocked(db.getTestEvidence).mockResolvedValue([
      {
        id: EV_1,
        testRunId: RUN_A,
        projectId: PROJ_A,
        type: 'screenshot',
        title: 'Landing Page',
        storagePath: `test-evidence/org/${ORG_A}/${PROJ_A}/${RUN_A}/1700_shot.png`,
        message: 'Stored in private test-evidence storage',
        createdAt: 'now',
      },
    ]);
    vi.mocked(db.getTestEvidenceById).mockResolvedValue({
      id: EV_1,
      testRunId: RUN_A,
      projectId: PROJ_A,
      type: 'screenshot',
      title: 'Landing Page',
      storagePath: `test-evidence/org/${ORG_A}/${PROJ_A}/${RUN_A}/1700_shot.png`,
      message: 'Stored in private test-evidence storage',
      createdAt: 'now',
    });
    vi.mocked(db.getTestRunIssues).mockResolvedValue([]);
    vi.mocked(db.getTestRunHistorySignals).mockResolvedValue([]);

    mockCreateSignedUrl.mockResolvedValue({
      data: {
        signedUrl: `https://local.supabase.test/storage/v1/object/sign/test-evidence/org/${ORG_A}/${PROJ_A}/${RUN_A}/1700_shot.png?token=abc`,
      },
      error: null,
    });

    const { GET: getTestRunRoute } = await import('@/app/api/test-runs/[id]/route');
    const runRes = await getTestRunRoute(new NextRequest(`http://localhost/api/test-runs/${RUN_A}`), {
      params: Promise.resolve({ id: RUN_A }),
    });
    expect(runRes.status).toBe(200);
    const runBody = await runRes.json();
    expect(runBody.evidence[0].signedUrl).toContain('/storage/v1/object/sign/test-evidence/');
    expect(runBody.evidenceSummary).toEqual({
      totalScreenshots: 1,
      availableScreenshots: 1,
      unavailableScreenshots: 0,
      persistenceStatus: 'COMPLETE',
    });
    expect(mockCreateSignedUrl).toHaveBeenCalledWith(
      `org/${ORG_A}/${PROJ_A}/${RUN_A}/1700_shot.png`,
      300
    );

    const { GET: refreshEvidenceRoute } = await import(
      '@/app/api/test-runs/[id]/evidence/[evidenceId]/route'
    );
    const refreshRes = await refreshEvidenceRoute(
      new NextRequest(`http://localhost/api/test-runs/${RUN_A}/evidence/${EV_1}`),
      { params: Promise.resolve({ id: RUN_A, evidenceId: EV_1 }) }
    );
    expect(refreshRes.status).toBe(200);
    const refreshBody = await refreshRes.json();
    expect(refreshBody.expiresInSeconds).toBe(300);
    expect(refreshBody.signedUrl).toContain('token=abc');
  });

  it('denies cross-tenant storage paths on evidence signed-URL refresh (403)', async () => {
    const authz = await import('@/lib/authz');
    const db = await import('@/services/db');

    vi.mocked(authz.getAuthContext).mockResolvedValue({
      userId: 'user_a',
      orgId: 'org_clerk_a',
      internalOrgId: ORG_A,
      isPersonalWorkspace: false,
      membershipStatus: 'ACTIVE',
      role: 'DEVELOPER',
      orgRole: 'org:developer',
      actorType: 'HUMAN_ACTOR',
      permissions: new Set(),
      clerkToken: 'tok_a',
    });
    vi.mocked(authz.requireProjectPermission).mockResolvedValue({
      authContext: {} as any,
      project: { id: PROJ_A, organization_id: ORG_A },
    });
    vi.mocked(db.getTestRun).mockResolvedValue({
      id: RUN_A,
      projectId: PROJ_A,
      projectName: 'App',
      status: 'passed',
      issuesCount: 0,
      releaseScore: 95,
      durationMs: 1200,
      createdAt: 'now',
    });
    vi.mocked(db.getTestEvidenceById).mockResolvedValue({
      id: EV_1,
      testRunId: RUN_A,
      projectId: PROJ_A,
      type: 'screenshot',
      title: 'Forged cross-tenant object path',
      storagePath: `test-evidence/org/${ORG_B}/${PROJ_B}/${RUN_A}/1700_secret.png`,
      createdAt: 'now',
    });

    const { GET: refreshEvidenceRoute } = await import(
      '@/app/api/test-runs/[id]/evidence/[evidenceId]/route'
    );
    const refreshRes = await refreshEvidenceRoute(
      new NextRequest(`http://localhost/api/test-runs/${RUN_A}/evidence/${EV_1}`),
      { params: Promise.resolve({ id: RUN_A, evidenceId: EV_1 }) }
    );
    expect(refreshRes.status).toBe(403);
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });

  it('reports DEGRADED and FAILED persistenceStatus in GET /api/test-runs/[id] when evidence is unavailable', async () => {
    const authz = await import('@/lib/authz');
    const db = await import('@/services/db');

    vi.mocked(authz.getAuthContext).mockResolvedValue({
      userId: 'user_a',
      orgId: 'org_clerk_a',
      internalOrgId: ORG_A,
      isPersonalWorkspace: false,
      membershipStatus: 'ACTIVE',
      role: 'DEVELOPER',
      orgRole: 'org:developer',
      actorType: 'HUMAN_ACTOR',
      permissions: new Set(),
      clerkToken: 'tok_a',
    });
    vi.mocked(authz.requireProjectPermission).mockResolvedValue({
      authContext: {} as any,
      project: { id: PROJ_A, organization_id: ORG_A },
    });
    vi.mocked(db.getTestRun).mockResolvedValue({
      id: RUN_A,
      projectId: PROJ_A,
      projectName: 'App',
      status: 'passed',
      issuesCount: 0,
      releaseScore: 95,
      durationMs: 1200,
      createdAt: 'now',
    });
    vi.mocked(db.getTestRunIssues).mockResolvedValue([]);
    vi.mocked(db.getTestRunHistorySignals).mockResolvedValue([]);

    // Partial failure: 1 valid signed screenshot + 1 unavailable upload + degradation observation
    vi.mocked(db.getTestEvidence).mockResolvedValue([
      {
        id: EV_1,
        testRunId: RUN_A,
        projectId: PROJ_A,
        type: 'screenshot',
        title: 'Captured OK',
        storagePath: `test-evidence/org/${ORG_A}/${PROJ_A}/${RUN_A}/1700_ok.png`,
        createdAt: 'now',
      },
      {
        id: '55555555-5555-4555-8555-555555555555',
        testRunId: RUN_A,
        projectId: PROJ_A,
        type: 'screenshot',
        title: 'Upload Failed',
        storagePath: 'unavailable://storage_upload_failed',
        createdAt: 'now',
      },
      {
        id: '66666666-6666-4666-8666-666666666666',
        testRunId: RUN_A,
        projectId: PROJ_A,
        type: 'observation',
        title: 'Evidence Persistence Degraded',
        message: '1 screenshot upload(s) failed',
        createdAt: 'now',
      },
    ]);
    mockCreateSignedUrl.mockResolvedValue({
      data: {
        signedUrl: `https://local.supabase.test/storage/v1/object/sign/test-evidence/org/${ORG_A}/${PROJ_A}/${RUN_A}/1700_ok.png?token=ok`,
      },
      error: null,
    });

    const { GET: getTestRunRoute } = await import('@/app/api/test-runs/[id]/route');
    const degradedRes = await getTestRunRoute(new NextRequest(`http://localhost/api/test-runs/${RUN_A}`), {
      params: Promise.resolve({ id: RUN_A }),
    });
    expect(degradedRes.status).toBe(200);
    const degradedBody = await degradedRes.json();
    expect(degradedBody.evidenceSummary).toEqual({
      totalScreenshots: 2,
      availableScreenshots: 1,
      unavailableScreenshots: 1,
      persistenceStatus: 'DEGRADED',
    });

    // Total upload failure: 0 signed screenshots
    vi.mocked(db.getTestEvidence).mockResolvedValue([
      {
        id: '55555555-5555-4555-8555-555555555555',
        testRunId: RUN_A,
        projectId: PROJ_A,
        type: 'screenshot',
        title: 'Upload Failed',
        storagePath: 'unavailable://storage_upload_failed',
        createdAt: 'now',
      },
    ]);
    const failedRes = await getTestRunRoute(new NextRequest(`http://localhost/api/test-runs/${RUN_A}`), {
      params: Promise.resolve({ id: RUN_A }),
    });
    const failedBody = await failedRes.json();
    expect(failedBody.evidenceSummary).toEqual({
      totalScreenshots: 1,
      availableScreenshots: 0,
      unavailableScreenshots: 1,
      persistenceStatus: 'FAILED',
    });

    // Enumeration error in getTestEvidence fails route (never silently reports COMPLETE/NONE)
    vi.mocked(db.getTestEvidence).mockRejectedValueOnce(new Error('Database Connection Failed: permission denied'));
    const enumErrRes = await getTestRunRoute(new NextRequest(`http://localhost/api/test-runs/${RUN_A}`), {
      params: Promise.resolve({ id: RUN_A }),
    });
    expect(enumErrRes.status).toBe(500);

    // Run mismatch & missing evidence on signed URL refresh
    const { GET: refreshEvidenceRoute } = await import(
      '@/app/api/test-runs/[id]/evidence/[evidenceId]/route'
    );
    const OTHER_RUN = '77777777-7777-4777-8777-777777777777';
    vi.mocked(db.getTestEvidenceById).mockResolvedValueOnce({
      id: EV_1,
      testRunId: RUN_A,
      projectId: PROJ_A,
      type: 'screenshot',
      title: 'Run Mismatch Path',
      storagePath: `test-evidence/org/${ORG_A}/${PROJ_A}/${OTHER_RUN}/1700_other.png`,
      createdAt: 'now',
    });
    const runMismatchRes = await refreshEvidenceRoute(
      new NextRequest(`http://localhost/api/test-runs/${RUN_A}/evidence/${EV_1}`),
      { params: Promise.resolve({ id: RUN_A, evidenceId: EV_1 }) }
    );
    expect(runMismatchRes.status).toBe(403);

    vi.mocked(db.getTestEvidenceById).mockResolvedValueOnce(null);
    const missingEvRes = await refreshEvidenceRoute(
      new NextRequest(`http://localhost/api/test-runs/${RUN_A}/evidence/${EV_1}`),
      { params: Promise.resolve({ id: RUN_A, evidenceId: EV_1 }) }
    );
    expect(missingEvRes.status).toBe(404);
  });
});
