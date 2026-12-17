// ==============================================================================
// Sculra Production Worker Server (worker/src/server.ts)
// ==============================================================================
// Single consolidated production worker server encapsulating initialization,
// environment validation, service-role Supabase access, operational health & readiness,
// queue polling, structured logging, Playwright dependency verification, and graceful shutdown.

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { validateWorkerConfig, WorkerConfig, getSafeWorkerConfig } from './config';
import { WorkerHealthServer, WorkerSafeErrorCode } from './health';
import { WorkerDaemon } from './daemon';
import { WorkerLogger } from './logger';
import {
  BaseWorkerError,
  StartupConfigurationError,
  DatabaseConnectionError,
  BrowserInitializationError,
} from './errors';
import {
  initializeWorkerSentry,
  captureWorkerException,
  flushWorkerSentry,
} from './observability/sentry';
import { chromium } from 'playwright';

export interface ProductionServerOptions {
  env?: Record<string, string | undefined>;
  supabaseClient?: SupabaseClient;
  daemon?: WorkerDaemon;
  skipSignalHandlers?: boolean;
  readinessCheckIntervalMs?: number;
  healthPort?: number;
  verifyBrowser?: () => Promise<void>;
  verifyDatabase?: () => Promise<void>;
}

export class ProductionWorkerServer {
  public readonly config: WorkerConfig;
  public readonly logger: WorkerLogger;
  public readonly healthServer: WorkerHealthServer;
  public readonly supabase: SupabaseClient | null = null;
  public readonly daemon: WorkerDaemon;
  private isShuttingDown: boolean = false;
  private signalHandlersInstalled: boolean = false;
  private readinessTimer: NodeJS.Timeout | null = null;
  private readonly readinessCheckIntervalMs: number;
  private readonly customVerifyBrowser?: () => Promise<void>;
  private readonly customVerifyDatabase?: () => Promise<void>;
  private sigtermHandler?: () => void;
  private sigintHandler?: () => void;

  constructor(options: ProductionServerOptions = {}) {
    // 1. Load and validate configuration
    this.config = validateWorkerConfig(options.env || process.env);
    this.readinessCheckIntervalMs =
      options.readinessCheckIntervalMs !== undefined ? options.readinessCheckIntervalMs : 30000;
    this.customVerifyBrowser = options.verifyBrowser;
    this.customVerifyDatabase = options.verifyDatabase;

    // 2. Initialize structured logging
    this.logger = new WorkerLogger({
      correlationId: this.config.workerId,
      workerId: this.config.workerId,
    });

    this.logger.log('worker_configuration_loaded', {
      config: getSafeWorkerConfig(this.config),
    });

    // 3. Initialize Supabase service-role client
    if (options.supabaseClient) {
      this.supabase = options.supabaseClient;
    } else if (this.config.supabaseUrl && this.config.supabaseServiceRoleKey) {
      this.supabase = createClient(
        this.config.supabaseUrl,
        this.config.supabaseServiceRoleKey,
        {
          auth: { persistSession: false },
        }
      );
    }

    // 4. Initialize operational health & readiness server
    this.healthServer = new WorkerHealthServer({
      port: options.healthPort !== undefined ? options.healthPort : this.config.healthPort,
      workerId: this.config.workerId,
      concurrency: this.config.concurrency,
      getActiveJobsCount: () => (this.daemon ? this.daemon.getActiveJobsCount() : 0),
    });

    // 5. Initialize daemon
    this.daemon =
      options.daemon ||
      new WorkerDaemon({
        supabaseClient: this.supabase || undefined,
        workerId: this.config.workerId,
        concurrency: this.config.concurrency,
        pollIntervalMs: this.config.pollIntervalMs,
        leaseSeconds: this.config.leaseSeconds,
        recoveryIntervalMs: this.config.recoveryIntervalMs,
      });

    // 6. Install process signal handlers if not disabled
    if (!options.skipSignalHandlers && typeof process !== 'undefined') {
      this.installSignalHandlers();
    }
  }

  /**
   * Initializes external telemetry (@sentry/node) safely when configured.
   */
  private initializeSentry(): void {
    if (!this.config.sentryDsn) {
      return;
    }

    try {
      const outcome = initializeWorkerSentry({
        dsn: this.config.sentryDsn,
        environment: this.config.nodeEnv,
        workerId: this.config.workerId,
      });
      this.logger.log('sentry_telemetry_configured', {
        initialized: outcome.initialized,
      });
    } catch (err: any) {
      this.logger.warn('sentry_initialization_warning', {
        error: err?.message || 'Sentry initialization failed',
      });
    }
  }

