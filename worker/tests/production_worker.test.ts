// ==============================================================================
// Prompt 53: Production Worker Containerization & Infrastructure Test Suite
// ==============================================================================
// Verifies configuration validation, missing service-role key enforcement,
// health & readiness HTTP states, graceful shutdown, job drain semantics,
// error classification, zero secret leakage, browser smoke test, and queue execution.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  validateWorkerConfig,
  getSafeWorkerConfig,
  WorkerConfig,
  WORKER_ENV_SCHEMA,
} from '../src/config';
import {
  StartupConfigurationError,
  DatabaseConnectionError,
  BrowserInitializationError,
  QueueError,
  WorkerExecutionError,
  CancellationError,
  ShutdownTimeoutError,
} from '../src/errors';
import { WorkerHealthServer, WorkerHealthState } from '../src/health';
import { ProductionWorkerServer } from '../src/server';
import { WorkerDaemon } from '../src/daemon';
import { runBrowserSmokeTest } from '../src/smoke-test';
import { JobAcquirer } from '../src/execution/job-acquirer';
import { JobRunner } from '../src/execution/job-runner';
import { JobFinalizer } from '../src/execution/job-finalizer';
import { JobRecoveryScanner } from '../src/execution/job-recovery';
import { ExecutionJob } from '../src/execution/types';
import * as http from 'node:http';

