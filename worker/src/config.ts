// ==============================================================================
// Sculra Production Worker Configuration & Validation (worker/src/config.ts)
// ==============================================================================
// Centralized configuration validator distinguishing REQUIRED, OPTIONAL,
// DEVELOPMENT-ONLY, and TEST-ONLY variables. Fails fast in production without leaking secrets.

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { StartupConfigurationError } from './errors';

export type VariableClassification =
  | 'REQUIRED'
  | 'OPTIONAL'
  | 'DEVELOPMENT_ONLY'
  | 'TEST_ONLY';

export interface VariableMetadata {
  name: string;
  classification: VariableClassification;
  description: string;
  isSecret: boolean;
  defaultValue?: string | number;
}

export const WORKER_ENV_SCHEMA: Record<string, VariableMetadata> = {
  SUPABASE_URL: {
    name: 'SUPABASE_URL',
    classification: 'REQUIRED',
    description: 'Supabase PostgreSQL & REST endpoint URL',
    isSecret: false,
  },
  NEXT_PUBLIC_SUPABASE_URL: {
    name: 'NEXT_PUBLIC_SUPABASE_URL',
    classification: 'REQUIRED',
    description: 'Supabase URL alias commonly provided in unified configs',
    isSecret: false,
  },
  SUPABASE_SERVICE_ROLE_KEY: {
    name: 'SUPABASE_SERVICE_ROLE_KEY',
    classification: 'REQUIRED',
    description: 'Supabase Service Role administrative secret key',
    isSecret: true,
  },
  NEXT_PUBLIC_SUPABASE_ANON_KEY: {
    name: 'NEXT_PUBLIC_SUPABASE_ANON_KEY',
    classification: 'DEVELOPMENT_ONLY',
    description: 'Supabase client anon key (NOT permitted as service role substitute in production)',
    isSecret: true,
  },
  WORKER_ID: {
    name: 'WORKER_ID',
    classification: 'OPTIONAL',
    description: 'Unique identifier for this worker instance (auto-generated if omitted)',
    isSecret: false,
  },
  WORKER_POLL_INTERVAL_MS: {
    name: 'WORKER_POLL_INTERVAL_MS',
    classification: 'OPTIONAL',
    description: 'Frequency in milliseconds to poll the execution queue',
    isSecret: false,
    defaultValue: 2000,
  },
  WORKER_CONCURRENCY: {
    name: 'WORKER_CONCURRENCY',
    classification: 'OPTIONAL',
    description: 'Maximum number of concurrent browser jobs processed on this worker',
    isSecret: false,
    defaultValue: 1,
  },
  WORKER_SHUTDOWN_GRACE_PERIOD_MS: {
    name: 'WORKER_SHUTDOWN_GRACE_PERIOD_MS',
    classification: 'OPTIONAL',
    description: 'Grace period in milliseconds before active jobs are forcibly terminated on shutdown',
    isSecret: false,
    defaultValue: 30000,
  },
  PORT: {
    name: 'PORT',
    classification: 'OPTIONAL',
    description: 'Dynamic container runtime port provided by container hosts (e.g. Railway)',
    isSecret: false,
  },
  WORKER_HEALTH_PORT: {
    name: 'WORKER_HEALTH_PORT',
    classification: 'OPTIONAL',
    description: 'Port for the lightweight HTTP health & readiness server (fallback when PORT is absent)',
    isSecret: false,
    defaultValue: 8080,
  },
  WORKER_LEASE_SECONDS: {
    name: 'WORKER_LEASE_SECONDS',
    classification: 'OPTIONAL',
    description: 'Duration of initial job lease before heartbeat renewal is required',
    isSecret: false,
    defaultValue: 60,
  },
  WORKER_RECOVERY_INTERVAL_MS: {
    name: 'WORKER_RECOVERY_INTERVAL_MS',
    classification: 'OPTIONAL',
    description: 'Interval in milliseconds to scan for and recover stale orphaned jobs',
    isSecret: false,
    defaultValue: 60000,
  },
  OPENAI_API_KEY: {
    name: 'OPENAI_API_KEY',
    classification: 'OPTIONAL',
    description: 'OpenAI API key for autonomous QA analysis and synthesis',
    isSecret: true,
  },
  SENTRY_DSN: {
    name: 'SENTRY_DSN',
    classification: 'OPTIONAL',
    description: 'Sentry DSN for operational error tracking and telemetry',
    isSecret: false,
  },
  SCULRA_VAULT_ENCRYPTION_KEY: {
    name: 'SCULRA_VAULT_ENCRYPTION_KEY',
    classification: 'REQUIRED',
    description: 'AES-256 vault master encryption key (v1) shared with frontend credential storage',
    isSecret: true,
  },
  SCULRA_VAULT_KEYS: {
    name: 'SCULRA_VAULT_KEYS',
    classification: 'OPTIONAL',
    description: 'Optional JSON map of versioned AES-256 vault encryption keys',
    isSecret: true,
  },
  SCULRA_ACTIVE_KEY_VERSION: {
    name: 'SCULRA_ACTIVE_KEY_VERSION',
    classification: 'OPTIONAL',
    description: 'Active vault key version identifier (default v1)',
    isSecret: false,
    defaultValue: 'v1',
  },
  SCULRA_REQUIRE_VAULT_KEY: {
    name: 'SCULRA_REQUIRE_VAULT_KEY',
    classification: 'OPTIONAL',
    description: 'Enforce configured vault key even outside NODE_ENV=production',
    isSecret: false,
    defaultValue: 'false',
  },
  NODE_ENV: {
    name: 'NODE_ENV',
    classification: 'OPTIONAL',
    description: 'Runtime environment: production, development, or test',
    isSecret: false,
    defaultValue: 'development',
  },
  MOCK_TEST_SERVER_PORT: {
    name: 'MOCK_TEST_SERVER_PORT',
    classification: 'TEST_ONLY',
    description: 'Port for local integration test fixture HTTP servers',
    isSecret: false,
  },
};

