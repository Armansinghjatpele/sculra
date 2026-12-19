import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase';
import { RateLimitPolicy, isProductionEnvironment } from '@/lib/rate-limit';

export function getExecutionRateLimits(): Record<string, RateLimitPolicy> {
  return {
    testRunsCreate: {
      limit: parsePositiveIntEnv('SCULRA_RL_TEST_RUNS_PER_MIN', 10),
      windowSeconds: 60,
    },
    campaignsCreate: {
      limit: parsePositiveIntEnv('SCULRA_RL_CAMPAIGNS_PER_MIN', 10),
      windowSeconds: 60,
    },
    campaignsStart: {
      limit: parsePositiveIntEnv('SCULRA_RL_CAMPAIGNS_START_PER_MIN', 10),
      windowSeconds: 60,
    },
    checkConnection: {
      limit: parsePositiveIntEnv('SCULRA_RL_CHECK_CONN_PER_MIN', 20),
      windowSeconds: 60,
    },
  };
}

export function getExecutionConcurrencyLimits() {
  return {
    maxActiveTestRunsPerProject: parsePositiveIntEnv('SCULRA_MAX_ACTIVE_RUNS_PER_PROJECT', 1),
    maxActiveTestRunsPerUser: parsePositiveIntEnv('SCULRA_MAX_ACTIVE_RUNS_PER_USER', 3),
    maxActiveCampaignsPerProject: parsePositiveIntEnv('SCULRA_MAX_ACTIVE_CAMPAIGNS_PER_PROJECT', 1),
    maxActiveCampaignsPerUser: parsePositiveIntEnv('SCULRA_MAX_ACTIVE_CAMPAIGNS_PER_USER', 2),
  };
}

export const EXECUTION_RATE_LIMITS = getExecutionRateLimits();

export const EXECUTION_CONCURRENCY_LIMITS = getExecutionConcurrencyLimits();

export const CAMPAIGN_BUDGET_BOUNDS = {
  minDurationSeconds: 30,
  maxDurationSeconds: 1800,
  defaultDurationSeconds: 600,
  minTasks: 1,
  maxTasks: 50,
  defaultTasks: 25,
  minParallelStages: 1,
  maxParallelStages: 4,
  defaultParallelStages: 2,
  minRetriesPerTask: 0,
  maxRetriesPerTask: 3,
  defaultRetriesPerTask: 1,
};

export type ConcurrencyScope = 'TEST_RUN_USER' | 'CAMPAIGN_USER' | 'CAMPAIGN_PROJECT';

export interface ConcurrencySlotHandle {
  acquired: boolean;
  activeCount: number;
  limit: number;
  slotKey: string;
  backend: 'postgres-rpc' | 'memory-dev';
}

export class ConcurrencyLimiterUnavailableError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'DURABLE_CONCURRENCY_LIMITER_UNAVAILABLE';

  constructor(message = 'Durable concurrency reservation service is unavailable in production.') {
    super(message);
    this.name = 'ConcurrencyLimiterUnavailableError';
  }
}

interface MemoryReservationEntry {
  slotKey: string;
  userId: string;
  scope: ConcurrencyScope;
  resourceId?: string;
  expiresAtMs: number;
}

const memoryReservations = new Map<string, MemoryReservationEntry>();