describe('Prompt 53: Production Worker Infrastructure & Containerization', () => {
  describe('Phase 3: Centralized Environment Configuration Validation', () => {
    it('classifies schema variables into REQUIRED, OPTIONAL, DEVELOPMENT_ONLY, and TEST_ONLY', () => {
      expect(WORKER_ENV_SCHEMA.SUPABASE_URL.classification).toBe('REQUIRED');
      expect(WORKER_ENV_SCHEMA.SUPABASE_SERVICE_ROLE_KEY.classification).toBe('REQUIRED');
      expect(WORKER_ENV_SCHEMA.WORKER_CONCURRENCY.classification).toBe('OPTIONAL');
      expect(WORKER_ENV_SCHEMA.NEXT_PUBLIC_SUPABASE_ANON_KEY.classification).toBe('DEVELOPMENT_ONLY');
      expect(WORKER_ENV_SCHEMA.MOCK_TEST_SERVER_PORT.classification).toBe('TEST_ONLY');
    });

    it('fails fast with StartupConfigurationError in production when SUPABASE_URL is missing', () => {
      expect(() =>
        validateWorkerConfig({
          NODE_ENV: 'production',
          SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-123456789012345',
        })
      ).toThrow(StartupConfigurationError);
    });

    it('fails fast with StartupConfigurationError in production when SUPABASE_SERVICE_ROLE_KEY is missing', () => {
      expect(() =>
        validateWorkerConfig({
          NODE_ENV: 'production',
          SUPABASE_URL: 'https://testproject.supabase.co',
        })
      ).toThrow(StartupConfigurationError);
    });

    it('rejects using NEXT_PUBLIC_SUPABASE_ANON_KEY as SUPABASE_SERVICE_ROLE_KEY in production', () => {
      const anonKey = 'sb_anon_key_abcdefghijklmnopqrstuvwxyz123';
      expect(() =>
        validateWorkerConfig({
          NODE_ENV: 'production',
          SUPABASE_URL: 'https://testproject.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: anonKey,
          NEXT_PUBLIC_SUPABASE_ANON_KEY: anonKey,
        })
      ).toThrow(StartupConfigurationError);
    });

    it('validates and extracts valid production configuration', () => {
      const config = validateWorkerConfig({
        NODE_ENV: 'production',
        SUPABASE_URL: 'https://valid-supabase.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test-service-role-key-valid-length',
        SCULRA_VAULT_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        WORKER_CONCURRENCY: '2',
        WORKER_POLL_INTERVAL_MS: '1500',
        WORKER_HEALTH_PORT: '9090',
      });

      expect(config.isProduction).toBe(true);
      expect(config.concurrency).toBe(2);
      expect(config.pollIntervalMs).toBe(1500);
      expect(config.healthPort).toBe(9090);
      expect(config.supabaseUrl).toBe('https://valid-supabase.supabase.co');
      expect(config.supabaseServiceRoleKey).toContain('test-service-role-key');
      expect(config.vaultKeyConfigured).toBe(true);
      expect(config.activeVaultKeyVersion).toBe('v1');
    });

    it('prioritizes SUPABASE_URL over NEXT_PUBLIC_SUPABASE_URL and rejects anon-role JWT even when NEXT_PUBLIC_SUPABASE_ANON_KEY is unset', () => {
      const cfg = validateWorkerConfig({
        NODE_ENV: 'production',
        SUPABASE_URL: 'https://server-primary.supabase.co',
        NEXT_PUBLIC_SUPABASE_URL: 'https://public-fallback.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-123456789012345',
        SCULRA_VAULT_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      });
      expect(cfg.supabaseUrl).toBe('https://server-primary.supabase.co');

      const anonJwt = [
        Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
        Buffer.from(JSON.stringify({ iss: 'supabase', role: 'anon', exp: 1983812996 })).toString('base64url'),
        'sig',
      ].join('.');

      expect(() =>
        validateWorkerConfig({
          NODE_ENV: 'production',
          SUPABASE_URL: 'https://server-primary.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: anonJwt,
          SCULRA_VAULT_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        })
      ).toThrow(StartupConfigurationError);
    });

    it('fails fast without leaking secrets when SCULRA_VAULT_ENCRYPTION_KEY is missing or malformed', () => {
      expect(WORKER_ENV_SCHEMA.SCULRA_VAULT_ENCRYPTION_KEY.classification).toBe('REQUIRED');

      expect(() =>
        validateWorkerConfig({
          NODE_ENV: 'production',
          SUPABASE_URL: 'https://valid-supabase.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-123456789012345',
        })
      ).toThrow(StartupConfigurationError);

      expect(() =>
        validateWorkerConfig({
          NODE_ENV: 'test',
          SCULRA_REQUIRE_VAULT_KEY: 'true',
        })
      ).toThrow(StartupConfigurationError);

      const secretSentinel = 'bad-short';
      try {
        validateWorkerConfig({
          NODE_ENV: 'production',
          SUPABASE_URL: 'https://valid-supabase.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-123456789012345',
          SCULRA_VAULT_ENCRYPTION_KEY: secretSentinel,
        });
        expect.fail('Expected malformed short vault key to throw StartupConfigurationError');
      } catch (err: any) {
        expect(err).toBeInstanceOf(StartupConfigurationError);
        expect(err.message).not.toContain(secretSentinel);
      }

      expect(() =>
        validateWorkerConfig({
          NODE_ENV: 'production',
          SUPABASE_URL: 'https://valid-supabase.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-123456789012345',
          SCULRA_VAULT_KEYS: '{invalid-json',
        })
      ).toThrow(StartupConfigurationError);

      const v2Config = validateWorkerConfig({
        NODE_ENV: 'production',
        SUPABASE_URL: 'https://valid-supabase.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-123456789012345',
        SCULRA_ACTIVE_KEY_VERSION: 'v2',
        SCULRA_VAULT_KEYS: JSON.stringify({
          v1: '1111111111111111111111111111111111111111111111111111111111111111',
          v2: '2222222222222222222222222222222222222222222222222222222222222222',
        }),
      });
      expect(v2Config.vaultKeyConfigured).toBe(true);
      expect(v2Config.activeVaultKeyVersion).toBe('v2');
    });

    it('sanitizes configuration for safe logging without exposing secrets', () => {
      const config: WorkerConfig = {
        supabaseUrl: 'https://safe-url.supabase.co',
        supabaseServiceRoleKey: 'secret_key_value_do_not_leak',
        workerId: 'worker-test-1',
        pollIntervalMs: 2000,
        concurrency: 1,
        shutdownGracePeriodMs: 30000,
        healthPort: 8080,
        leaseSeconds: 60,
        recoveryIntervalMs: 60000,
        openAiApiKey: 'sk-proj-secret-openai-key',
        sentryDsn: 'https://sentry.test/123',
        activeVaultKeyVersion: 'v1',
        vaultKeyConfigured: true,
        nodeEnv: 'production',
        isProduction: true,
      };

      const safe = getSafeWorkerConfig(config);
      const safeJson = JSON.stringify(safe);

      expect(safeJson).not.toContain('secret_key_value_do_not_leak');
      expect(safeJson).not.toContain('sk-proj-secret-openai-key');
      expect(safe.hasServiceRoleKey).toBe(true);
      expect(safe.hasOpenAiKey).toBe(true);
      expect(safe.hasVaultEncryptionKey).toBe(true);
      expect(safe.activeVaultKeyVersion).toBe('v1');
      expect(safe.workerId).toBe('worker-test-1');
    });

    it('honors runtime PORT provided by container platforms (e.g. Railway) with precedence over defaults', () => {
      // Default fallback
      const defaultConfig = validateWorkerConfig({});
      expect(defaultConfig.healthPort).toBe(8080);

      // WORKER_HEALTH_PORT override
      const workerPortConfig = validateWorkerConfig({
        WORKER_HEALTH_PORT: '8090',
      });
      expect(workerPortConfig.healthPort).toBe(8090);

      // Railway / container host PORT takes precedence
      const railwayPortConfig = validateWorkerConfig({
        PORT: '3000',
        WORKER_HEALTH_PORT: '8090',
      });
      expect(railwayPortConfig.healthPort).toBe(3000);

      // Invalid port rejected
      expect(() =>
        validateWorkerConfig({
          PORT: '70000',
        })
      ).toThrow(StartupConfigurationError);
    });
  });

  describe('Phase 4: Worker Health & Readiness HTTP Endpoints', () => {
    it('returns 200 for /health and 503 for /ready when state is STARTING', async () => {
      const healthServer = new WorkerHealthServer({
        port: 0,
        workerId: 'worker-health-test',
        concurrency: 2,
        getActiveJobsCount: () => 0,
      });
      healthServer.setState('STARTING');
      await healthServer.start();
      const port = healthServer.getBoundPort();

      try {
        const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
        expect(healthRes.status).toBe(200);
        const healthData = await healthRes.json();
        expect(healthData.status).toBe('STARTING');
        expect(healthData.workerId).toBe('worker-health-test');

        const readyRes = await fetch(`http://127.0.0.1:${port}/ready`);
        expect(readyRes.status).toBe(503);
        const readyData = await readyRes.json();
        expect(readyData.ready).toBe(false);
      } finally {
        await healthServer.stop();
      }
    });

    it('returns 200 for both /health and /ready when state is READY', async () => {
      const healthServer = new WorkerHealthServer({
        port: 0,
        workerId: 'worker-ready-test',
        concurrency: 2,
        getActiveJobsCount: () => 0,
      });
      healthServer.setState('READY');
      await healthServer.start();
      const port = healthServer.getBoundPort();

      try {
        const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
        expect(healthRes.status).toBe(200);

        const readyRes = await fetch(`http://127.0.0.1:${port}/ready`);
        expect(readyRes.status).toBe(200);
        const readyData = await readyRes.json();
        expect(readyData.ready).toBe(true);
        expect(readyData.status).toBe('READY');
        expect(readyData.availableSlots).toBe(2);
      } finally {
        await healthServer.stop();
      }
    });

    it('dynamically reports BUSY when active jobs are being processed and remains ready', async () => {
      const busyHealthServer = new WorkerHealthServer({
        port: 0,
        workerId: 'worker-busy-test',
        concurrency: 2,
        getActiveJobsCount: () => 1,
      });
      busyHealthServer.setState('READY');
      await busyHealthServer.start();
      const port = busyHealthServer.getBoundPort();

      try {
        const readyRes = await fetch(`http://127.0.0.1:${port}/ready`);
        expect(readyRes.status).toBe(200);
        const readyData = await readyRes.json();
        expect(readyData.status).toBe('BUSY');
        expect(readyData.activeJobs).toBe(1);
        expect(readyData.availableSlots).toBe(1);
      } finally {
        await busyHealthServer.stop();
      }
    });

    it('returns 503 for /ready when state is DRAINING during shutdown', async () => {
      const healthServer = new WorkerHealthServer({
        port: 0,
        workerId: 'worker-drain-test',
        concurrency: 2,
        getActiveJobsCount: () => 0,
      });
      healthServer.setState('DRAINING');
      await healthServer.start();
      const port = healthServer.getBoundPort();

      try {
        // Liveness probe (/health) can remain 200 during drain so orchestrator doesn't kill it prematurely
        const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
        expect(healthRes.status).toBe(200);

        // Readiness probe (/ready) must be 503 so no new traffic or jobs are routed
        const readyRes = await fetch(`http://127.0.0.1:${port}/ready`);
        expect(readyRes.status).toBe(503);
        const readyData = await readyRes.json();
        expect(readyData.ready).toBe(false);
        expect(readyData.status).toBe('DRAINING');
      } finally {
        await healthServer.stop();
      }
    });

    it('returns 503 for /health and /ready when state is UNHEALTHY with standardized errorCode', async () => {
      const healthServer = new WorkerHealthServer({
        port: 0,
        workerId: 'worker-unhealthy-test',
        concurrency: 2,
        getActiveJobsCount: () => 0,
      });
      healthServer.setState('UNHEALTHY', 'DATABASE_CONNECTION_ERROR');
      await healthServer.start();
      const port = healthServer.getBoundPort();

      try {
        const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
        expect(healthRes.status).toBe(503);
        const healthData = await healthRes.json();
        expect(healthData.status).toBe('UNHEALTHY');
        expect(healthData.errorCode).toBe('DATABASE_CONNECTION_ERROR');
        expect(healthData.error).toBeUndefined();

        const readyRes = await fetch(`http://127.0.0.1:${port}/ready`);
        expect(readyRes.status).toBe(503);
        const readyData = await readyRes.json();
        expect(readyData.ready).toBe(false);
        expect(readyData.errorCode).toBe('DATABASE_CONNECTION_ERROR');
        expect(readyData.error).toBeUndefined();
      } finally {
        await healthServer.stop();
      }
    });

    it('never leaks stack traces, sensitive database queries, secrets, or file paths in health responses', async () => {
      const healthServer = new WorkerHealthServer({
        port: 0,
        workerId: 'worker-leak-prevention-test',
        concurrency: 1,
        getActiveJobsCount: () => 0,
      });

      // Attempt to inject sensitive internals
      const sensitiveLeak =
        'Error: connect ECONNREFUSED https://sculra-proj.supabase.co:5432 with key eyJhbGciOiJIUzI1Ni... at Object.query (/app/worker/src/db.ts:145:10)\nSELECT * FROM test_runs WHERE secret_token="supersecret"';
      healthServer.setUnhealthy(sensitiveLeak);
      await healthServer.start();
      const port = healthServer.getBoundPort();

      try {
        const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
        expect(healthRes.status).toBe(503);
        const healthData = await healthRes.json();

        // Response must only contain safe operational fields
        expect(healthData.status).toBe('UNHEALTHY');
        expect(healthData.errorCode).toBe('WORKER_RUNTIME_ERROR');
        expect(healthData.error).toBeUndefined();
        expect(healthData.stack).toBeUndefined();

        const rawJson = JSON.stringify(healthData);
        expect(rawJson).not.toContain('supabase.co');
        expect(rawJson).not.toContain('eyJhbGci');
        expect(rawJson).not.toContain('supersecret');
        expect(rawJson).not.toContain('SELECT');
        expect(rawJson).not.toContain('/app/worker');
        expect(rawJson).not.toContain('ECONNREFUSED');

        const readyRes = await fetch(`http://127.0.0.1:${port}/ready`);
        expect(readyRes.status).toBe(503);
        const readyData = await readyRes.json();
        expect(readyData.ready).toBe(false);
        expect(readyData.errorCode).toBe('WORKER_RUNTIME_ERROR');
        expect(readyData.error).toBeUndefined();

        const rawReadyJson = JSON.stringify(readyData);
        expect(rawReadyJson).not.toContain('supabase.co');
        expect(rawReadyJson).not.toContain('supersecret');
      } finally {
        await healthServer.stop();
      }
    });

    it('returns 404 for invalid routes without exposing server internals', async () => {
      const healthServer = new WorkerHealthServer({
        port: 0,
        workerId: 'worker-route-test',
        concurrency: 1,
        getActiveJobsCount: () => 0,
      });
      await healthServer.start();
      const port = healthServer.getBoundPort();

      try {
        const res = await fetch(`http://127.0.0.1:${port}/nonexistent-route`);
        expect(res.status).toBe(404);
        const data = await res.json();
        expect(data).toEqual({ error: 'Not found' });
      } finally {
        await healthServer.stop();
      }
    });

    it('prevents job acquisition and transitions /ready to 503 when startup or runtime dependency check fails, recovering cleanly', async () => {
      let dbHealthy = false;
      const mockDaemon = {
        start: vi.fn().mockResolvedValue(undefined),
        drain: vi.fn().mockResolvedValue(undefined),
        getActiveJobsCount: () => 0,
      } as any;

      const failingServer = new ProductionWorkerServer({
        env: {
          NODE_ENV: 'production',
          SUPABASE_URL: 'https://valid-supabase.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-123456789012345',
          SCULRA_VAULT_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          PORT: '8080',
        },
        healthPort: 0,
        daemon: mockDaemon,
        skipSignalHandlers: true,
        readinessCheckIntervalMs: 0,
        verifyBrowser: async () => undefined,
        verifyDatabase: async () => {
          if (!dbHealthy) throw new DatabaseConnectionError('DB offline');
        },
      });

      await expect(failingServer.start()).rejects.toThrow(DatabaseConnectionError);
      expect(mockDaemon.start).not.toHaveBeenCalled();

      const failPort = failingServer.healthServer.getBoundPort();
      const readyFailRes = await fetch(`http://127.0.0.1:${failPort}/ready`);
      expect(readyFailRes.status).toBe(503);
      await failingServer.stop(50);

      // Healthy startup followed by runtime DB drop and recovery
      dbHealthy = true;
      const liveServer = new ProductionWorkerServer({
        env: {
          NODE_ENV: 'production',
          SUPABASE_URL: 'https://valid-supabase.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-123456789012345',
          SCULRA_VAULT_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          PORT: '8080',
        },
        healthPort: 0,
        daemon: mockDaemon,
        skipSignalHandlers: true,
        readinessCheckIntervalMs: 0,
        verifyBrowser: async () => undefined,
        verifyDatabase: async () => {
          if (!dbHealthy) throw new DatabaseConnectionError('DB transient drop');
        },
      });

      await liveServer.start();
      const livePort = liveServer.healthServer.getBoundPort();
      expect(mockDaemon.start).toHaveBeenCalledTimes(1);

      const readyOk = await fetch(`http://127.0.0.1:${livePort}/ready`);
      expect(readyOk.status).toBe(200);

      dbHealthy = false;
      const degraded = await liveServer.refreshReadiness();
      expect(degraded).toBe(false);
      const readyDegraded = await fetch(`http://127.0.0.1:${livePort}/ready`);
      expect(readyDegraded.status).toBe(503);

      dbHealthy = true;
      const recovered = await liveServer.refreshReadiness();
      expect(recovered).toBe(true);
      const readyRecovered = await fetch(`http://127.0.0.1:${livePort}/ready`);
      expect(readyRecovered.status).toBe(200);

      await liveServer.stop(50);
      expect(mockDaemon.drain).toHaveBeenCalledWith(50);
      expect(liveServer.healthServer.getState()).toBe('STOPPED');
    });
  });

  describe('Phase 10: Graceful Shutdown & Drain Semantics', () => {
    it('shuts down cleanly when idle without cancelling jobs', async () => {
      const daemon = new WorkerDaemon({
        supabaseClient: undefined,
        pollIntervalMs: 10000,
      });

      await daemon.start();
      expect(daemon.getIsRunning()).toBe(true);

      // Drain when idle
      await daemon.drain(500);
      expect(daemon.getIsRunning()).toBe(false);
      expect(daemon.getIsDraining()).toBe(false);
      expect(daemon.getActiveJobsCount()).toBe(0);
    });

    it('allows in-flight active job to finish within grace period without cancelling', async () => {
      const daemon = new WorkerDaemon({
        supabaseClient: undefined,
        pollIntervalMs: 10000,
      });

      await daemon.start();

      const fakeToken = { isCancelled: false, onCancel: vi.fn() };
      (daemon as any).activeJobs.set('job-in-flight-1', fakeToken);

      // Simulate the job completing after 200ms
      setTimeout(() => {
        (daemon as any).activeJobs.delete('job-in-flight-1');
      }, 200);

      const drainStart = Date.now();
      await daemon.drain(2000); // 2 second grace period
      const duration = Date.now() - drainStart;

      expect(duration).toBeLessThan(1500); // Finished early when job completed
      expect(fakeToken.isCancelled).toBe(false); // Job was NOT cancelled
      expect(fakeToken.onCancel).not.toHaveBeenCalled();
      expect(daemon.getActiveJobsCount()).toBe(0);
    });

    it('safely cancels in-flight jobs when grace period expires', async () => {
      const daemon = new WorkerDaemon({
        supabaseClient: undefined,
        pollIntervalMs: 10000,
      });

      await daemon.start();

      const stubbornToken = { isCancelled: false, onCancel: vi.fn() };
      (daemon as any).activeJobs.set('job-stubborn-1', stubbornToken);

      const drainStart = Date.now();
      await daemon.drain(300); // Short grace period (300ms)
      const duration = Date.now() - drainStart;

      expect(duration).toBeGreaterThanOrEqual(300);
      expect(stubbornToken.isCancelled).toBe(true); // Forced cancellation triggered
      expect(stubbornToken.onCancel).toHaveBeenCalled();
    });
  });

  describe('Phase 8: Container Browser Smoke Test', () => {
    it('executes the deterministic Playwright Chromium smoke test successfully', async () => {
      const result = await runBrowserSmokeTest();
      expect(result.success).toBe(true);
      expect(result.chromiumVersion).toBeDefined();
      expect(result.screenshotBytes).toBeGreaterThan(0);
      expect(result.durationMs).toBeGreaterThan(0);
    }, 60000);
  });

  describe('Phase 13: Error Classification Hierarchy', () => {
    it('preserves distinct error codes across infrastructure and execution categories', () => {
      const startupErr = new StartupConfigurationError('Missing key');
      expect(startupErr.code).toBe('STARTUP_CONFIGURATION_ERROR');
      expect(startupErr.isFatal).toBe(true);

      const dbErr = new DatabaseConnectionError('Connection refused');
      expect(dbErr.code).toBe('DATABASE_CONNECTION_ERROR');
      expect(dbErr.isFatal).toBe(true);

      const browserErr = new BrowserInitializationError('Chromium not found');
      expect(browserErr.code).toBe('BROWSER_INITIALIZATION_ERROR');

      const queueErr = new QueueError('Lease conflict');
      expect(queueErr.code).toBe('QUEUE_ERROR');

      const execErr = new WorkerExecutionError('Script crash');
      expect(execErr.code).toBe('EXECUTION_ERROR');

      const cancelErr = new CancellationError('Signal received');
      expect(cancelErr.code).toBe('CANCELLATION');

      const timeoutErr = new ShutdownTimeoutError();
      expect(timeoutErr.code).toBe('SHUTDOWN_TIMEOUT');
    });
  });

  describe('Phase 9: Controlled Queue Execution Integration', () => {
    it('processes a legitimate test-run job from acquisition to guarded finalization', async () => {
      const finalizedJobs: any[] = [];
      const mockSupabase: any = {
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  id: 'run-queue-test-1',
                  status: 'queued',
                  project_id: 'proj-queue-test',
                  projects: {
                    id: 'proj-queue-test',
                    source_type: 'website',
                    source_url: 'http://127.0.0.1:9', // mocked executor will intercept
                  },
                },
                error: null,
              }),
            }),
          }),
          update: (updates: any) => {
            const queryObj: any = {
              eq: (col: string, val: string) => {
                finalizedJobs.push({ table, updates, col, val });
                return queryObj;
              },
              select: () => ({
                maybeSingle: async () => ({
                  data: { id: 'run-queue-test-1', worker_id: 'worker-unit-test-1', status: updates.status },
                  error: null,
                }),
              }),
            };
            return queryObj;
          },
        }),
        rpc: (fn: string) => {
          if (fn === 'heartbeat_execution_job') {
            return Promise.resolve({ data: true, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        },
      };

      const mockExecutor: any = {
        executeTestRun: async (testRunId: string) => {
          return {
            success: true,
            status: 'passed',
            durationMs: 120,
          };
        },
      };

      const runner = new JobRunner(mockSupabase);
      const testJob: ExecutionJob = {
        jobId: 'run-queue-test-1',
        jobType: 'TEST_RUN',
        projectId: 'proj-queue-test',
        workerId: 'worker-unit-test-1',
        attempt: 1,
        targetUrl: 'http://127.0.0.1:9',
      };

      const result = await runner.runJob(testJob, {
        executor: mockExecutor,
        leaseSeconds: 60,
      });

      expect(result.success).toBe(true);
      expect(result.status).toBe('COMPLETED');
      expect(finalizedJobs.length).toBeGreaterThan(0);
      const testRunUpdate = finalizedJobs.find((f) => f.table === 'test_runs');
      expect(testRunUpdate).toBeDefined();
      expect(testRunUpdate.updates.status).toBe('passed');
    });
  });

  describe('Phase 11: Stale Lease Expiry & Safe Recovery Integration', () => {
    it('detects expired leases, requeues for another worker, and blocks stale worker overwrite', async () => {
      // Simulate database state for a leased test run
      let dbRow = {
        id: 'run-lease-expiry-test',
        status: 'running',
        worker_id: 'worker-stale-1',
        attempt: 1,
        max_attempts: 3,
        recovery_count: 0,
        lease_expires_at: new Date(Date.now() - 5000).toISOString(), // Expired 5 seconds ago
      };

      const mockSupabase: any = {
        rpc: () => Promise.resolve({ data: null, error: { message: 'RPC not found' } }), // fallback to SQL scan
        from: (table: string) => ({
          select: () => ({
            eq: (col: string, val: any) => ({
              lt: (lCol: string, lVal: any) => {
                if (col === 'status' && val === 'running' && dbRow.status === 'running') {
                  return Promise.resolve({ data: [dbRow], error: null });
                }
                return Promise.resolve({ data: [], error: null });
              },
            }),
          }),
          update: (updates: any) => {
            const queryObj: any = {
              eq: (col: string, val: any) => {
                if (col === 'id' && val === dbRow.id) {
                  return {
                    eq: (col2: string, val2: any) => {
                      if (col2 === 'status' && dbRow.status !== val2) {
                        return { select: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) };
                      }
                      if (col2 === 'worker_id' && dbRow.worker_id !== val2) {
                        return { select: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) };
                      }
                      Object.assign(dbRow, updates);
                      return {
                        select: () => ({
                          maybeSingle: async () => ({ data: { ...dbRow }, error: null }),
                        }),
                      };
                    },
                  };
                }
                return queryObj;
              },
            };
            return queryObj;
          },
        }),
      };

      // 1. Initial state: worker-stale-1 has expired lease
      expect(dbRow.status).toBe('running');
      expect(dbRow.worker_id).toBe('worker-stale-1');

      // 2. Recovery scanner runs and recovers the stale job
      const scanner = new JobRecoveryScanner(mockSupabase);
      const scanResult = await scanner.scanAndRecoverStaleJobs(3);

      expect(scanResult.recoveredCount).toBe(1);
      expect(scanResult.details[0].action).toBe('REQUEUED');
      expect(dbRow.status).toBe('queued');
      expect(dbRow.worker_id).toBeNull();
      expect(dbRow.recovery_count).toBe(1);

      // 3. Worker 2 acquires and executes the job
      dbRow.status = 'running';
      dbRow.worker_id = 'worker-active-2';
      dbRow.lease_expires_at = new Date(Date.now() + 60000).toISOString();

      const finalizer = new JobFinalizer(mockSupabase);

      // 4. Stale worker 1 wakes up and tries to finalize with success/passed
      const staleJob: ExecutionJob = {
        jobId: 'run-lease-expiry-test',
        jobType: 'TEST_RUN',
        projectId: 'proj-test',
        workerId: 'worker-stale-1',
        attempt: 1,
      };

      const staleOutcome = await finalizer.finalizeJob(staleJob, {
        status: 'COMPLETED',
        success: true,
      });

      // 5. Finalizer must detect ownership conflict and reject stale worker
      expect(staleOutcome.conflict).toBe(true);
      expect(staleOutcome.success).toBe(false);
      expect(dbRow.worker_id).toBe('worker-active-2'); // Stale worker could not overwrite!

      // 6. Legitimate worker 2 finalizes successfully
      const legitimateJob: ExecutionJob = {
        jobId: 'run-lease-expiry-test',
        jobType: 'TEST_RUN',
        projectId: 'proj-test',
        workerId: 'worker-active-2',
        attempt: 1,
      };

      const legitOutcome = await finalizer.finalizeJob(legitimateJob, {
        status: 'COMPLETED',
        success: true,
      });

      expect(legitOutcome.conflict).toBe(false);
      expect(legitOutcome.success).toBe(true);
      expect(dbRow.status).toBe('passed');
      expect(dbRow.lease_expires_at).toBeNull();
    });
  });
});