export interface WorkerConfig {
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  workerId: string;
  pollIntervalMs: number;
  concurrency: number;
  shutdownGracePeriodMs: number;
  healthPort: number;
  leaseSeconds: number;
  recoveryIntervalMs: number;
  openAiApiKey?: string;
  sentryDsn?: string;
  activeVaultKeyVersion: string;
  vaultKeyConfigured: boolean;
  nodeEnv: 'production' | 'development' | 'test';
  isProduction: boolean;
}

export interface SafeWorkerConfig {
  supabaseUrl: string;
  hasServiceRoleKey: boolean;
  workerId: string;
  pollIntervalMs: number;
  concurrency: number;
  shutdownGracePeriodMs: number;
  healthPort: number;
  leaseSeconds: number;
  recoveryIntervalMs: number;
  hasOpenAiKey: boolean;
  hasSentryDsn: boolean;
  activeVaultKeyVersion: string;
  hasVaultEncryptionKey: boolean;
  nodeEnv: string;
  isProduction: boolean;
}

export interface ResolveWorkerSupabaseOptions {
  supabaseUrl?: string;
  supabaseServiceKey?: string;
  env?: Record<string, string | undefined>;
  allowAnonFallbackInNonProd?: boolean;
}

export interface ResolvedWorkerSupabaseCredentials {
  supabaseUrl: string;
  serviceRoleKey: string;
  effectiveKey: string;
  anonKey: string;
  nodeEnv: 'production' | 'development' | 'test';
  isProduction: boolean;
  hasAnonSubstitution: boolean;
}

/**
 * Inspects a candidate API key to determine whether it is an anonymous or non-service JWT
 * (either matching NEXT_PUBLIC_SUPABASE_ANON_KEY or carrying a non-service_role JWT claim).
 */
export function isAnonOrClientSupabaseKey(candidateKey: string, envAnonKey?: string): boolean {
  const trimmed = candidateKey.trim();
  if (!trimmed) return false;
  if (envAnonKey && trimmed === envAnonKey.trim()) return true;

  const parts = trimmed.split('.');
  if (parts.length !== 3) return false;

  try {
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadJson) as Record<string, unknown>;
    if (typeof payload.role === 'string') {
      return payload.role.trim().toLowerCase() !== 'service_role';
    }
  } catch {
    return false;
  }

  return false;
}

/**
 * Shared credential resolver across ProductionWorkerServer, WorkerDaemon, and JobExecutor.
 * Prioritizes SUPABASE_URL over NEXT_PUBLIC_SUPABASE_URL and blocks anonymous keys in production.
 */
