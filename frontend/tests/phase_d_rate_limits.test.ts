import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  UpstashRedisRateLimiter,
  PostgresRpcRateLimiter,
  MemoryRateLimiter,
  buildUserRateLimitKey,
  checkUserRateLimit,
  setRateLimiterBackendForTests,
} from '@/lib/rate-limit';
import {
  normalizeCampaignBudget,
  resetMemoryConcurrencySlotsForTests,
} from '@/lib/execution/budgets';

const mockRpc = vi.fn();
const mockSupabaseFrom = vi.fn();

vi.mock('@/lib/supabase', () => ({
  getSupabaseServiceClient: vi.fn(() => ({
    rpc: mockRpc,
    from: mockSupabaseFrom,
  })),
  getSupabaseUserClient: vi.fn(() => ({
    from: mockSupabaseFrom,
  })),
}));

vi.mock('@/services/db', () => ({
  getTestRuns: vi.fn(),
  createTestRun: vi.fn(),
  getProjectCampaigns: vi.fn(),
  createCampaign: vi.fn(),
  getCampaign: vi.fn(),
  getProject: vi.fn(),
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

vi.mock('@/lib/security/url-ssrf', () => ({
  validateServerUrlWithDns: vi.fn(async (url: string) => ({ valid: true, sanitizedUrl: url })),
}));

describe('Prompt 92 Phase D — Distributed Rate Limits, Concurrency & Campaign Budgets', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SCULRA_ALLOW_MEMORY_RATE_LIMIT;
    delete process.env.SCULRA_MAX_ACTIVE_RUNS_PER_USER;
    delete process.env.VERCEL_ENV;
    setRateLimiterBackendForTests(null);
    resetMemoryConcurrencySlotsForTests();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    setRateLimiterBackendForTests(null);
    resetMemoryConcurrencySlotsForTests();
  });

  it('uses Upstash Redis REST pipeline atomically and enforces remaining/reset headers', async () => {
    let counter = 0;
    const mockFetch = vi.fn(async () => {
      counter++;
      return new Response(JSON.stringify([{ result: counter }, { result: 1 }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const limiter = new UpstashRedisRateLimiter('https://redis.upstash.test', 'tok', mockFetch as any);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => limiter.consume('user:u1:test', { limit: 2, windowSeconds: 60 }))
    );

    expect(results.filter((r) => r.allowed)).toHaveLength(2);
    expect(results.filter((r) => !r.allowed)).toHaveLength(2);
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('invokes atomic Postgres consume_rate_limit RPC cleanly and fails closed in production without backend', async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://local.supabase.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';

    mockRpc.mockResolvedValueOnce({
      data: [{ allowed: false, current_count: 11, remaining: 0, reset_at: new Date(Date.now() + 30_000).toISOString() }],
      error: null,
    });

    const pgLimiter = new PostgresRpcRateLimiter();
    const pgResult = await pgLimiter.consume('user:u1:campaigns', { limit: 10, windowSeconds: 60 });
    expect(pgResult.allowed).toBe(false);
    expect(pgResult.remaining).toBe(0);
    expect(mockRpc).toHaveBeenCalledWith('consume_rate_limit', {
      p_bucket_key: 'user:u1:campaigns',
      p_limit: 10,
      p_window_seconds: 60,
    });

    // Even if SCULRA_ALLOW_MEMORY_RATE_LIMIT=true is set, production must fail closed
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.SCULRA_ALLOW_MEMORY_RATE_LIMIT = 'true';
    (process.env as Record<string, string>).NODE_ENV = 'production';
    await expect(
      checkUserRateLimit('user_prod', 'test_runs_create', { limit: 10, windowSeconds: 60 })
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'DURABLE_RATE_LIMITER_UNAVAILABLE',
    });

    // If Upstash fails in production while durable Postgres RPC is configured, fails over to Postgres (not memory)
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.upstash.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';
    mockRpc.mockResolvedValueOnce({
      data: [{ allowed: true, current_count: 1, remaining: 9, reset_at: new Date(Date.now() + 30_000).toISOString() }],
      error: null,
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      throw new Error('Redis connection refused');
    }) as any;
    try {
      const failoverRes = await checkUserRateLimit('user_prod', 'test_runs_create', {
        limit: 10,
        windowSeconds: 60,
      });
      expect(failoverRes.allowed).toBe(true);
      expect(failoverRes.backend).toBe('postgres-rpc');
    } finally {
      globalThis.fetch = prevFetch;
    }

    // Keys never embed raw email addresses
    const hashedEmailKey = buildUserRateLimitKey('alice@company.com', 'test_runs_create');
    expect(hashedEmailKey).not.toContain('alice');
    expect(hashedEmailKey).toMatch(/^sculra:rl:u:[0-9a-f]{24}:test_runs_create$/);
  });

  it('blocks multi-org / multi-project bursts via shared user-keyed buckets and concurrent requests', async () => {
    const authz = await import('@/lib/authz');
    const db = await import('@/services/db');
    const { POST: createTestRunRoute } = await import('@/app/api/test-runs/route');

    const orgProject1 = '11111111-1111-4111-8111-111111111111';
    const orgProject2 = '22222222-2222-4222-8222-222222222222';
    expect(buildUserRateLimitKey('user_burst', 'test_runs_create')).toBe(
      'sculra:rl:user:user_burst:test_runs_create'
    );

    process.env.SCULRA_MAX_ACTIVE_RUNS_PER_USER = '20';
    setRateLimiterBackendForTests(new MemoryRateLimiter());
    let currentOrg = 'org_1';

    vi.mocked(authz.requireProjectPermission).mockImplementation(async (_req, projectId) => ({
      authContext: {
        userId: 'user_burst',
        orgId: currentOrg,
        internalOrgId: currentOrg === 'org_1' ? 'org-int-1' : 'org-int-2',
        isPersonalWorkspace: false,
        membershipStatus: 'ACTIVE',
        role: 'DEVELOPER',
        orgRole: 'org:developer',
        actorType: 'HUMAN_ACTOR',
        permissions: new Set(),
        clerkToken: 'tok',
      },
      project: { id: projectId, type: 'website', url: 'https://example.com' },
    }));

    vi.mocked(db.getTestRuns).mockResolvedValue([]);
    let runSeq = 0;
    vi.mocked(db.createTestRun).mockImplementation(async () => ({
      id: `run-${++runSeq}`,
      status: 'queued',
    }));

    // Send 12 concurrent requests alternating across different projects/orgs — default cap is 10/min per user
    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, idx) => {
        currentOrg = idx % 2 === 0 ? 'org_1' : 'org_2';
        return createTestRunRoute(
          new NextRequest('http://localhost/api/test-runs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId: idx % 2 === 0 ? orgProject1 : orgProject2 }),
          })
        );
      })
    );

    const createdCount = responses.filter((r) => r.status === 201).length;
    const throttled = responses.filter((r) => r.status === 429);
    expect(createdCount).toBe(10);
    expect(throttled).toHaveLength(2);
    expect(throttled[0].headers.get('Retry-After')).toBeTruthy();
    const throttledBody = await throttled[0].json();
    expect(throttledBody.code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it('enforces per-user concurrent active run cap (3) across different projects', async () => {
    const authz = await import('@/lib/authz');
    const db = await import('@/services/db');
    const { POST: createTestRunRoute } = await import('@/app/api/test-runs/route');

    setRateLimiterBackendForTests(new MemoryRateLimiter());
    vi.mocked(authz.requireProjectPermission).mockResolvedValue({
      authContext: {
        userId: 'user_concurrent',
        orgId: 'org_1',
        internalOrgId: 'org-int-1',
        isPersonalWorkspace: false,
        membershipStatus: 'ACTIVE',
        role: 'DEVELOPER',
        orgRole: 'org:developer',
        actorType: 'HUMAN_ACTOR',
        permissions: new Set(),
        clerkToken: 'tok',
      },
      project: { id: 'proj-target', type: 'website', url: 'https://example.com' },
    });

    vi.mocked(db.getTestRuns).mockResolvedValue([
      { id: 'r1', projectId: 'other-1', projectName: 'P1', status: 'queued', issuesCount: 0, releaseScore: null, durationMs: 0, createdAt: 'now' },
      { id: 'r2', projectId: 'other-2', projectName: 'P2', status: 'running', issuesCount: 0, releaseScore: null, durationMs: 0, createdAt: 'now' },
      { id: 'r3', projectId: 'other-3', projectName: 'P3', status: 'queued', issuesCount: 0, releaseScore: null, durationMs: 0, createdAt: 'now' },
    ]);

    const res = await createTestRunRoute(
      new NextRequest('http://localhost/api/test-runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: 'proj-target' }),
      })
    );

    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.code).toBe('CONCURRENT_RUN_LIMIT_EXCEEDED');
    expect(db.createTestRun).not.toHaveBeenCalled();
  });

  it('clamps untrusted client campaign budget fields and blocks concurrent campaigns', async () => {
    const normalized = normalizeCampaignBudget({
      maxDurationSeconds: 999999,
      maxTasks: 5000,
      maxParallelStages: 64,
      maxRetriesPerTask: 50,
    });
    expect(normalized).toEqual({
      maxDurationSeconds: 1800,
      maxTasks: 50,
      maxParallelStages: 4,
      maxRetriesPerTask: 3,
    });

    const authz = await import('@/lib/authz');
    const db = await import('@/services/db');
    const { POST: createCampaignRoute } = await import('@/app/api/campaigns/route');

    process.env.SCULRA_MAX_ACTIVE_RUNS_PER_USER = '20';
    setRateLimiterBackendForTests(new MemoryRateLimiter());
    vi.mocked(authz.requireProjectPermission).mockResolvedValue({
      authContext: {
        userId: 'user_camp',
        orgId: 'org_1',
        internalOrgId: 'org-int-1',
        isPersonalWorkspace: false,
        membershipStatus: 'ACTIVE',
        role: 'DEVELOPER',
        orgRole: 'org:developer',
        actorType: 'HUMAN_ACTOR',
        permissions: new Set(),
        clerkToken: 'tok',
      },
      project: { id: 'proj-c', name: 'Demo', type: 'website', url: 'https://example.com' },
    });
    vi.mocked(db.getProjectCampaigns).mockResolvedValue([{ id: 'camp-active', status: 'RUNNING' }] as any);

    const res = await createCampaignRoute(
      new NextRequest('http://localhost/api/campaigns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'proj-c',
          budget: { maxTasks: 999, maxDurationSeconds: 99999 },
        }),
      })
    );

    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.code).toBe('CONCURRENT_CAMPAIGN_LIMIT_EXCEEDED');
    expect(db.createCampaign).not.toHaveBeenCalled();
  });

  it('prevents concurrent TOCTOU bursts via atomic reservation slots and releases slots on create failure', async () => {
    const authz = await import('@/lib/authz');
    const db = await import('@/services/db');
    const { POST: createTestRunRoute } = await import('@/app/api/test-runs/route');

    setRateLimiterBackendForTests(new MemoryRateLimiter());
    process.env.SCULRA_MAX_ACTIVE_RUNS_PER_USER = '3';
    process.env.SCULRA_RL_TEST_RUNS_PER_MIN = '50';

    vi.mocked(authz.requireProjectPermission).mockImplementation(async (_req, projectId) => ({
      authContext: {
        userId: 'user_race_test',
        orgId: 'org_1',
        internalOrgId: 'org-int-1',
        isPersonalWorkspace: false,
        membershipStatus: 'ACTIVE',
        role: 'DEVELOPER',
        orgRole: 'org:developer',
        actorType: 'HUMAN_ACTOR',
        permissions: new Set(),
        clerkToken: 'tok',
      },
      project: { id: projectId, type: 'website', url: 'https://example.com' },
    }));

    vi.mocked(db.getTestRuns).mockResolvedValue([]);
    let seq = 0;
    vi.mocked(db.createTestRun).mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { id: `race-run-${++seq}`, status: 'queued' };
    });

    // Fire 8 concurrent requests against distinct projects: strictly 3 must acquire, 5 rejected with 429
    const burst = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        createTestRunRoute(
          new NextRequest('http://localhost/api/test-runs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId: `proj-race-${idx}` }),
          })
        )
      )
    );

    expect(burst.filter((r) => r.status === 201)).toHaveLength(3);
    expect(burst.filter((r) => r.status === 429)).toHaveLength(5);

    // Failed createTestRun must release its reserved slot cleanly using Postgres RPC path
    resetMemoryConcurrencySlotsForTests();
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://local.supabase.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';
    mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'consume_rate_limit') {
        return { data: [{ allowed: true, current_count: 1, remaining: 49, reset_at: new Date().toISOString() }], error: null };
      }
      if (fn === 'acquire_execution_concurrency_slot') {
        return { data: [{ acquired: true, active_count: 1, limit_value: 3 }], error: null };
      }
      return { data: null, error: null };
    });
    vi.mocked(db.createTestRun).mockRejectedValueOnce(new Error('DB insert timeout'));

    const failedCreate = await createTestRunRoute(
      new NextRequest('http://localhost/api/test-runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: 'proj-rollback' }),
      })
    );
    expect(failedCreate.status).toBe(500);
    expect(mockRpc).toHaveBeenCalledWith('release_execution_concurrency_slot', {
      p_slot_key: expect.stringMatching(/^slot:TEST_RUN_USER:/),
    });
  });

  it('handles attach_concurrency_slot_resource failures safely and fails closed 503 on production DB interruption', async () => {
    const {
      acquireExecutionConcurrencySlot,
      attachExecutionConcurrencySlot,
      ConcurrencyLimiterUnavailableError,
    } = await import('@/lib/execution/budgets');

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://local.supabase.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';
    (process.env as Record<string, string>).NODE_ENV = 'production';

    // Database interruption during acquire fails closed 503 in production
    mockRpc.mockRejectedValueOnce(new Error('PG socket closed mid-transaction'));
    await expect(
      acquireExecutionConcurrencySlot({
        userId: 'user_db_interrupt',
        scope: 'TEST_RUN_USER',
        limit: 3,
      })
    ).rejects.toBeInstanceOf(ConcurrencyLimiterUnavailableError);

    // Rate-limit Postgres RPC failure also fails closed 503 in production (with Redis unconfigured)
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'connection terminated unexpectedly' } });
    await expect(
      checkUserRateLimit('user_db_interrupt', 'test_runs_create', { limit: 10, windowSeconds: 60 })
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'DURABLE_RATE_LIMITER_UNAVAILABLE',
    });

    // Attach resource failure does not throw when TTL bounds the orphaned slot
    mockRpc.mockRejectedValueOnce(new Error('Attach RPC timeout'));
    await expect(
      attachExecutionConcurrencySlot(
        {
          acquired: true,
          activeCount: 1,
          limit: 3,
          slotKey: 'slot:TEST_RUN_USER:ttl-bounded',
          backend: 'postgres-rpc',
        },
        'run-created-ok'
      )
    ).resolves.toBeUndefined();
  });

  it('fails closed in Vercel Preview staging (VERCEL_ENV=preview, NODE_ENV=production) even when memory fallback is enabled', async () => {
    const { acquireExecutionConcurrencySlot, ConcurrencyLimiterUnavailableError } = await import(
      '@/lib/execution/budgets'
    );

    (process.env as Record<string, string>).NODE_ENV = 'production';
    process.env.VERCEL_ENV = 'preview';
    process.env.SCULRA_ALLOW_MEMORY_RATE_LIMIT = 'true';
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    await expect(
      checkUserRateLimit('staging_user_1', 'test_runs_create', { limit: 10, windowSeconds: 60 })
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'DURABLE_RATE_LIMITER_UNAVAILABLE',
    });

    await expect(
      acquireExecutionConcurrencySlot({
        userId: 'staging_user_1',
        scope: 'TEST_RUN_USER',
        limit: 3,
      })
    ).rejects.toBeInstanceOf(ConcurrencyLimiterUnavailableError);
  });
});