  /**
   * Verifies that Playwright and Chromium dependencies are functional.
   */
  async verifyBrowserDependencies(): Promise<void> {
    if (this.customVerifyBrowser) {
      await this.customVerifyBrowser();
      return;
    }

    try {
      this.logger.log('verifying_browser_dependencies', { browser: 'chromium' });
      // Verify chromium executable path can be located
      const executablePath = chromium.executablePath();
      if (!executablePath) {
        throw new Error('Chromium executable path is undefined.');
      }
      this.logger.log('browser_dependencies_verified', { executablePath });
    } catch (err: any) {
      const msg = `Playwright Chromium verification failed: ${err.message}`;
      this.logger.error('browser_dependency_verification_failed', msg);
      if (this.config.isProduction) {
        throw new BrowserInitializationError(msg);
      }
    }
  }

  /**
   * Verifies database connectivity.
   */
  async verifyDatabaseAccess(): Promise<void> {
    if (this.customVerifyDatabase) {
      await this.customVerifyDatabase();
      return;
    }

    if (!this.supabase) {
      if (this.config.isProduction) {
        throw new DatabaseConnectionError(
          'Supabase client is not initialized in production environment.'
        );
      }
      return;
    }

    try {
      this.logger.log('verifying_database_access');
      // Light query to verify service-role connection and authentication
      const { error } = await this.supabase
        .from('test_runs')
        .select('id')
        .limit(1);

      if (error && error.code !== 'PGRST116') {
        // Log warning in development, fail in production if unreachable
        if (this.config.isProduction) {
          throw new DatabaseConnectionError(`Supabase connection failed: ${error.message}`);
        } else {
          this.logger.warn('database_access_warning_dev', { error: error.message });
        }
      } else {
        this.logger.log('database_access_verified');
      }
    } catch (err: any) {
      if (err instanceof DatabaseConnectionError) {
        throw err;
      }
      if (this.config.isProduction) {
        throw new DatabaseConnectionError(`Database verification failed: ${err.message}`);
      } else {
        this.logger.warn('database_verification_skipped_dev', { error: err.message });
      }
    }
  }

  /**
   * Performs a live dependency readiness check and transitions health state between
   * UNHEALTHY (503) and READY (200) without exposing internals.
   */
  async refreshReadiness(): Promise<boolean> {
    if (this.isShuttingDown) {
      return false;
    }

    try {
      if (this.config.isProduction && !this.config.vaultKeyConfigured) {
        throw new StartupConfigurationError('Required vault encryption key is missing.');
      }

      if (this.customVerifyDatabase) {
        await this.customVerifyDatabase();
      } else if (this.supabase) {
        const { error } = await this.supabase
          .from('test_runs')
          .select('id')
          .limit(1);
        if (error && error.code !== 'PGRST116') {
          throw new DatabaseConnectionError(`Supabase connection failed: ${error.message}`);
        }
      }

      if (this.healthServer.getState() === 'UNHEALTHY' && !this.isShuttingDown) {
        this.healthServer.setState('READY');
      }
      return true;
    } catch (err: any) {
      const safeCode: WorkerSafeErrorCode =
        err instanceof BaseWorkerError ? err.code : 'DATABASE_CONNECTION_ERROR';
      if (!this.isShuttingDown) {
        this.healthServer.setUnhealthy(safeCode);
      }
      this.logger.warn('readiness_dependency_check_failed', { errorCode: safeCode });
      captureWorkerException(err, {
        workerId: this.config.workerId,
        correlationId: this.config.workerId,
        stage: 'readiness_check',
      });
      return false;
    }
  }

  private startReadinessMonitor(): void {
    if (this.readinessTimer || this.readinessCheckIntervalMs <= 0) {
      return;
    }
    this.readinessTimer = setInterval(() => {
      void this.refreshReadiness();
    }, this.readinessCheckIntervalMs);
    if (typeof this.readinessTimer.unref === 'function') {
      this.readinessTimer.unref();
    }
  }

  private stopReadinessMonitor(): void {
    if (this.readinessTimer) {
      clearInterval(this.readinessTimer);
      this.readinessTimer = null;
    }
  }

  private installSignalHandlers(): void {
    if (this.signalHandlersInstalled) return;
    this.signalHandlersInstalled = true;

    const handleShutdown = async (signal: string) => {
      this.logger.log('shutdown_signal_received', { signal });
      console.log(
        `\n[Production Worker ${this.config.workerId}]: ${signal} received. Initiating graceful shutdown...`
      );

      try {
        await this.stop(this.config.shutdownGracePeriodMs);
        process.exit(0);
      } catch (err: any) {
        this.logger.error('shutdown_error', err.message);
        captureWorkerException(err, {
          workerId: this.config.workerId,
          correlationId: this.config.workerId,
          stage: 'shutdown',
        });
        process.exit(1);
      }
    };

    this.sigtermHandler = () => {
      void handleShutdown('SIGTERM');
    };
    this.sigintHandler = () => {
      void handleShutdown('SIGINT');
    };

    process.on('SIGTERM', this.sigtermHandler);
    process.on('SIGINT', this.sigintHandler);
  }