export function resolveWorkerSupabaseCredentials(
  options: ResolveWorkerSupabaseOptions = {}
): ResolvedWorkerSupabaseCredentials {
  const env = options.env || process.env;
  const nodeEnvRaw = env.NODE_ENV || 'development';
  const nodeEnv = (nodeEnvRaw === 'production' || nodeEnvRaw === 'test' ? nodeEnvRaw : 'development') as
    | 'production'
    | 'development'
    | 'test';
  const isProduction = nodeEnv === 'production';

  const supabaseUrl = (
    options.supabaseUrl ||
    env.SUPABASE_URL ||
    env.NEXT_PUBLIC_SUPABASE_URL ||
    ''
  ).trim();

  const serviceRoleKey = (
    options.supabaseServiceKey ||
    env.SUPABASE_SERVICE_ROLE_KEY ||
    ''
  ).trim();
  const anonKey = (env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
  const allowAnonFallback = options.allowAnonFallbackInNonProd ?? true;
  const hasAnonSubstitution = isProduction && isAnonOrClientSupabaseKey(serviceRoleKey, anonKey);

  const effectiveKey = isProduction
    ? hasAnonSubstitution
      ? ''
      : serviceRoleKey
    : serviceRoleKey || (allowAnonFallback ? anonKey : '');

  return {
    supabaseUrl,
    serviceRoleKey,
    effectiveKey,
    anonKey,
    nodeEnv,
    isProduction,
    hasAnonSubstitution,
  };
}

/**
 * Validates worker vault encryption key configuration without ever exposing secret values.
 */
export function validateWorkerVaultConfig(
  env: Record<string, string | undefined>,
  isProduction: boolean
): { activeVaultKeyVersion: string; vaultKeyConfigured: boolean } {
  const rawVersion = env.SCULRA_ACTIVE_KEY_VERSION;
  if (rawVersion !== undefined && !rawVersion.trim()) {
    throw new StartupConfigurationError(
      'SCULRA_ACTIVE_KEY_VERSION cannot be empty when configured.'
    );
  }

  const activeVaultKeyVersion = (rawVersion || 'v1').trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,32}$/.test(activeVaultKeyVersion)) {
    throw new StartupConfigurationError(
      'SCULRA_ACTIVE_KEY_VERSION contains unsupported characters.'
    );
  }

  const assertKeyFormat = (candidate: string, sourceVarName: string) => {
    const trimmed = candidate.trim();
    if (!trimmed) {
      throw new StartupConfigurationError(
        `Vault encryption key in "${sourceVarName}" is empty.`
      );
    }
    if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
      throw new StartupConfigurationError(
        `Vault encryption key in "${sourceVarName}" is malformed (contains whitespace or control characters).`
      );
    }
    const isHex64 = /^[0-9a-fA-F]{64}$/.test(trimmed);
    if (!isHex64 && trimmed.length < 16) {
      throw new StartupConfigurationError(
        `Vault encryption key in "${sourceVarName}" is malformed (requires 64-character hex or at least 16 characters).`
      );
    }
  };

  let resolvedActiveKey = false;
  const versionedEnvName = `SCULRA_VAULT_KEY_${activeVaultKeyVersion.toUpperCase()}`;
  const rawVersioned = env[versionedEnvName];
  if (rawVersioned !== undefined) {
    assertKeyFormat(rawVersioned, versionedEnvName);
    resolvedActiveKey = true;
  }

  if (env.SCULRA_VAULT_KEYS !== undefined) {
    const rawMapStr = env.SCULRA_VAULT_KEYS.trim();
    if (!rawMapStr) {
      throw new StartupConfigurationError('SCULRA_VAULT_KEYS cannot be empty when set.');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMapStr);
    } catch {
      throw new StartupConfigurationError('SCULRA_VAULT_KEYS must be valid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new StartupConfigurationError(
        'SCULRA_VAULT_KEYS must be a JSON object mapping key versions to encryption keys.'
      );
    }
    for (const [ver, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof val !== 'string') {
        throw new StartupConfigurationError(
          `SCULRA_VAULT_KEYS entry for version "${ver}" must be a non-empty string.`
        );
      }
      assertKeyFormat(val, `SCULRA_VAULT_KEYS[${ver}]`);
      if (ver.trim().toLowerCase() === activeVaultKeyVersion) {
        resolvedActiveKey = true;
      }
    }
  }

  if (env.SCULRA_VAULT_ENCRYPTION_KEY !== undefined) {
    assertKeyFormat(env.SCULRA_VAULT_ENCRYPTION_KEY, 'SCULRA_VAULT_ENCRYPTION_KEY');
    if (activeVaultKeyVersion === 'v1') {
      resolvedActiveKey = true;
    }
  }

  const strictRequired = isProduction || env.SCULRA_REQUIRE_VAULT_KEY === 'true';
  if (strictRequired && !resolvedActiveKey) {
    throw new StartupConfigurationError(
      `Required vault encryption key is missing for active key version "${activeVaultKeyVersion}". Configure SCULRA_VAULT_ENCRYPTION_KEY, ${versionedEnvName}, or SCULRA_VAULT_KEYS.`
    );
  }

  return {
    activeVaultKeyVersion,
    vaultKeyConfigured: resolvedActiveKey,
  };
}

