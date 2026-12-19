import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { ForbiddenError, UnauthenticatedError } from '@/lib/authz/authorization-errors';

const mockDeleteClerkUser = vi.fn();
const mockGetSupabaseServiceClient = vi.fn();

vi.mock('@clerk/nextjs/server', () => ({
  auth: vi.fn(),
  clerkClient: vi.fn(async () => ({
    users: {
      deleteUser: mockDeleteClerkUser,
    },
  })),
}));

vi.mock('@/lib/supabase', () => ({
  getSupabaseServiceClient: () => mockGetSupabaseServiceClient(),
  getSupabaseUserClient: vi.fn(),
}));

vi.mock('@/lib/authz', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/authz')>();
  return {
    ...actual,
    getAuthContext: vi.fn(),
    requireProjectPermission: vi.fn(),
  };
});

function createLifecycleMockService(overrides?: {
  memberships?: Array<{ id: string; organization_id: string; role: string; status: string }>;
  coOwnerCountByOrg?: Record<string, number>;
  personalProjects?: Array<{ id: string }>;
  evidencePaths?: string[];
  storagePrefixObjects?: Record<string, Array<{ id: string | null; name: string }>>;
  storageRemoveError?: { message: string } | null;
}) {
  const operations: Array<{ table: string; action: string; args?: any }> = [];
  const removeSpy = vi.fn(async (paths: string[]) => {
    operations.push({ table: 'storage:test-evidence', action: 'remove', args: paths });
    if (overrides?.storageRemoveError) {
      return { data: null, error: overrides.storageRemoveError };
    }
    return { data: paths, error: null };
  });

  const rpcSpy = vi.fn(async (fn: string, params: any) => {
    operations.push({ table: `rpc:${fn}`, action: 'rpc', args: params });
    return { data: 'audit-id-1', error: null };
  });

  const makeChain = (table: string) => {
    const state: any = { table, action: 'select', filters: [] };
    const chain: any = {
      select: (cols?: string, opts?: any) => {
        state.selectCols = cols;
        state.selectOpts = opts;
        return chain;
      },
      update: (payload: any) => {
        state.action = 'update';
        state.payload = payload;
        return chain;
      },
      delete: () => {
        state.action = 'delete';
        return chain;
      },
      eq: (col: string, val: any) => {
        state.filters.push([col, 'eq', val]);
        return chain;
      },
      neq: (col: string, val: any) => {
        state.filters.push([col, 'neq', val]);
        return chain;
      },
      in: (col: string, val: any) => {
        state.filters.push([col, 'in', val]);
        return chain;
      },
      is: (col: string, val: any) => {
        state.filters.push([col, 'is', val]);
        return chain;
      },
      then: (resolve: (val: any) => any) => {
        operations.push({ table, action: state.action, args: state });

        if (table === 'organization_memberships' && state.selectOpts?.head) {
          const orgFilter = state.filters.find((f: any) => f[0] === 'organization_id');
          const orgId = orgFilter ? orgFilter[2] : '';
          const count = overrides?.coOwnerCountByOrg?.[orgId] ?? 0;
          return Promise.resolve({ count, error: null }).then(resolve);
        }

        if (table === 'organization_memberships' && state.action === 'select') {
          return Promise.resolve({ data: overrides?.memberships ?? [], error: null }).then(resolve);
        }

        if (table === 'projects' && state.action === 'select') {
          return Promise.resolve({ data: overrides?.personalProjects ?? [], error: null }).then(resolve);
        }

        if (table === 'test_evidence' && state.action === 'select') {
          return Promise.resolve({
            data: (overrides?.evidencePaths ?? []).map((p) => ({ storage_path: p })),
            error: null,
          }).then(resolve);
        }

        if (table === 'projects' && state.action === 'delete') {
          const projFilter = state.filters.find((f: any) => f[0] === 'id');
          return Promise.resolve({
            data: [{ id: projFilter ? projFilter[2] : 'deleted-proj' }],
            error: null,
          }).then(resolve);
        }

        return Promise.resolve({ data: [{ id: 'mock-id' }], error: null }).then(resolve);
      },
    };
    return chain;
  };

  return {
    operations,
    removeSpy,
    rpcSpy,
    client: {
      from: (table: string) => makeChain(table),
      rpc: rpcSpy,
      storage: {
        from: () => ({
          list: vi.fn(async (prefix: string) => ({
            data: overrides?.storagePrefixObjects?.[prefix] ?? [],
            error: null,
          })),
          remove: removeSpy,
        }),
      },
    },
  };
}

