import { NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase';
import { RateLimitPolicy } from '@/lib/rate-limit';

export const EXECUTION_RATE_LIMITS: Record<string, RateLimitPolicy> = {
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

export const EXECUTION_CONCURRENCY_LIMITS = {
  maxActiveTestRunsPerProject: parsePositiveIntEnv('SCULRA_MAX_ACTIVE_RUNS_PER_PROJECT', 1),
  maxActiveTestRunsPerUser: parsePositiveIntEnv('SCULRA_MAX_ACTIVE_RUNS_PER_USER', 3),
  maxActiveCampaignsPerProject: parsePositiveIntEnv('SCULRA_MAX_ACTIVE_CAMPAIGNS_PER_PROJECT', 1),
  maxActiveCampaignsPerUser: parsePositiveIntEnv('SCULRA_MAX_ACTIVE_CAMPAIGNS_PER_USER', 2),
};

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

/**
 * Counts active (`queued` / `running`) test runs created by this user across ALL
 * organizations and personal workspaces when server credentials are available,
 * falling back to workspace-scoped runs cleanly in isolated unit tests.
 */
export async function countActiveTestRunsForUser(
  userId: string,
  fallbackVisibleActiveCount: number
): Promise<number> {
  if (
    !(
      (process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL) &&
      process.env.SUPABASE_SERVICE_ROLE_KEY
    )
  ) {
    return fallbackVisibleActiveCount;
  }

  try {
    const service = getSupabaseServiceClient();
    const { count, error } = await service
      .from('test_runs')
      .select('id', { count: 'exact', head: true })
      .eq('created_by', userId)
      .in('status', ['queued', 'running']);

    if (!error && typeof count === 'number') {
      return Math.max(count, fallbackVisibleActiveCount);
    }
  } catch {
    // Fall back safely when DB client isn't live in tests
  }

  return fallbackVisibleActiveCount;
}

/**
 * Counts active (`QUEUED` / `RUNNING`) QA campaigns initiated by this user across ALL
 * organizations and personal workspaces when server credentials are available.
 */
export async function countActiveCampaignsForUser(
  userId: string,
  fallbackVisibleActiveCount: number
): Promise<number> {
  if (
    !(
      (process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL) &&
      process.env.SUPABASE_SERVICE_ROLE_KEY
    )
  ) {
    return fallbackVisibleActiveCount;
  }

  try {
    const service = getSupabaseServiceClient();
    const { count, error } = await service
      .from('qa_campaigns')
      .select('id, projects!inner(created_by)', { count: 'exact', head: true })
      .eq('projects.created_by', userId)
      .in('status', ['QUEUED', 'PLANNING', 'RUNNING']);

    if (!error && typeof count === 'number') {
      return Math.max(count, fallbackVisibleActiveCount);
    }
  } catch {
    // Fall back safely in unit tests
  }

  return fallbackVisibleActiveCount;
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