/**
 * Constructs a Supabase client for WorkerDaemon or JobExecutor with strict production
 * fail-closed enforcement against missing or anonymous keys.
 */
export function createConfiguredSupabaseClient(options: {
  supabaseUrl?: string;
  supabaseServiceKey?: string;
  supabaseClient?: SupabaseClient;
  env?: Record<string, string | undefined>;
}): SupabaseClient | null {
  if (options.supabaseClient) {
    return options.supabaseClient;
  }

  const creds = resolveWorkerSupabaseCredentials({
    supabaseUrl: options.supabaseUrl,
    supabaseServiceKey: options.supabaseServiceKey,
    env: options.env,
  });

  if (creds.isProduction) {
    if (!creds.serviceRoleKey || creds.hasAnonSubstitution) {
      throw new Error(
        'SUPABASE_SERVICE_ROLE_KEY is required for production worker (anonymous keys are not permitted)'
      );
    }
    if (!creds.supabaseUrl) {
      throw new Error('SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) is required for production worker');
    }
    if (creds.effectiveKey.length < 20) {
      throw new Error('SUPABASE_SERVICE_ROLE_KEY appears invalid (less than 20 characters).');
    }
  }

  if (creds.supabaseUrl && creds.effectiveKey) {
    return createClient(creds.supabaseUrl, creds.effectiveKey, {
      auth: { persistSession: false },
    });
  }

  return null;
}

/**
 * Validates and extracts a typed WorkerConfig from environment variables.
 * Fails fast with StartupConfigurationError on any validation error.
 */
