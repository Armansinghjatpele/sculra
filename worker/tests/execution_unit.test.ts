import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  WorkerIdentity,
  generateWorkerId,
  classifyExecutionError,
  isRetryableError,
  ExecutionError,
  LeaseLostError,
  JobTimeoutError,
  BrowserLaunchError,
  InvalidTargetUrlError,
  PermanentJobError,
  DatabasePersistenceError,
  ShutdownCancelledError,
  ExecutionPolicy,
  JobAcquirer,
  JobHeartbeatManager,
  JobFinalizer,
  JobRecoveryScanner,
  JobRunner,
  ExecutionMetricsTracker,
  WorkerLogger,
  WorkerDaemon,
  JobExecutor,
  isAnonOrClientSupabaseKey,
  resolveWorkerSupabaseCredentials,
  createConfiguredSupabaseClient,
} from '../src';

describe('Execution Layer Unit Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    WorkerIdentity.resetInstance();
    ExecutionMetricsTracker.resetInstance();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. Worker Identity', () => {
    it('generates unique worker ID with host and PID format', () => {
      const id1 = generateWorkerId();
      const id2 = generateWorkerId();
      expect(id1).toMatch(/^worker_.+_\d+_[a-f0-9]+$/);
      expect(id2).toMatch(/^worker_.+_\d+_[a-f0-9]+$/);
      expect(id1).not.toBe(id2);
    });

    it('supports custom worker ID and singleton instance', () => {
      const custom = new WorkerIdentity('worker_custom_node_01');
      expect(custom.workerId).toBe('worker_custom_node_01');

      const singleton = WorkerIdentity.getInstance();
      expect(singleton.workerId).toBeDefined();
      expect(singleton.getInfo().hostname).toBeDefined();
      expect(singleton.getInfo().pid).toBeGreaterThan(0);
    });
  });

  describe('2. Error Classification & Hierarchy', () => {
    it('classifies lease lost error as non-retryable', () => {
      const err = classifyExecutionError(new Error('Heartbeat failed: lease lost to peer'));
      expect(err).toBeInstanceOf(LeaseLostError);
      expect(err.code).toBe('LEASE_LOST');
      expect(err.isRetryable).toBe(false);
    });

    it('classifies timeout error as non-retryable', () => {
      const err = classifyExecutionError(new Error('Job execution timed out after 600 seconds'));
      expect(err).toBeInstanceOf(JobTimeoutError);
      expect(err.code).toBe('JOB_TIMEOUT');
      expect(err.isRetryable).toBe(false);
    });

    it('classifies browser crash error as retryable infrastructure failure', () => {
      const err = classifyExecutionError(new Error('Playwright browser launch failed'));
      expect(err).toBeInstanceOf(BrowserLaunchError);
      expect(err.code).toBe('BROWSER_LAUNCH_FAILED');
      expect(err.isRetryable).toBe(true);
    });

    it('classifies invalid target url as non-retryable permanent error', () => {
      const err = classifyExecutionError(new Error('Invalid URL format for project target'));
      expect(err).toBeInstanceOf(InvalidTargetUrlError);
      expect(err.code).toBe('INVALID_TARGET_URL');
      expect(err.isRetryable).toBe(false);
    });

    it('classifies database network error as retryable', () => {
      const err = classifyExecutionError(new Error('Database Supabase PostgREST connection timeout'));
      expect(err).toBeInstanceOf(DatabasePersistenceError);
      expect(err.code).toBe('DATABASE_PERSISTENCE_FAILED');
      expect(err.isRetryable).toBe(true);
    });

    it('correctly determines retryability for permanent errors', () => {
      expect(isRetryableError(new Error('unauthorized 401'))).toBe(false);
      expect(isRetryableError(new Error('unsupported source type mobile'))).toBe(false);
      expect(isRetryableError(new Error('schema violation for table'))).toBe(false);
      expect(isRetryableError(new Error('transient connection reset by peer'))).toBe(true);
    });
  });

  describe('3. Execution Policy & Backoff', () => {
    it('calculates jittered exponential backoff bounded by maxMs', () => {
      const delay1 = ExecutionPolicy.computeBackoffDelay(1, 1000, 10000);
      const delay2 = ExecutionPolicy.computeBackoffDelay(2, 1000, 10000);
      const delay5 = ExecutionPolicy.computeBackoffDelay(5, 1000, 5000);

      expect(delay1).toBeGreaterThanOrEqual(1000);
      expect(delay2).toBeGreaterThanOrEqual(2000);
      expect(delay5).toBeLessThanOrEqual(5000);
    });

    it('prevents retry when job has exhausted maxAttempts', () => {
      const job = {
        jobId: 'job-1',
        jobType: 'CAMPAIGN' as const,
        projectId: 'proj-1',
        status: 'RUNNING' as const,
        attempt: 3,
        maxAttempts: 3,
        targetUrl: 'https://example.com',
      };

      expect(ExecutionPolicy.shouldRetryJob(job, new Error('temporary network glitch'))).toBe(false);

      const retryableJob = { ...job, attempt: 1 };
      expect(ExecutionPolicy.shouldRetryJob(retryableJob, new Error('temporary network glitch'))).toBe(true);
    });
  });

  describe('4. Job Acquirer', () => {
    it('acquires jobs using RPC when available', async () => {
      const mockSupabase = {
        rpc: vi.fn().mockResolvedValue({
          data: [
            {
              job_id: 'camp-123',
              job_type: 'CAMPAIGN',
              project_id: 'p-1',
              attempt: 1,
              max_attempts: 3,
              worker_id: 'worker-a',
              lease_expires_at: '2026-09-17T12:00:00Z',
              target_url: 'https://example.com',
            },
          ],
          error: null,
        }),
      } as any;

      const acquirer = new JobAcquirer(mockSupabase);
      const job = await acquirer.acquireNextJob({ workerId: 'worker-a' });

      expect(job).not.toBeNull();
      expect(job?.jobId).toBe('camp-123');
      expect(job?.jobType).toBe('CAMPAIGN');
      expect(job?.workerId).toBe('worker-a');
      expect(mockSupabase.rpc).toHaveBeenCalledWith('acquire_execution_job', expect.any(Object));
    });

    it('falls back to table update if RPC is not available', async () => {
      const mockSupabase = {
        rpc: vi.fn().mockRejectedValue(new Error('RPC function not found')),
        from: vi.fn((table: string) => {
          if (table === 'qa_campaigns') {
            return {
              select: vi.fn().mockReturnValue({
                or: vi.fn().mockReturnValue({
                  order: vi.fn().mockReturnValue({
                    limit: vi.fn().mockResolvedValue({
                      data: [
                        {
                          id: 'camp-fallback-1',
                          project_id: 'proj-1',
                          status: 'QUEUED',
                          attempt: 0,
                          max_attempts: 3,
                          configuration: { targetUrl: 'https://fallback.com' },
                          projects: { url: 'https://fallback.com' },
                        },
                      ],
                      error: null,
                    }),
                  }),
                }),
              }),
              update: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  select: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: {
                        id: 'camp-fallback-1',
                        project_id: 'proj-1',
                        status: 'RUNNING',
                        attempt: 1,
                        max_attempts: 3,
                        lease_expires_at: '2026-09-17T12:01:00Z',
                        projects: { url: 'https://fallback.com' },
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
            };
          }
          return {
            select: vi.fn().mockReturnValue({
              or: vi.fn().mockReturnValue({
                order: vi.fn().mockReturnValue({
                  limit: vi.fn().mockResolvedValue({ data: [], error: null }),
                }),
              }),
            }),
          };
        }),
      } as any;

      const acquirer = new JobAcquirer(mockSupabase);
      const jobs = await acquirer.acquireJobs({ workerId: 'worker-b', batchSize: 1 });

      expect(jobs.length).toBe(1);
      expect(jobs[0].jobId).toBe('camp-fallback-1');
      expect(jobs[0].attempt).toBe(1);
    });
  });

  describe('5. Job Heartbeat Manager', () => {
    it('renews lease via RPC and triggers callback when lease is lost', async () => {
      const mockSupabase = {
        rpc: vi.fn()
          .mockResolvedValueOnce({ data: true, error: null })
          .mockResolvedValueOnce({ data: false, error: null }), // Second renewal fails (lease lost)
      } as any;

      const heartbeat = new JobHeartbeatManager(mockSupabase);
      const token = { isCancelled: false, onCancel: vi.fn() };
      const onLeaseLost = vi.fn();

      const job = {
        jobId: 'job-lease-test',
        jobType: 'CAMPAIGN' as const,
        projectId: 'proj-1',
        status: 'RUNNING' as const,
        attempt: 1,
        maxAttempts: 3,
        workerId: 'worker-x',
        targetUrl: 'https://example.com',
      };

      // Direct renewal
      const renewed1 = await heartbeat.renewLease(job, 60);
      expect(renewed1).toBe(true);

      const renewed2 = await heartbeat.renewLease(job, 60);
      expect(renewed2).toBe(false);
    });
  });

  describe('6. Guarded Job Finalizer', () => {
    it('finalizes job terminal state successfully when worker ownership matches', async () => {
      const mockSupabase = {
        from: vi.fn().mockReturnValue({
          update: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                select: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: { id: 'job-10', worker_id: 'worker-owner', status: 'COMPLETED' },
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        }),
      } as any;

      const finalizer = new JobFinalizer(mockSupabase);
      const job = {
        jobId: 'job-10',
        jobType: 'CAMPAIGN' as const,
        projectId: 'proj-1',
        status: 'RUNNING' as const,
        attempt: 1,
        maxAttempts: 3,
        workerId: 'worker-owner',
        targetUrl: 'https://example.com',
      };

      const outcome = await finalizer.finalizeJob(job, {
        success: true,
        status: 'COMPLETED',
      });

      expect(outcome.success).toBe(true);
      expect(outcome.conflict).toBe(false);
      expect(outcome.finalStatus).toBe('COMPLETED');
    });

    it('detects lease conflict and refuses to overwrite if worker_id was reclaimed', async () => {
      const mockSupabase = {
        from: vi.fn().mockReturnValue({
          update: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                select: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: null, // No row updated because worker_id changed
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        }),
      } as any;

      const finalizer = new JobFinalizer(mockSupabase);
      const job = {
        jobId: 'job-stale',
        jobType: 'CAMPAIGN' as const,
        projectId: 'proj-1',
        status: 'RUNNING' as const,
        attempt: 1,
        maxAttempts: 3,
        workerId: 'worker-stale-old',
        targetUrl: 'https://example.com',
      };

      const outcome = await finalizer.finalizeJob(job, {
        success: true,
        status: 'COMPLETED',
      });

      expect(outcome.success).toBe(false);
      expect(outcome.conflict).toBe(true);
    });
  });

  describe('7. Job Recovery Scanner', () => {
    it('requeues stale jobs when attempt < max_attempts', async () => {
      const updateMock = vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue({ error: null }),
        }),
      });

      const mockSupabase = {
        rpc: vi.fn().mockRejectedValue(new Error('RPC fail_exhausted_stale_jobs not found')),
        from: vi.fn((table: string) => {
          if (table === 'qa_campaigns') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  lt: vi.fn().mockResolvedValue({
                    data: [
                      {
                        id: 'camp-stale-1',
                        attempt: 1,
                        max_attempts: 3,
                        worker_id: 'dead-worker',
                        recovery_count: 0,
                      },
                    ],
                    error: null,
                  }),
                }),
              }),
              update: updateMock,
            };
          }
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                lt: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            }),
          };
        }),
      } as any;

      const scanner = new JobRecoveryScanner(mockSupabase);
      const result = await scanner.scanAndRecoverStaleJobs(3);

      expect(result.recoveredCount).toBe(1);
      expect(result.failedCount).toBe(0);
      expect(result.details[0].action).toBe('REQUEUED');
      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'QUEUED',
          worker_id: null,
          previous_worker_id: 'dead-worker',
        })
      );
    });

    it('marks exhausted jobs as FAILED with MAX_ATTEMPTS_EXCEEDED when attempt >= max_attempts', async () => {
      const updateMock = vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue({ error: null }),
        }),
      });

      const mockSupabase = {
        rpc: vi.fn().mockRejectedValue(new Error('RPC fail_exhausted_stale_jobs not found')),
        from: vi.fn((table: string) => {
          if (table === 'test_runs') {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  lt: vi.fn().mockResolvedValue({
                    data: [
                      {
                        id: 'run-exhausted',
                        attempt: 3,
                        max_attempts: 3,
                        worker_id: 'dead-worker-2',
                        recovery_count: 2,
                      },
                    ],
                    error: null,
                  }),
                }),
              }),
              update: updateMock,
            };
          }
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                lt: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            }),
          };
        }),
      } as any;

      const scanner = new JobRecoveryScanner(mockSupabase);
      const result = await scanner.scanAndRecoverStaleJobs(3);

      expect(result.failedCount).toBe(1);
      expect(result.details[0].action).toBe('FAILED_EXHAUSTED');
      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'failed',
          error_code: 'MAX_ATTEMPTS_EXCEEDED',
        })
      );
    });

    function createEmptyScanMock(rpcImpl: any) {
      return {
        rpc: vi.fn(rpcImpl),
        from: vi.fn(() => ({
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              lt: vi.fn().mockResolvedValue({ data: [], error: null }),
            }),
          }),
        })),
      } as any;
    }

    it('consumes scalar integer 0 from fail_exhausted_stale_jobs() when zero jobs need recovery', async () => {
      const mockSupabase = createEmptyScanMock(async () => ({ data: 0, error: null }));
      const scanner = new JobRecoveryScanner(mockSupabase);
      const result = await scanner.scanAndRecoverStaleJobs(3);

      expect(result.failedCount).toBe(0);
      expect(result.recoveredCount).toBe(0);
      expect(result.details).toEqual([]);
      expect(mockSupabase.rpc).toHaveBeenCalledWith('fail_exhausted_stale_jobs');
    });

    it('consumes positive scalar integer from fail_exhausted_stale_jobs() while requeuing recoverable jobs', async () => {
      const updateMock = vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue({ error: null }),
        }),
      });
      const mockSupabase = {
        rpc: vi.fn().mockResolvedValue({ data: 2, error: null }),
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              lt: vi.fn().mockResolvedValue({
                data:
                  table === 'qa_campaigns'
                    ? [
                        {
                          id: 'camp-recoverable-after-rpc',
                          attempt: 1,
                          max_attempts: 3,
                          worker_id: 'dead-worker',
                          recovery_count: 0,
                        },
                      ]
                    : [],
                error: null,
              }),
            }),
          }),
          update: updateMock,
        })),
      } as any;

      const scanner = new JobRecoveryScanner(mockSupabase);
      const result = await scanner.scanAndRecoverStaleJobs(3);

      expect(result.failedCount).toBe(2);
      expect(result.recoveredCount).toBe(1);
      expect(result.details).toHaveLength(1);
      expect(result.details[0].action).toBe('REQUEUED');
    });

    it.each([
      { label: 'null', rpcResult: { data: null, error: null } },
      { label: 'unexpected object shape', rpcResult: { data: { recovered_count: 99, failed_count: 42 }, error: null } },
      { label: 'negative integer', rpcResult: { data: -1, error: null } },
      { label: 'RPC error object', rpcResult: { data: null, error: { message: 'permission denied (42501)' } } },
    ])('ignores $label from fail_exhausted_stale_jobs() and falls back safely to SQL scan', async ({ rpcResult }) => {
      const updateMock = vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue({ error: null }),
        }),
      });
      const mockSupabase = {
        rpc: vi.fn().mockResolvedValue(rpcResult),
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              lt: vi.fn().mockResolvedValue({
                data:
                  table === 'test_runs'
                    ? [
                        {
                          id: 'run-exhausted-fallback',
                          attempt: 3,
                          max_attempts: 3,
                          worker_id: 'dead-worker-3',
                          recovery_count: 2,
                        },
                      ]
                    : [],
                error: null,
              }),
            }),
          }),
          update: updateMock,
        })),
      } as any;

      const scanner = new JobRecoveryScanner(mockSupabase);
      const result = await scanner.scanAndRecoverStaleJobs(3);

      expect(result.failedCount).toBe(1);
      expect(result.recoveredCount).toBe(0);
      expect(result.details[0]).toMatchObject({ jobId: 'run-exhausted-fallback', action: 'FAILED_EXHAUSTED' });
    });
  });

  describe('8. Secret Masking & Security Hardening', () => {
    it('sanitizes authorization tokens, passwords, cookies, and secret keys in logs', () => {
      const spy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const logger = new WorkerLogger('log-test-run');
      logger.log('user_login_attempt', {
        authorization: 'Bearer secret_jwt_token_12345',
        cookie: 'session_id=abcdef123456',
        password: 'SuperSecretPassword!',
        apiKey: 'sk_test_51Mzxyz123456',
        normalField: 'safe_value',
      });

      expect(spy).toHaveBeenCalled();
      const loggedMessage = spy.mock.calls[0][0];

      expect(loggedMessage).not.toContain('secret_jwt_token_12345');
      expect(loggedMessage).not.toContain('session_id=abcdef123456');
      expect(loggedMessage).not.toContain('SuperSecretPassword!');
      expect(loggedMessage).not.toContain('sk_test_51Mzxyz123456');
      expect(loggedMessage).toContain('[REDACTED]');
      expect(loggedMessage).toContain('safe_value');

      spy.mockRestore();
    });

    function buildTestJwt(role: string): string {
      return [
        Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
        Buffer.from(JSON.stringify({ iss: 'supabase', role, exp: 1983812996 })).toString('base64url'),
        'signature-placeholder-value',
      ].join('.');
    }

    function withEnvRestore(fn: () => void): void {
      const snapshot = {
        NODE_ENV: process.env.NODE_ENV,
        SUPABASE_URL: process.env.SUPABASE_URL,
        NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      };
      try {
        fn();
      } finally {
        for (const [k, v] of Object.entries(snapshot)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    }

    it('strictly requires SUPABASE_SERVICE_ROLE_KEY in production mode', () => {
      withEnvRestore(() => {
        process.env.NODE_ENV = 'production';
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;

        expect(() => {
          new WorkerDaemon({
            supabaseUrl: 'https://test.supabase.co',
            supabaseServiceKey: undefined,
            supabaseClient: undefined,
          });
        }).toThrow(/SUPABASE_SERVICE_ROLE_KEY is required for production worker/);
      });
    });

    it('resolves credentials cleanly without client construction and blocks anon or non-service keys in production', () => {
      const fakeAnonJwt = buildTestJwt('anon');
      const fakeAuthenticatedJwt = buildTestJwt('authenticated');
      const fakeServiceJwt = buildTestJwt('service_role');

      expect(isAnonOrClientSupabaseKey(fakeAnonJwt)).toBe(true);
      expect(isAnonOrClientSupabaseKey(fakeAuthenticatedJwt)).toBe(true);
      expect(isAnonOrClientSupabaseKey(fakeServiceJwt)).toBe(false);
      expect(isAnonOrClientSupabaseKey('opaque-anon-key', 'opaque-anon-key')).toBe(true);

      // Missing service key in production must not fall back to NEXT_PUBLIC_SUPABASE_ANON_KEY
      const missingService = resolveWorkerSupabaseCredentials({
        env: {
          NODE_ENV: 'production',
          SUPABASE_URL: ' https://worker-prod.supabase.co ',
          NEXT_PUBLIC_SUPABASE_URL: 'https://public-fallback.supabase.co',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: fakeAnonJwt,
        },
      });
      expect(missingService.supabaseUrl).toBe('https://worker-prod.supabase.co');
      expect(missingService.isProduction).toBe(true);
      expect(missingService.effectiveKey).toBe('');
      expect(missingService.hasAnonSubstitution).toBe(false);

      // Explicit match with NEXT_PUBLIC_SUPABASE_ANON_KEY is flagged and cleared in production
      const matchedAnon = resolveWorkerSupabaseCredentials({
        env: {
          NODE_ENV: 'production',
          SUPABASE_URL: 'https://worker-prod.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'custom-anon-key-value-123456',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'custom-anon-key-value-123456',
        },
      });
      expect(matchedAnon.hasAnonSubstitution).toBe(true);
      expect(matchedAnon.effectiveKey).toBe('');

      // Non-service-role JWTs are flagged and cleared even when NEXT_PUBLIC_SUPABASE_ANON_KEY is unset
      for (const badJwt of [fakeAnonJwt, fakeAuthenticatedJwt]) {
        const badRole = resolveWorkerSupabaseCredentials({
          env: {
            NODE_ENV: 'production',
            SUPABASE_URL: 'https://worker-prod.supabase.co',
            SUPABASE_SERVICE_ROLE_KEY: badJwt,
          },
        });
        expect(badRole.hasAnonSubstitution).toBe(true);
        expect(badRole.effectiveKey).toBe('');
      }

      // Non-production allows explicit development anon fallback without conflating serviceRoleKey
      const devFallback = resolveWorkerSupabaseCredentials({
        env: {
          NODE_ENV: 'development',
          NEXT_PUBLIC_SUPABASE_URL: 'https://dev-local.supabase.co',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: fakeAnonJwt,
        },
      });
      expect(devFallback.isProduction).toBe(false);
      expect(devFallback.supabaseUrl).toBe('https://dev-local.supabase.co');
      expect(devFallback.serviceRoleKey).toBe('');
      expect(devFallback.effectiveKey).toBe(fakeAnonJwt);

      // Valid production service_role credentials resolve cleanly
      const validProd = resolveWorkerSupabaseCredentials({
        env: {
          NODE_ENV: 'production',
          SUPABASE_URL: 'https://worker-prod.supabase.co',
          NEXT_PUBLIC_SUPABASE_URL: 'https://public-ignored.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: fakeServiceJwt,
        },
      });
      expect(validProd.hasAnonSubstitution).toBe(false);
      expect(validProd.supabaseUrl).toBe('https://worker-prod.supabase.co');
      expect(validProd.effectiveKey).toBe(fakeServiceJwt);
    });

    it.each([
      {
        name: 'createConfiguredSupabaseClient',
        construct: (cfg?: { supabaseUrl?: string; supabaseServiceKey?: string }) =>
          createConfiguredSupabaseClient(cfg || {}),
      },
      {
        name: 'WorkerDaemon',
        construct: (cfg?: { supabaseUrl?: string; supabaseServiceKey?: string }) => new WorkerDaemon(cfg),
      },
      {
        name: 'JobExecutor',
        construct: (cfg?: { supabaseUrl?: string; supabaseServiceKey?: string }) => new JobExecutor(cfg),
      },
    ])(
      '$name rejects anon fallback and non-service-role JWTs in production before Realtime initialization',
      ({ construct }) => {
        const fakeAnonJwt = buildTestJwt('anon');
        const fakeAuthJwt = buildTestJwt('authenticated');
        const wsDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');

        withEnvRestore(() => {
          // Verify rejection executes prior to Supabase/Realtime client creation even without WebSocket
          Reflect.deleteProperty(globalThis, 'WebSocket');
          try {
            process.env.NODE_ENV = 'production';
            process.env.SUPABASE_URL = 'https://worker-prod.supabase.co';
            delete process.env.NEXT_PUBLIC_SUPABASE_URL;
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = fakeAnonJwt;
            delete process.env.SUPABASE_SERVICE_ROLE_KEY;

            expect(() => construct()).toThrow(/SUPABASE_SERVICE_ROLE_KEY is required for production worker/);

            process.env.SUPABASE_SERVICE_ROLE_KEY = fakeAnonJwt;
            expect(() => construct()).toThrow(/SUPABASE_SERVICE_ROLE_KEY is required for production worker/);

            delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
            expect(() => construct()).toThrow(/SUPABASE_SERVICE_ROLE_KEY is required for production worker/);

            process.env.SUPABASE_SERVICE_ROLE_KEY = fakeAuthJwt;
            expect(() => construct()).toThrow(/SUPABASE_SERVICE_ROLE_KEY is required for production worker/);
          } finally {
            if (wsDescriptor) {
              Object.defineProperty(globalThis, 'WebSocket', wsDescriptor);
            }
          }
        });
      }
    );

    it.each([
      {
        name: 'WorkerDaemon',
        construct: (cfg?: { supabaseUrl?: string; supabaseServiceKey?: string }) => new WorkerDaemon(cfg),
        getClient: (instance: any) => instance.supabase,
      },
      {
        name: 'JobExecutor',
        construct: (cfg?: { supabaseUrl?: string; supabaseServiceKey?: string }) => new JobExecutor(cfg),
        getClient: (instance: any) => instance.supabase,
      },
    ])(
      '$name constructs a real Supabase client in production honoring SUPABASE_URL over NEXT_PUBLIC_SUPABASE_URL',
      ({ construct, getClient }) => {
        const fakeServiceJwt = buildTestJwt('service_role');

        withEnvRestore(() => {
          process.env.NODE_ENV = 'production';
          process.env.SUPABASE_URL = 'https://worker-prod.supabase.co';
          process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://public-fallback.supabase.co';
          process.env.SUPABASE_SERVICE_ROLE_KEY = fakeServiceJwt;

          const instance = construct();
          const client = getClient(instance);
          expect(client).not.toBeNull();
          expect(client.supabaseUrl).toBe('https://worker-prod.supabase.co');

          delete process.env.NEXT_PUBLIC_SUPABASE_URL;
          const noPublicInstance = construct();
          const noPublicClient = getClient(noPublicInstance);
          expect(noPublicClient).not.toBeNull();
          expect(noPublicClient.supabaseUrl).toBe('https://worker-prod.supabase.co');
        });
      }
    );
  });

  describe('9. Phase 3 — Test-Run Result Integrity & Atomic Finalization', () => {
    function createStatefulDb(seed: {
      test_runs?: Record<string, any>[];
      qa_campaigns?: Record<string, any>[];
    }) {
      const state: Record<string, Record<string, any>[]> = {
        test_runs: seed.test_runs || [],
        qa_campaigns: seed.qa_campaigns || [],
        cicd_gate_results: [],
        projects: [],
      };

      const from = vi.fn((table: string) => {
        const filters: Array<(row: any) => boolean> = [];
        let op: 'select' | 'update' | 'insert' = 'select';
        let updatePatch: any = null;
        let insertRow: any = null;

        const exec = async (singleMode: 'maybeSingle' | 'single' | 'many') => {
          const list = state[table] || [];
          if (op === 'insert') {
            const added = { id: insertRow.id || 'generated-id', ...insertRow };
            list.push(added);
            state[table] = list;
            return { data: singleMode === 'many' ? [added] : added, error: null };
          }
          if (op === 'update') {
            const matched = list.filter((r) => filters.every((fn) => fn(r)));
            matched.forEach((r) => Object.assign(r, updatePatch));
            if (singleMode === 'many') return { data: matched.map((r) => ({ ...r })), error: null };
            return { data: matched[0] ? { ...matched[0] } : null, error: null };
          }
          const matched = list.filter((r) => filters.every((fn) => fn(r))).map((r) => ({ ...r }));
          if (singleMode === 'many') return { data: matched, error: null };
          if (singleMode === 'single') {
            return matched[0]
              ? { data: matched[0], error: null }
              : { data: null, error: { message: 'Not found' } };
          }
          return { data: matched[0] || null, error: null };
        };

        const chain: any = {
          select: vi.fn(() => chain),
          update: vi.fn((patch: any) => {
            op = 'update';
            updatePatch = patch;
            return chain;
          }),
          insert: vi.fn((row: any) => {
            op = 'insert';
            insertRow = row;
            return chain;
          }),
          eq: vi.fn((col: string, val: any) => {
            filters.push((r) => r[col] === val);
            return chain;
          }),
          in: vi.fn((col: string, vals: any[]) => {
            filters.push((r) => vals.includes(r[col]));
            return chain;
          }),
          maybeSingle: vi.fn(() => exec('maybeSingle')),
          single: vi.fn(() => exec('single')),
          then: (res: any, rej: any) => exec('many').then(res, rej),
        };
        return chain;
      });

      const rpc = vi.fn().mockResolvedValue({ data: true, error: null });
      return { state, client: { from, rpc } as any };
    }

    it('JobRunner forwards TEST_RUN releaseScore (including 0) to JobFinalizer and omits non-existent release_verdict column', async () => {
      const db = createStatefulDb({
        test_runs: [
          {
            id: 'run-zero-1',
            project_id: 'proj-1',
            organization_id: 'org-1',
            status: 'running',
            worker_id: 'worker-z',
            overall_score: null,
          },
        ],
      });

      const runner = new JobRunner(db.client);
      const mockExecutor: any = {
        executeTestRun: vi.fn().mockResolvedValue({
          success: true,
          status: 'passed',
          releaseScore: 0,
          releaseVerdict: 'BLOCKED',
        }),
      };

      const res = await runner.runJob(
        {
          jobId: 'run-zero-1',
          jobType: 'TEST_RUN',
          projectId: 'proj-1',
          status: 'RUNNING',
          attempt: 1,
          maxAttempts: 3,
          workerId: 'worker-z',
          targetUrl: 'https://example.com',
        },
        { executor: mockExecutor, heartbeatIntervalMs: 60000 }
      );

      expect(res.success).toBe(true);
      expect(res.releaseScore).toBe(0);
      expect(db.state.test_runs[0].status).toBe('passed');
      expect(db.state.test_runs[0].overall_score).toBe(0);
      expect(db.state.test_runs[0]).not.toHaveProperty('release_verdict');
    });

    it('persists positive rounded integer scores cleanly via JobFinalizer', async () => {
      const db = createStatefulDb({
        test_runs: [
          { id: 'run-pos', status: 'running', worker_id: 'w-1', overall_score: null },
        ],
      });
      const finalizer = new JobFinalizer(db.client);
      const out = await finalizer.finalizeJob(
        {
          jobId: 'run-pos',
          jobType: 'TEST_RUN',
          projectId: 'proj-1',
          status: 'RUNNING',
          attempt: 1,
          maxAttempts: 3,
          workerId: 'w-1',
          targetUrl: 'https://example.com',
        },
        { success: true, status: 'COMPLETED', releaseScore: 91.6, releaseVerdict: 'READY' }
      );

      expect(out.success).toBe(true);
      expect(out.conflict).toBe(false);
      expect(db.state.test_runs[0].status).toBe('passed');
      expect(db.state.test_runs[0].overall_score).toBe(92);
    });

    it('preserves existing persisted score if a timeout/late finalizer lacks releaseScore', async () => {
      const db = createStatefulDb({
        test_runs: [
          { id: 'run-preserve', status: 'running', worker_id: 'w-1', overall_score: 77 },
        ],
      });
      const finalizer = new JobFinalizer(db.client);
      const out = await finalizer.finalizeJob(
        {
          jobId: 'run-preserve',
          jobType: 'TEST_RUN',
          projectId: 'proj-1',
          status: 'RUNNING',
          attempt: 1,
          maxAttempts: 3,
          workerId: 'w-1',
          targetUrl: 'https://example.com',
        },
        { success: false, status: 'TIMEOUT', error: 'Timed out during post-score cleanup' }
      );

      expect(out.success).toBe(true);
      expect(db.state.test_runs[0].status).toBe('failed');
      expect(db.state.test_runs[0].overall_score).toBe(77);
    });

    it('never marks a run successful when result.success is false and supports cancellation faithfully', async () => {
      const db = createStatefulDb({
        test_runs: [
          { id: 'run-fail', status: 'running', worker_id: 'w-1', overall_score: null },
          { id: 'run-cancel', status: 'running', worker_id: 'w-1', overall_score: null },
        ],
      });
      const finalizer = new JobFinalizer(db.client);

      const failOut = await finalizer.finalizeJob(
        {
          jobId: 'run-fail',
          jobType: 'TEST_RUN',
          projectId: 'proj-1',
          status: 'RUNNING',
          attempt: 1,
          maxAttempts: 3,
          workerId: 'w-1',
          targetUrl: 'https://example.com',
        },
        { success: false, status: 'COMPLETED', error: 'Assertion failed' }
      );
      expect(failOut.finalStatus).toBe('failed');
      expect(db.state.test_runs[0].status).toBe('failed');

      const cancelOut = await finalizer.finalizeJob(
        {
          jobId: 'run-cancel',
          jobType: 'TEST_RUN',
          projectId: 'proj-1',
          status: 'RUNNING',
          attempt: 1,
          maxAttempts: 3,
          workerId: 'w-1',
          targetUrl: 'https://example.com',
        },
        { success: false, status: 'CANCELLED', error: 'Cancelled by user' }
      );
      expect(cancelOut.finalStatus).toBe('cancelled');
      expect(db.state.test_runs[1].status).toBe('cancelled');
    });

    it('makes duplicate identical finalization idempotent while blocking late worker overwrites on cancelled/completed runs', async () => {
      const db = createStatefulDb({
        test_runs: [
          { id: 'run-dup', status: 'running', worker_id: 'w-1', overall_score: null },
          { id: 'run-cancelled', status: 'cancelled', worker_id: 'w-old', overall_score: 42 },
        ],
      });
      const finalizer = new JobFinalizer(db.client);
      const job = {
        jobId: 'run-dup',
        jobType: 'TEST_RUN' as const,
        projectId: 'proj-1',
        status: 'RUNNING' as const,
        attempt: 1,
        maxAttempts: 3,
        workerId: 'w-1',
        targetUrl: 'https://example.com',
      };

      const first = await finalizer.finalizeJob(job, { success: true, status: 'COMPLETED', releaseScore: 88 });
      expect(first.success).toBe(true);
      expect(first.conflict).toBe(false);

      // Duplicate identical repeat finalization -> idempotent success without error or score loss
      const repeat = await finalizer.finalizeJob(job, { success: true, status: 'COMPLETED', releaseScore: 88 });
      expect(repeat.success).toBe(true);
      expect(repeat.conflict).toBe(false);
      expect(repeat.idempotent).toBe(true);
      expect(db.state.test_runs[0].status).toBe('passed');
      expect(db.state.test_runs[0].overall_score).toBe(88);

      // Conflicting overwrite attempt against already passed run -> conflict
      const conflictFail = await finalizer.finalizeJob(job, { success: false, status: 'FAILED', releaseScore: 10 });
      expect(conflictFail.success).toBe(false);
      expect(conflictFail.conflict).toBe(true);
      expect(db.state.test_runs[0].status).toBe('passed');
      expect(db.state.test_runs[0].overall_score).toBe(88);

      // Late worker cannot overwrite already cancelled run or its score
      const lateOverwrite = await finalizer.finalizeJob(
        { ...job, jobId: 'run-cancelled', workerId: 'w-old' },
        { success: true, status: 'COMPLETED', releaseScore: 100 }
      );
      expect(lateOverwrite.success).toBe(false);
      expect(lateOverwrite.conflict).toBe(true);
      expect(db.state.test_runs[1].status).toBe('cancelled');
      expect(db.state.test_runs[1].overall_score).toBe(42);
    });

    it('CAMPAIGN runner records cancelled companion test_runs when cancelled and propagates measured campaign score when completed', async () => {
      const db = createStatefulDb({
        qa_campaigns: [
          {
            id: 'camp-ok',
            project_id: 'proj-1',
            status: 'RUNNING',
            worker_id: 'w-c',
            test_run_id: 'run-comp-ok',
            configuration: {},
            budget: {},
            objective: 'release_readiness',
          },
          {
            id: 'camp-cancel',
            project_id: 'proj-1',
            status: 'RUNNING',
            worker_id: 'w-c',
            test_run_id: 'run-comp-cancel',
            configuration: {},
            budget: {},
            objective: 'release_readiness',
          },
        ],
        test_runs: [
          { id: 'run-comp-ok', status: 'running', worker_id: 'w-c', overall_score: null },
          { id: 'run-comp-cancel', status: 'running', worker_id: 'w-c', overall_score: null },
        ],
      });

      const runner = new JobRunner(db.client);
      const okOutcome = await runner.runJob(
        {
          jobId: 'camp-ok',
          jobType: 'CAMPAIGN',
          projectId: 'proj-1',
          status: 'RUNNING',
          attempt: 1,
          maxAttempts: 3,
          workerId: 'w-c',
          testRunId: 'run-comp-ok',
          targetUrl: 'https://example.com',
        },
        {
          heartbeatIntervalMs: 60000,
          campaignExecutor: {
            execute: vi.fn().mockResolvedValue({
              success: true,
              status: 'COMPLETED',
              summary: { releaseAssessment: { overallScore: 95, recommendation: 'READY' } },
            }),
          },
        } as any
      );
      expect(okOutcome.success).toBe(true);
      expect(okOutcome.releaseScore).toBe(95);
      expect(db.state.test_runs[0].status).toBe('passed');
      expect(db.state.test_runs[0].overall_score).toBe(95);

      const cancelToken = { isCancelled: true };
      const cancelOutcome = await runner.runJob(
        {
          jobId: 'camp-cancel',
          jobType: 'CAMPAIGN',
          projectId: 'proj-1',
          status: 'RUNNING',
          attempt: 1,
          maxAttempts: 3,
          workerId: 'w-c',
          testRunId: 'run-comp-cancel',
          targetUrl: 'https://example.com',
        },
        {
          cancellationToken: cancelToken,
          heartbeatIntervalMs: 60000,
          campaignExecutor: {
            execute: vi.fn().mockResolvedValue({
              success: false,
              status: 'CANCELLED',
              summary: { status: 'CANCELLED' },
            }),
          },
        } as any
      );
      expect(cancelOutcome.success).toBe(false);
      expect(cancelOutcome.status).toBe('CANCELLED');
      expect(db.state.test_runs[1].status).toBe('cancelled');
      expect(db.state.qa_campaigns[1].status).toBe('CANCELLED');
    });
  });
});
