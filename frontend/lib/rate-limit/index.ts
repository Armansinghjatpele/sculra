import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { getSupabaseServiceClient } from '@/lib/supabase';

export function isProductionEnvironment(): boolean {
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.VERCEL_ENV === 'production'
  );
}

export interface RateLimitPolicy {
  limit: number;
  windowSeconds: number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: string;
  retryAfterSeconds: number;
  backend: 'upstash-redis' | 'postgres-rpc' | 'memory-dev';
}

export interface IRateLimiterBackend {
  readonly name: RateLimitResult['backend'];
  consume(bucketKey: string, policy: RateLimitPolicy): Promise<RateLimitResult>;
}

export class RateLimiterUnavailableError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'DURABLE_RATE_LIMITER_UNAVAILABLE';

  constructor(message = 'Distributed rate limiting service is unavailable in production.') {
    super(message);
    this.name = 'RateLimiterUnavailableError';
  }
}

export function buildUserRateLimitKey(userId: string, scope: string): string {
  const rawUser = String(userId || 'anonymous').trim();
  const safeScope = String(scope || 'default').replace(/[^a-zA-Z0-9:_-]/g, '_');

  // If userId contains PII markers (like '@' email) or unusually long/untrusted input, hash opaquely
  if (rawUser.includes('@') || !/^[a-zA-Z0-9_-]{1,64}$/.test(rawUser)) {
    const hashed = crypto.createHash('sha256').update(rawUser).digest('hex').slice(0, 24);
    return `sculra:rl:u:${hashed}:${safeScope}`;
  }

  return `sculra:rl:user:${rawUser}:${safeScope}`;
}

export class UpstashRedisRateLimiter implements IRateLimiterBackend {
  public readonly name = 'upstash-redis' as const;
  private restUrl: string;
  private restToken: string;
  private fetchImpl: typeof fetch;

  constructor(restUrl: string, restToken: string, fetchImpl: typeof fetch = fetch) {
    this.restUrl = restUrl.replace(/\/$/, '');
    this.restToken = restToken;
    this.fetchImpl = fetchImpl;
  }