export function validateWorkerConfig(
  env: Record<string, string | undefined> = process.env
): WorkerConfig {
  const creds = resolveWorkerSupabaseCredentials({ env });
  const { nodeEnv, isProduction, supabaseUrl, serviceRoleKey, effectiveKey, hasAnonSubstitution } = creds;

  // 1. Resolve Supabase URL
  if (!supabaseUrl) {
    if (isProduction) {
      throw new StartupConfigurationError(
        'Required configuration variable "SUPABASE_URL" (or "NEXT_PUBLIC_SUPABASE_URL") is missing.'
      );
    }
  } else {
    try {
      const parsed = new URL(supabaseUrl);
      if (!parsed.protocol.startsWith('http')) {
        throw new Error('Protocol must be http or https');
      }
    } catch {
      throw new StartupConfigurationError(
        `Invalid URL format for SUPABASE_URL: "${supabaseUrl.substring(0, 16)}..."`
      );
    }
  }

  // 2. Resolve and Validate Supabase Service Role Key
  if (isProduction) {
    if (!serviceRoleKey) {
      throw new StartupConfigurationError(
        'Required configuration variable "SUPABASE_SERVICE_ROLE_KEY" is missing for production worker.'
      );
    }

    // Guard against accidentally passing anon key or non-service JWT as service-role key
    if (hasAnonSubstitution) {
      throw new StartupConfigurationError(
        'SUPABASE_SERVICE_ROLE_KEY cannot match NEXT_PUBLIC_SUPABASE_ANON_KEY or use a non-service JWT in production. Anonymous key is not permitted for worker execution.'
      );
    }

    if (serviceRoleKey.length < 20) {
      throw new StartupConfigurationError(
        'SUPABASE_SERVICE_ROLE_KEY appears invalid (less than 20 characters).'
      );
    }
  }

  // 3. Concurrency
  let concurrency = 1;
  if (env.WORKER_CONCURRENCY) {
    const parsed = parseInt(env.WORKER_CONCURRENCY, 10);
    if (isNaN(parsed) || parsed < 1) {
      throw new StartupConfigurationError(
        `WORKER_CONCURRENCY must be a positive integer, received: "${env.WORKER_CONCURRENCY}"`
      );
    }
    if (parsed > 10) {
      throw new StartupConfigurationError(
        `WORKER_CONCURRENCY cannot exceed 10 for safe Chromium resource limits, received: ${parsed}`
      );
    }
    concurrency = parsed;
  }

  // 4. Poll Interval
  let pollIntervalMs = 2000;
  if (env.WORKER_POLL_INTERVAL_MS) {
    const parsed = parseInt(env.WORKER_POLL_INTERVAL_MS, 10);
    if (isNaN(parsed) || parsed < 100) {
      throw new StartupConfigurationError(
        `WORKER_POLL_INTERVAL_MS must be at least 100ms, received: "${env.WORKER_POLL_INTERVAL_MS}"`
      );
    }
    pollIntervalMs = parsed;
  }

  // 5. Shutdown Grace Period
  let shutdownGracePeriodMs = 30000;
  if (env.WORKER_SHUTDOWN_GRACE_PERIOD_MS) {
    const parsed = parseInt(env.WORKER_SHUTDOWN_GRACE_PERIOD_MS, 10);
    if (isNaN(parsed) || parsed < 1000) {
      throw new StartupConfigurationError(
        `WORKER_SHUTDOWN_GRACE_PERIOD_MS must be at least 1000ms, received: "${env.WORKER_SHUTDOWN_GRACE_PERIOD_MS}"`
      );
    }
    shutdownGracePeriodMs = parsed;
  }

  // 6. Health Port (Honors Railway / container provider PORT, or WORKER_HEALTH_PORT, defaulting to 8080)
  let healthPort = 8080;
  const rawPort = env.PORT || env.WORKER_HEALTH_PORT;
  if (rawPort) {
    const parsed = parseInt(rawPort, 10);
    if (isNaN(parsed) || parsed < 1 || parsed > 65535) {
      throw new StartupConfigurationError(
        `Health port must be a valid port (1-65535), received: "${rawPort}"`
      );
    }
    healthPort = parsed;
  }

  // 7. Lease Seconds
  let leaseSeconds = 60;
  if (env.WORKER_LEASE_SECONDS) {
    const parsed = parseInt(env.WORKER_LEASE_SECONDS, 10);
    if (isNaN(parsed) || parsed < 10) {
      throw new StartupConfigurationError(
        `WORKER_LEASE_SECONDS must be at least 10s, received: "${env.WORKER_LEASE_SECONDS}"`
      );
    }
    leaseSeconds = parsed;
  }

  // 8. Recovery Interval
  let recoveryIntervalMs = 60000;
  if (env.WORKER_RECOVERY_INTERVAL_MS) {
    const parsed = parseInt(env.WORKER_RECOVERY_INTERVAL_MS, 10);
    if (isNaN(parsed) || parsed < 5000) {
      throw new StartupConfigurationError(
        `WORKER_RECOVERY_INTERVAL_MS must be at least 5000ms, received: "${env.WORKER_RECOVERY_INTERVAL_MS}"`
      );
    }
    recoveryIntervalMs = parsed;
  }

  // 9. Vault Encryption Key Validation
  const vaultConfig = validateWorkerVaultConfig(env, isProduction);

  // 10. Optional Sentry DSN validation (must be HTTP/HTTPS URL if provided)
  let sentryDsn: string | undefined;
  if (env.SENTRY_DSN !== undefined && env.SENTRY_DSN.trim() !== '') {
    try {
      const parsedSentry = new URL(env.SENTRY_DSN.trim());
      if (parsedSentry.protocol !== 'http:' && parsedSentry.protocol !== 'https:') {
        throw new Error('Invalid protocol');
      }
      sentryDsn = env.SENTRY_DSN.trim();
    } catch {
      throw new StartupConfigurationError(
        'SENTRY_DSN must be a valid http or https DSN URL when configured.'
      );
    }
  }

  // 11. Worker ID
  const workerId =
    env.WORKER_ID ||
    `worker_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

  return {
    supabaseUrl,
    supabaseServiceRoleKey: effectiveKey,
    workerId,
    pollIntervalMs,
    concurrency,
    shutdownGracePeriodMs,
    healthPort,
    leaseSeconds,
    recoveryIntervalMs,
    openAiApiKey: env.OPENAI_API_KEY || undefined,
    sentryDsn,
    activeVaultKeyVersion: vaultConfig.activeVaultKeyVersion,
    vaultKeyConfigured: vaultConfig.vaultKeyConfigured,
    nodeEnv,
    isProduction,
  };
}

/**
 * Returns a sanitized copy of configuration safe for logging and health diagnostics.
 */
export function getSafeWorkerConfig(config: WorkerConfig): SafeWorkerConfig {
  return {
    supabaseUrl: config.supabaseUrl,
    hasServiceRoleKey: !!config.supabaseServiceRoleKey,
    workerId: config.workerId,
    pollIntervalMs: config.pollIntervalMs,
    concurrency: config.concurrency,
    shutdownGracePeriodMs: config.shutdownGracePeriodMs,
    healthPort: config.healthPort,
    leaseSeconds: config.leaseSeconds,
    recoveryIntervalMs: config.recoveryIntervalMs,
    hasOpenAiKey: !!config.openAiApiKey,
    hasSentryDsn: !!config.sentryDsn,
    activeVaultKeyVersion: config.activeVaultKeyVersion,
    hasVaultEncryptionKey: config.vaultKeyConfigured,
    nodeEnv: config.nodeEnv,
    isProduction: config.isProduction,
  };
}