describe('Prompt 92 Phase E — Fail-Closed Project & Account Deletion Lifecycle', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    process.env.CLERK_SECRET_KEY = 'sk_test_fake_secret';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('rejects unauthenticated, unauthorized, and unconfirmed DELETE /api/projects/[id]', async () => {
    const authz = await import('@/lib/authz');
    const { DELETE: deleteProjectRoute } = await import('@/app/api/projects/[id]/route');

    vi.mocked(authz.requireProjectPermission).mockRejectedValueOnce(new UnauthenticatedError());
    const unauthRes = await deleteProjectRoute(
      new NextRequest('http://localhost/api/projects/proj-1', { method: 'DELETE' }),
      { params: Promise.resolve({ id: 'proj-1' }) }
    );
    expect(unauthRes.status).toBe(401);

    vi.mocked(authz.requireProjectPermission).mockRejectedValueOnce(
      new ForbiddenError('Insufficient permission: PROJECTS_DELETE')
    );
    const forbiddenRes = await deleteProjectRoute(
      new NextRequest('http://localhost/api/projects/proj-1', { method: 'DELETE' }),
      { params: Promise.resolve({ id: 'proj-1' }) }
    );
    expect(forbiddenRes.status).toBe(403);

    vi.mocked(authz.requireProjectPermission).mockResolvedValueOnce({
      authContext: { userId: 'user_owner' } as any,
      project: { id: 'proj-1', name: 'Checkout App', organization_id: 'org-1' },
    });
    const unconfirmedRes = await deleteProjectRoute(
      new NextRequest('http://localhost/api/projects/proj-1', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmName: 'Wrong Name' }),
      }),
      { params: Promise.resolve({ id: 'proj-1' }) }
    );
    expect(unconfirmedRes.status).toBe(400);
    const unconfirmedBody = await unconfirmedRes.json();
    expect(unconfirmedBody.code).toBe('CONFIRMATION_REQUIRED');
  });

  it('cancels active runs/campaigns, purges private test-evidence storage, cascades DB credentials, and fails closed if storage removal errors', async () => {
    const authz = await import('@/lib/authz');
    const { DELETE: deleteProjectRoute } = await import('@/app/api/projects/[id]/route');

    const projId = '22222222-2222-4222-8222-222222222222';
    const orgId = '11111111-1111-4111-8111-111111111111';

    // 1. Storage cleanup error must fail closed BEFORE deleting project row
    const failingMock = createLifecycleMockService({
      evidencePaths: [`test-evidence/org/${orgId}/${projId}/run-1/shot.png`],
      storageRemoveError: { message: 'S3 timeout' },
    });
    mockGetSupabaseServiceClient.mockReturnValue(failingMock.client);
    vi.mocked(authz.requireProjectPermission).mockResolvedValue({
      authContext: { userId: 'user_owner' } as any,
      project: { id: projId, name: 'Checkout', organization_id: orgId },
    });

    const failRes = await deleteProjectRoute(
      new NextRequest(`http://localhost/api/projects/${projId}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmProjectId: projId }),
      }),
      { params: Promise.resolve({ id: projId }) }
    );
    expect(failRes.status).toBe(502);
    expect(
      failingMock.operations.some((op) => op.table === 'projects' && op.action === 'delete')
    ).toBe(false);

    // 2. Successful full deletion including orphaned prefix objects
    const successMock = createLifecycleMockService({
      evidencePaths: [`test-evidence/org/${orgId}/${projId}/run-1/shot1.png`],
      storagePrefixObjects: {
        [`org/${orgId}/${projId}`]: [{ id: null, name: 'run-2' }],
        [`org/${orgId}/${projId}/run-2`]: [{ id: 'obj-id-2', name: 'orphan.png' }],
      },
    });
    mockGetSupabaseServiceClient.mockReturnValue(successMock.client);

    const okRes = await deleteProjectRoute(
      new NextRequest(`http://localhost/api/projects/${projId}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmName: 'Checkout' }),
      }),
      { params: Promise.resolve({ id: projId }) }
    );
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(body.storageObjectsDeleted).toBe(2);
    expect(successMock.removeSpy).toHaveBeenCalledWith([
      `org/${orgId}/${projId}/run-1/shot1.png`,
      `org/${orgId}/${projId}/run-2/orphan.png`,
    ]);
    expect(
      successMock.operations.some((op) => op.table === 'test_runs' && op.action === 'update')
    ).toBe(true);
    expect(
      successMock.operations.some((op) => op.table === 'qa_campaigns' && op.action === 'update')
    ).toBe(true);
    expect(
      successMock.operations.some((op) => op.table === 'credential_records' && op.action === 'delete')
    ).toBe(true);
    expect(
      successMock.operations.some((op) => op.table === 'projects' && op.action === 'delete')
    ).toBe(true);
    expect(successMock.rpcSpy).toHaveBeenCalledWith(
      'record_deletion_audit',
      expect.objectContaining({ p_target_type: 'PROJECT', p_status: 'COMPLETED' })
    );
  });

  it('blocks DELETE /api/account with 409 SOLE_ORG_OWNER when user is sole active owner of an organization', async () => {
    const authz = await import('@/lib/authz');
    const { DELETE: deleteAccountRoute } = await import('@/app/api/account/route');

    const soleOrgMock = createLifecycleMockService({
      memberships: [{ id: 'm-1', organization_id: 'org-sole-1', role: 'owner', status: 'active' }],
      coOwnerCountByOrg: { 'org-sole-1': 0 },
      personalProjects: [{ id: 'personal-proj-1' }],
    });
    mockGetSupabaseServiceClient.mockReturnValue(soleOrgMock.client);
    vi.mocked(authz.getAuthContext).mockResolvedValue({ userId: 'user_sole_owner' } as any);

    const res = await deleteAccountRoute(
      new NextRequest('http://localhost/api/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'DELETE_ACCOUNT' }),
      })
    );

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('SOLE_ORG_OWNER');
    expect(body.details?.blockedOrganizationIds).toEqual(['org-sole-1']);
    expect(mockDeleteClerkUser).not.toHaveBeenCalled();
    expect(
      soleOrgMock.operations.some((op) => op.table === 'profiles' && op.action === 'delete')
    ).toBe(false);
  });

  it('completes account deletion when co-owner exists, purging personal storage/projects/memberships/profile and Clerk identity', async () => {
    const authz = await import('@/lib/authz');
    const { DELETE: deleteAccountRoute } = await import('@/app/api/account/route');

    const projId = '55555555-5555-4555-8555-555555555555';
    const okMock = createLifecycleMockService({
      memberships: [
        { id: 'm-1', organization_id: 'org-shared-1', role: 'owner', status: 'active' },
        { id: 'm-2', organization_id: 'org-member-2', role: 'developer', status: 'active' },
      ],
      coOwnerCountByOrg: { 'org-shared-1': 1 },
      personalProjects: [{ id: projId }],
      evidencePaths: [`test-evidence/personal/${projId}/run-p1/shot.png`],
    });
    mockGetSupabaseServiceClient.mockReturnValue(okMock.client);
    mockDeleteClerkUser.mockResolvedValueOnce({});
    vi.mocked(authz.getAuthContext).mockResolvedValue({ userId: 'user_leaving' } as any);

    const res = await deleteAccountRoute(
      new NextRequest('http://localhost/api/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmUserId: 'user_leaving' }),
      })
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.deletedPersonalProjects).toBe(1);
    expect(body.storageObjectsDeleted).toBe(1);
    expect(body.clerkDeleted).toBe(true);
    expect(mockDeleteClerkUser).toHaveBeenCalledWith('user_leaving');
    expect(okMock.removeSpy).toHaveBeenCalledWith([`personal/${projId}/run-p1/shot.png`]);
    expect(
      okMock.operations.some((op) => op.table === 'profiles' && op.action === 'delete')
    ).toBe(true);
  });

  it('fails closed in production if CLERK_SECRET_KEY is missing without wiping user records', async () => {
    const authz = await import('@/lib/authz');
    const { DELETE: deleteAccountRoute } = await import('@/app/api/account/route');

    delete process.env.CLERK_SECRET_KEY;
    (process.env as Record<string, string>).NODE_ENV = 'production';

    const mock = createLifecycleMockService({
      memberships: [],
      personalProjects: [{ id: 'p-1' }],
    });
    mockGetSupabaseServiceClient.mockReturnValue(mock.client);
    vi.mocked(authz.getAuthContext).mockResolvedValue({ userId: 'user_prod_nokey' } as any);

    const res = await deleteAccountRoute(
      new NextRequest('http://localhost/api/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'DELETE_ACCOUNT' }),
      })
    );

    expect(res.status).toBe(503);
    expect(
      mock.operations.some((op) => op.table === 'profiles' && op.action === 'delete')
    ).toBe(false);
  });

  it('recovers idempotently when retrying account deletion after transient Clerk API or partial personal project failure', async () => {
    const authz = await import('@/lib/authz');
    const { DELETE: deleteAccountRoute } = await import('@/app/api/account/route');
    const { executeAccountDeletion } = await import('@/lib/lifecycle/deletion');

    // A. Transient Clerk API error on first attempt, clean retry succeeds
    const retryMock1 = createLifecycleMockService({
      memberships: [{ id: 'm-1', organization_id: 'org-co', role: 'developer', status: 'active' }],
      personalProjects: [],
    });
    mockGetSupabaseServiceClient.mockReturnValue(retryMock1.client);
    mockDeleteClerkUser
      .mockRejectedValueOnce(Object.assign(new Error('Clerk 503 user@example.com failed'), { status: 503 }))
      .mockResolvedValueOnce({});
    vi.mocked(authz.getAuthContext).mockResolvedValue({ userId: 'user_retry_1' } as any);

    const firstAttempt = await deleteAccountRoute(
      new NextRequest('http://localhost/api/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmUserId: 'user_retry_1' }),
      })
    );
    expect(firstAttempt.status).toBe(502);

    // Retry attempt: memberships now already removed, profile already deleted -> still reaches Clerk & succeeds
    const retryMock2 = createLifecycleMockService({
      memberships: [{ id: 'm-1', organization_id: 'org-co', role: 'developer', status: 'removed' }],
      personalProjects: [],
    });
    mockGetSupabaseServiceClient.mockReturnValue(retryMock2.client);
    const secondAttempt = await deleteAccountRoute(
      new NextRequest('http://localhost/api/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmUserId: 'user_retry_1' }),
      })
    );
    expect(secondAttempt.status).toBe(200);
    const retryBody = await secondAttempt.json();
    expect(retryBody.clerkDeleted).toBe(true);

    // B. Partial personal project failure leaves remaining personal project retryable without re-failing deleted ones
    let remainingProjects = [{ id: 'proj-p-1' }, { id: 'proj-p-2' }];
    let removeCall = 0;
    const partialMock = createLifecycleMockService({
      memberships: [],
      evidencePaths: ['test-evidence/personal/proj-p-1/r1/shot.png'],
    });
    partialMock.client.storage.from = () => ({
      list: vi.fn(async (_prefix: string) => ({
        data: [] as Array<{ id: string | null; name: string }>,
        error: null,
      })),
      remove: vi.fn(async (_paths: string[]) => {
        removeCall++;
        if (removeCall === 2) {
          return { data: null, error: { message: 'Transient S3 error on project 2' } };
        }
        return { data: ['ok'], error: null };
      }),
    });
    const origFrom = partialMock.client.from;
    partialMock.client.from = (table: string) => {
      const chain = origFrom(table);
      if (table !== 'projects') return chain;
      let op: 'select' | 'delete' = 'select';
      const origDelete = chain.delete.bind(chain);
      chain.delete = () => {
        op = 'delete';
        return origDelete();
      };
      const origThen = chain.then;
      chain.then = (resolve: any) => {
        if (op === 'select') {
          return origThen(() => resolve({ data: [...remainingProjects], error: null }));
        }
        return origThen((val: any) => {
          const deletedId = Array.isArray(val?.data) ? val.data[0]?.id : undefined;
          if (deletedId) {
            remainingProjects = remainingProjects.filter((p) => p.id !== deletedId);
          }
          return resolve(val);
        });
      };
      return chain;
    };

    await expect(
      executeAccountDeletion({
        service: partialMock.client,
        userId: 'user_partial_retry',
        deleteClerkUserFn: async () => true,
      })
    ).rejects.toMatchObject({ statusCode: 502, code: 'STORAGE_CLEANUP_FAILED' });
    expect(remainingProjects).toEqual([{ id: 'proj-p-2' }]);

    const cleanFinish = await executeAccountDeletion({
      service: partialMock.client,
      userId: 'user_partial_retry',
      deleteClerkUserFn: async () => true,
    });
    expect(cleanFinish.deletedPersonalProjects).toBe(1);
    expect(remainingProjects).toEqual([]);
  });

  it('returns 404 on concurrent already-deleted project and excludes PII/freeform errors from deletion audit metadata', async () => {
    const { executeProjectDeletion } = await import('@/lib/lifecycle/deletion');

    const projId = '66666666-6666-4666-8666-666666666666';
    const baseMock = createLifecycleMockService({});
    // Simulate concurrent delete winning: `projects.delete().select()` returns 0 rows
    const origFrom = baseMock.client.from;
    baseMock.client.from = (table: string) => {
      const chain = origFrom(table);
      if (table === 'projects') {
        const origThen = chain.then;
        chain.then = (resolve: any) =>
          origThen((val: any) => resolve(Array.isArray(val?.data) ? { data: [], error: null } : val));
      }
      return chain;
    };

    await expect(
      executeProjectDeletion({
        service: baseMock.client,
        actorUserId: 'user_race',
        projectId: projId,
        organizationId: null,
      })
    ).rejects.toMatchObject({ statusCode: 404, code: 'PROJECT_ALREADY_DELETED' });

    const failedAudit = baseMock.operations.find(
      (op) => op.table === 'rpc:record_deletion_audit' && op.args?.p_status === 'FAILED'
    );
    expect(failedAudit).toBeDefined();
    expect(failedAudit?.args?.p_metadata).toEqual({ code: 'PROJECT_ALREADY_DELETED' });
    expect(JSON.stringify(failedAudit?.args?.p_metadata)).not.toContain('@');
  });
});