export function resetMemoryConcurrencySlotsForTests(): void {
  memoryReservations.clear();
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

export function normalizeCampaignBudget(rawBudget?: Record<string, any>) {
  const durationRaw = Number(rawBudget?.maxDurationSeconds);
  const tasksRaw = Number(rawBudget?.maxTasks);
  const parallelRaw = Number(rawBudget?.maxParallelStages);
  const retriesRaw = Number(rawBudget?.maxRetriesPerTask);

  return {
    maxDurationSeconds: Number.isFinite(durationRaw) && durationRaw > 0
      ? Math.min(CAMPAIGN_BUDGET_BOUNDS.maxDurationSeconds, Math.max(CAMPAIGN_BUDGET_BOUNDS.minDurationSeconds, Math.floor(durationRaw)))
      : CAMPAIGN_BUDGET_BOUNDS.defaultDurationSeconds,
    maxTasks: Number.isFinite(tasksRaw) && tasksRaw > 0
      ? Math.min(CAMPAIGN_BUDGET_BOUNDS.maxTasks, Math.max(CAMPAIGN_BUDGET_BOUNDS.minTasks, Math.floor(tasksRaw)))
      : CAMPAIGN_BUDGET_BOUNDS.defaultTasks,
    maxParallelStages: Number.isFinite(parallelRaw) && parallelRaw > 0
      ? Math.min(CAMPAIGN_BUDGET_BOUNDS.maxParallelStages, Math.max(CAMPAIGN_BUDGET_BOUNDS.minParallelStages, Math.floor(parallelRaw)))
      : CAMPAIGN_BUDGET_BOUNDS.defaultParallelStages,
    maxRetriesPerTask: Number.isFinite(retriesRaw) && retriesRaw >= 0
      ? Math.min(CAMPAIGN_BUDGET_BOUNDS.maxRetriesPerTask, Math.max(CAMPAIGN_BUDGET_BOUNDS.minRetriesPerTask, Math.floor(retriesRaw)))
      : CAMPAIGN_BUDGET_BOUNDS.defaultRetriesPerTask,
  };
}

function acquireMemorySlot(
  userId: string,
  scope: ConcurrencyScope,
  slotKey: string,
  limit: number,
  ttlSeconds: number,
  visibleActiveCount: number
): ConcurrencySlotHandle {
  const nowMs = Date.now();
  for (const [k, entry] of memoryReservations.entries()) {
    if (entry.expiresAtMs <= nowMs) {
      memoryReservations.delete(k);
    }
  }

  let heldSlots = 0;
  for (const entry of memoryReservations.values()) {
    if (entry.userId === userId && entry.scope === scope) {
      heldSlots++;
    }
  }

  const totalActive = visibleActiveCount + heldSlots;
  if (totalActive >= limit) {
    return {
      acquired: false,
      activeCount: totalActive,
      limit,
      slotKey,
      backend: 'memory-dev',
    };
  }

  memoryReservations.set(slotKey, {
    slotKey,
    userId,
    scope,
    expiresAtMs: nowMs + ttlSeconds * 1000,
  });

  return {
    acquired: true,
    activeCount: totalActive + 1,
    limit,
    slotKey,
    backend: 'memory-dev',
  };
}

/**
 * Atomically reserves an execution concurrency slot backed by PostgreSQL advisory lock +
 * `private.execution_concurrency_reservations` (`acquire_execution_concurrency_slot`).
 * Eliminates count-then-insert TOCTOU races under concurrent bursts.
 */
export async function acquireExecutionConcurrencySlot(params: {
  userId: string;
  scope: ConcurrencyScope;
  limit: number;
  ttlSeconds?: number;
  visibleActiveCount?: number;
}): Promise<ConcurrencySlotHandle> {
  const { userId, scope, limit } = params;
  const ttlSeconds = params.ttlSeconds ?? 1800;
  const visibleActiveCount = params.visibleActiveCount ?? 0;
  const slotKey = `slot:${scope}:${crypto.randomUUID()}`;

  const hasSupabaseService = Boolean(
    (process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL) &&
      process.env.SUPABASE_SERVICE_ROLE_KEY
  );

  if (hasSupabaseService) {
    try {
      const service = getSupabaseServiceClient();
      if (typeof service?.rpc === 'function') {
        const { data, error } = await service.rpc('acquire_execution_concurrency_slot', {
          p_user_id: userId,
          p_scope: scope,
          p_slot_key: slotKey,
          p_limit: limit,
          p_ttl_seconds: ttlSeconds,
        });

        if (error) {
          throw new Error(error.message);
        }

        const row = Array.isArray(data) ? data[0] : data;
        if (!row || typeof row.acquired !== 'boolean') {
          throw new Error('Unexpected acquire_execution_concurrency_slot RPC response.');
        }

        return {
          acquired: row.acquired,
          activeCount: typeof row.active_count === 'number' ? row.active_count : visibleActiveCount,
          limit: typeof row.limit_value === 'number' ? row.limit_value : limit,
          slotKey,
          backend: 'postgres-rpc',
        };
      }
    } catch (err) {
      if (isProductionEnvironment()) {
        throw new ConcurrencyLimiterUnavailableError(
          `Durable Postgres concurrency reservation failed: ${
            err instanceof Error ? err.message : 'unavailable'
          }`
        );
      }
    }
  } else if (isProductionEnvironment()) {
    throw new ConcurrencyLimiterUnavailableError(
      'Production execution blocked fail-closed: durable Postgres concurrency limiter credentials missing.'
    );
  }

  return acquireMemorySlot(userId, scope, slotKey, limit, ttlSeconds, visibleActiveCount);
}

export async function attachExecutionConcurrencySlot(
  handle: ConcurrencySlotHandle,
  resourceId: string
): Promise<void> {
  if (handle.backend === 'memory-dev') {
    const entry = memoryReservations.get(handle.slotKey);
    if (entry) {
      entry.resourceId = resourceId;
    }
    return;
  }

  try {
    const service = getSupabaseServiceClient();
    await service.rpc?.('attach_concurrency_slot_resource', {
      p_slot_key: handle.slotKey,
      p_resource_id: resourceId,
    });
  } catch {
    // TTL expiration still bounds orphaned slots safely
  }
}

export async function releaseExecutionConcurrencySlot(
  handle: ConcurrencySlotHandle
): Promise<void> {
  if (handle.backend === 'memory-dev') {
    memoryReservations.delete(handle.slotKey);
    return;
  }

  try {
    const service = getSupabaseServiceClient();
    await service.rpc?.('release_execution_concurrency_slot', {
      p_slot_key: handle.slotKey,
    });
  } catch {
    // TTL expiration still bounds unreleased slots safely
  }
}

export function concurrencyQuotaExceededResponse(
  code: 'CONCURRENT_RUN_LIMIT_EXCEEDED' | 'CONCURRENT_CAMPAIGN_LIMIT_EXCEEDED',
  message: string,
  limit: number,
  activeCount: number
): NextResponse {
  return NextResponse.json(
    {
      success: false,
      code,
      error: message,
      limit,
      activeCount,
    },
    { status: 429 }
  );
}