  async consume(bucketKey: string, policy: RateLimitPolicy): Promise<RateLimitResult> {
    const windowSeconds = Math.max(1, Math.floor(policy.windowSeconds));
    const limit = Math.max(1, Math.floor(policy.limit));
    const nowMs = Date.now();
    const windowMs = windowSeconds * 1000;
    const windowBucket = Math.floor(nowMs / windowMs);
    const windowKey = `${bucketKey}:${windowBucket}`;

    const res = await this.fetchImpl(`${this.restUrl}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.restToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        ['INCR', windowKey],
        ['EXPIRE', windowKey, windowSeconds + 5, 'NX'],
      ]),
      cache: 'no-store',
    });

    if (!res.ok) {
      throw new Error(`Upstash Redis rate limiter error: HTTP ${res.status}`);
    }

    const payload = (await res.json()) as Array<{ result?: unknown; error?: string }>;
    if (!Array.isArray(payload) || typeof payload[0]?.result !== 'number') {
      throw new Error('Unexpected Upstash Redis pipeline response format.');
    }

    const count = payload[0].result;
    const resetEpochMs = (windowBucket + 1) * windowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((resetEpochMs - nowMs) / 1000));

    return {
      allowed: count <= limit,
      limit,
      remaining: Math.max(0, limit - count),
      resetAt: new Date(resetEpochMs).toISOString(),
      retryAfterSeconds,
      backend: this.name,
    };
  }
}

export class PostgresRpcRateLimiter implements IRateLimiterBackend {
  public readonly name = 'postgres-rpc' as const;

  async consume(bucketKey: string, policy: RateLimitPolicy): Promise<RateLimitResult> {
    const windowSeconds = Math.max(1, Math.floor(policy.windowSeconds));
    const limit = Math.max(1, Math.floor(policy.limit));

    const supabase = getSupabaseServiceClient();
    const { data, error } = await supabase.rpc('consume_rate_limit', {
      p_bucket_key: bucketKey,
      p_limit: limit,
      p_window_seconds: windowSeconds,
    });

    if (error) {
      throw new Error(`Postgres consume_rate_limit failed: ${error.message}`);
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row.allowed !== 'boolean') {
      throw new Error('Postgres consume_rate_limit returned unexpected payload.');
    }

    const resetAt = row.reset_at ? new Date(row.reset_at).toISOString() : new Date(Date.now() + windowSeconds * 1000).toISOString();
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((new Date(resetAt).getTime() - Date.now()) / 1000)
    );

    return {
      allowed: row.allowed,
      limit,
      remaining: typeof row.remaining === 'number' ? row.remaining : 0,
      resetAt,
      retryAfterSeconds,
      backend: this.name,
    };
  }
}

interface MemoryBucketEntry {
  count: number;
  resetAtMs: number;
}

export class MemoryRateLimiter implements IRateLimiterBackend {
  public readonly name = 'memory-dev' as const;
  private buckets = new Map<string, MemoryBucketEntry>();

  async consume(bucketKey: string, policy: RateLimitPolicy): Promise<RateLimitResult> {
    const windowSeconds = Math.max(1, Math.floor(policy.windowSeconds));
    const limit = Math.max(1, Math.floor(policy.limit));
    const nowMs = Date.now();
    const windowMs = windowSeconds * 1000;
    const windowStart = Math.floor(nowMs / windowMs) * windowMs;
    const resetAtMs = windowStart + windowMs;
    const compositeKey = `${bucketKey}:${windowStart}`;

    const existing = this.buckets.get(compositeKey);
    const nextCount = existing ? existing.count + 1 : 1;
    this.buckets.set(compositeKey, { count: nextCount, resetAtMs });

    if (this.buckets.size > 500) {
      for (const [k, v] of this.buckets.entries()) {
        if (v.resetAtMs < nowMs - 60_000) {
          this.buckets.delete(k);
        }
      }
    }

    return {
      allowed: nextCount <= limit,
      limit,
      remaining: Math.max(0, limit - nextCount),
      resetAt: new Date(resetAtMs).toISOString(),
      retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
      backend: this.name,
    };
  }

  clear(): void {
    this.buckets.clear();
  }
}

const defaultMemoryLimiter = new MemoryRateLimiter();
let customTestBackend: IRateLimiterBackend | null = null;

export function setRateLimiterBackendForTests(backend: IRateLimiterBackend | null): void {
  customTestBackend = backend;
  defaultMemoryLimiter.clear();
}

export function resolveRateLimiterBackend(): IRateLimiterBackend {
  if (customTestBackend) {
    return customTestBackend;
  }

  const redisUrl = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (redisUrl && redisToken) {
    return new UpstashRedisRateLimiter(redisUrl, redisToken);
  }

  const hasSupabaseService = Boolean(
    (process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL) &&
      process.env.SUPABASE_SERVICE_ROLE_KEY
  );
  if (hasSupabaseService) {
    return new PostgresRpcRateLimiter();
  }

  if (!isProductionEnvironment()) {
    return defaultMemoryLimiter;
  }

  throw new RateLimiterUnavailableError(
    'Production request throttled fail-closed: neither Upstash Redis nor durable Postgres rate limiter is configured.'
  );
}

/**
 * Checks and consumes one token for the specified authenticated user + operation scope.
 * Always keyed by user identity so switching/creating orgs or projects cannot bypass rate limits.
 * In production, fails closed (never falls back to process memory); if Upstash Redis fails and
 * Postgres service-role RPC is configured, fails over cleanly to durable Postgres.
 */
export async function checkUserRateLimit(
  userId: string,
  scope: string,
  policy: RateLimitPolicy
): Promise<RateLimitResult> {
  const bucketKey = buildUserRateLimitKey(userId, scope);
  const backend = resolveRateLimiterBackend();

  try {
    return await backend.consume(bucketKey, policy);
  } catch (err) {
    // If Upstash Redis is unavailable and durable Postgres RPC is configured, fail over cleanly to Postgres
    const hasPostgres = Boolean(
      (process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL) &&
        process.env.SUPABASE_SERVICE_ROLE_KEY
    );
    if (backend.name === 'upstash-redis' && hasPostgres) {
      try {
        return await new PostgresRpcRateLimiter().consume(bucketKey, policy);
      } catch {
        // Fall through to fail-closed check below
      }
    }

    if (!isProductionEnvironment()) {
      return defaultMemoryLimiter.consume(bucketKey, policy);
    }

    throw new RateLimiterUnavailableError(
      `Production distributed rate limit failure (${backend.name}): ${
        err instanceof Error ? err.message : 'unavailable'
      }`
    );
  }
}

export function rateLimitExceededResponse(
  result: RateLimitResult,
  actionLabel = 'requests'
): NextResponse {
  return NextResponse.json(
    {
      success: false,
      code: 'RATE_LIMIT_EXCEEDED',
      error: `Rate limit exceeded for ${actionLabel}. Please wait ${result.retryAfterSeconds}s and retry.`,
      limit: result.limit,
      remaining: result.remaining,
      resetAt: result.resetAt,
    },
    {
      status: 429,
      headers: {
        'Retry-After': String(result.retryAfterSeconds),
        'X-RateLimit-Limit': String(result.limit),
        'X-RateLimit-Remaining': String(result.remaining),
        'X-RateLimit-Reset': result.resetAt,
      },
    }
  );
}