  private removeSignalHandlers(): void {
    if (!this.signalHandlersInstalled || typeof process === 'undefined') {
      return;
    }
    if (this.sigtermHandler) {
      process.off('SIGTERM', this.sigtermHandler);
      this.sigtermHandler = undefined;
    }
    if (this.sigintHandler) {
      process.off('SIGINT', this.sigintHandler);
      this.sigintHandler = undefined;
    }
    this.signalHandlersInstalled = false;
  }

  /**
   * Starts the production worker:
   * 1. Starts health server in STARTING state.
   * 2. Initializes Sentry.
   * 3. Verifies browser & database dependencies.
   * 4. Transitions health server to READY.
   * 5. Starts daemon queue polling loop.
   */
  async start(): Promise<void> {
    this.logger.log('worker_server_starting', {
      workerId: this.config.workerId,
      concurrency: this.config.concurrency,
      healthPort: this.config.healthPort,
    });

    try {
      // 1. Start HTTP health & readiness server in STARTING state
      this.healthServer.setState('STARTING');
      try {
        await this.healthServer.start();
        this.logger.log('health_server_started', { port: this.config.healthPort });
      } catch (healthErr: any) {
        this.logger.warn('health_server_start_warning', { error: healthErr.message });
      }

      // 2. Initialize Sentry
      this.initializeSentry();

      // 3. Verify dependencies before marking ready or accepting queue work
      await this.verifyBrowserDependencies();
      await this.verifyDatabaseAccess();

      // 4. Transition health state to READY & start ongoing readiness monitor
      this.healthServer.setState('READY');
      this.startReadinessMonitor();

      // 5. Start daemon queue polling loop
      await this.daemon.start();

      this.logger.log('worker_server_ready', {
        workerId: this.config.workerId,
        pollIntervalMs: this.config.pollIntervalMs,
        concurrency: this.config.concurrency,
      });

      console.log(
        `[Production Worker ${this.config.workerId}]: Fully operational (Health: http://localhost:${this.config.healthPort}/health, Ready: http://localhost:${this.config.healthPort}/ready)`
      );
    } catch (err: any) {
      this.stopReadinessMonitor();
      const safeErrorCode = err instanceof BaseWorkerError ? err.code : 'WORKER_RUNTIME_ERROR';
      this.healthServer.setUnhealthy(safeErrorCode);
      this.logger.error('worker_server_startup_failed', err);
      captureWorkerException(err, {
        workerId: this.config.workerId,
        correlationId: this.config.workerId,
        stage: 'startup',
      });
      throw err;
    }
  }

  /**
   * Gracefully shuts down the worker:
   * 1. Stops readiness monitor and transitions health state to DRAINING (/ready returns 503).
   * 2. Stops daemon from acquiring new jobs.
   * 3. Waits up to gracePeriodMs for in-flight jobs to complete or cancels them cleanly.
   * 4. Flushes telemetry and stops health server (STOPPED).
   */
  async stop(gracePeriodMs: number = this.config.shutdownGracePeriodMs): Promise<void> {
    if (this.isShuttingDown) {
      return;
    }
    this.isShuttingDown = true;
    this.stopReadinessMonitor();
    this.removeSignalHandlers();

    this.logger.log('worker_server_stopping', {
      gracePeriodMs,
      activeJobs: this.daemon.getActiveJobsCount(),
    });

    // 1. Mark DRAINING so readiness probes immediately stop directing work
    this.healthServer.setState('DRAINING');

    // 2. Drain daemon (awaits active jobs up to grace period, cancels if exceeded, stops timers)
    try {
      await this.daemon.drain(gracePeriodMs);
    } catch (drainErr: any) {
      this.logger.error('worker_drain_error', drainErr.message);
      captureWorkerException(drainErr, {
        workerId: this.config.workerId,
        correlationId: this.config.workerId,
        stage: 'drain',
      });
    }

    // 3. Flush Sentry telemetry
    await flushWorkerSentry(2000);

    // 4. Stop health server
    try {
      await this.healthServer.stop();
    } catch (healthStopErr: any) {
      this.logger.warn('health_server_stop_error', { error: healthStopErr.message });
    }

    this.logger.log('worker_server_stopped', {
      workerId: this.config.workerId,
    });
    console.log(`[Production Worker ${this.config.workerId}]: Clean shutdown completed.`);
  }
}
