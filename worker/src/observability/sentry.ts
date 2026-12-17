// ==============================================================================
// Sculra Worker Sentry Telemetry & Secret Redaction (worker/src/observability/sentry.ts)
// ==============================================================================
// Environment-safe initialization of @sentry/node with idempotent guard and
// strict scrubbing of authorization headers, cookies, vault keys, and tokens.

import * as Sentry from '@sentry/node';
import { sanitizeLogMessage, sanitizeObject } from '../logger';

export interface WorkerSentryInitOptions {
  dsn?: string;
  environment?: string;
  workerId?: string;
  tracesSampleRate?: number;
}

export interface WorkerSentryContext {
  workerId?: string;
  jobId?: string;
  jobType?: string;
  testRunId?: string;
  projectId?: string;
  correlationId?: string;
  stage?: string;
}

let initializedDsn: string | null = null;
let isInitialized = false;

const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-supabase-auth',
  'svix-signature',
  'x-hub-signature-256',
]);

function scrubHeaders(headers: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!headers || typeof headers !== 'object') return headers;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_KEYS.has(k.toLowerCase())) {
      cleaned[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      cleaned[k] = sanitizeLogMessage(v);
    } else {
      cleaned[k] = '[REDACTED_NON_STRING]';
    }
  }
  return cleaned;
}

function scrubQueryString(qs: unknown): unknown {
  if (typeof qs !== 'string' || !qs) return qs;
  return qs.replace(/(token|secret|key|password|apikey|auth)=([^&]+)/gi, '$1=[REDACTED]');
}

export function scrubWorkerSentryEvent<T extends Record<string, any>>(event: T): T {
  const scrubbed: Record<string, any> = { ...event };

  if (typeof scrubbed.message === 'string') {
    scrubbed.message = sanitizeLogMessage(scrubbed.message);
  }

  if (scrubbed.request && typeof scrubbed.request === 'object') {
    scrubbed.request = {
      ...scrubbed.request,
      headers: scrubHeaders(scrubbed.request.headers),
      cookies: scrubbed.request.cookies ? '[REDACTED]' : undefined,
      data: scrubbed.request.data ? sanitizeObject(scrubbed.request.data) : undefined,
      query_string: scrubQueryString(scrubbed.request.query_string),
    };
  }

  if (scrubbed.extra && typeof scrubbed.extra === 'object') {
    scrubbed.extra = sanitizeObject(scrubbed.extra);
  }

  if (scrubbed.contexts && typeof scrubbed.contexts === 'object') {
    scrubbed.contexts = sanitizeObject(scrubbed.contexts);
  }

  if (Array.isArray(scrubbed.exception?.values)) {
    scrubbed.exception = {
      ...scrubbed.exception,
      values: scrubbed.exception.values.map((ex: any) => ({
        ...ex,
        value: typeof ex?.value === 'string' ? sanitizeLogMessage(ex.value) : ex?.value,
      })),
    };
  }

  return scrubbed as T;
}

/**
 * Safely initializes @sentry/node when SENTRY_DSN is configured.
 * Prevents duplicate initialization and is a silent no-op when DSN is omitted.
 */
export function initializeWorkerSentry(options: WorkerSentryInitOptions = {}): {
  initialized: boolean;
  reason?: string;
} {
  const dsn = (options.dsn || process.env.SENTRY_DSN || '').trim();
  if (!dsn) {
    return { initialized: false, reason: 'missing_dsn' };
  }

  if (isInitialized && initializedDsn === dsn) {
    return { initialized: true, reason: 'already_initialized' };
  }

  if (isInitialized && initializedDsn && initializedDsn !== dsn) {
    return { initialized: true, reason: 'already_initialized' };
  }

  Sentry.init({
    dsn,
    environment: options.environment || process.env.NODE_ENV || 'development',
    tracesSampleRate: options.tracesSampleRate ?? 0.05,
    beforeSend(event) {
      return scrubWorkerSentryEvent(event as any);
    },
    beforeBreadcrumb(breadcrumb) {
      if (breadcrumb?.data) {
        return {
          ...breadcrumb,
          message: typeof breadcrumb.message === 'string' ? sanitizeLogMessage(breadcrumb.message) : breadcrumb.message,
          data: sanitizeObject(breadcrumb.data),
        };
      }
      return breadcrumb;
    },
  });

  if (options.workerId) {
    Sentry.setTag('workerId', options.workerId);
  }

  isInitialized = true;
  initializedDsn = dsn;
  return { initialized: true };
}

export function isWorkerSentryInitialized(): boolean {
  return isInitialized;
}

/**
 * Captures an unexpected worker exception safely without leaking secrets.
 */
export function captureWorkerException(error: unknown, context: WorkerSentryContext = {}): void {
  if (!isInitialized) return;

  try {
    const safeError =
      error instanceof Error
        ? Object.assign(new Error(sanitizeLogMessage(error.message)), {
            name: error.name,
            stack: error.stack ? sanitizeLogMessage(error.stack) : undefined,
          })
        : new Error(sanitizeLogMessage(String(error || 'Unknown worker error')));

    Sentry.withScope((scope) => {
      const correlationId = context.correlationId || context.jobId || context.testRunId;
      if (correlationId) scope.setTag('correlationId', correlationId);
      if (context.workerId) scope.setTag('workerId', context.workerId);
      if (context.jobId) scope.setTag('jobId', context.jobId);
      if (context.jobType) scope.setTag('jobType', context.jobType);
      if (context.testRunId) scope.setTag('testRunId', context.testRunId);
      if (context.projectId) scope.setTag('projectId', context.projectId);
      if (context.stage) scope.setTag('stage', context.stage);
      scope.setExtras(sanitizeObject(context));
      Sentry.captureException(safeError);
    });
  } catch {
    // Telemetry failures must never disrupt worker execution or shutdown
  }
}

/**
 * Flushes pending Sentry telemetry cleanly during graceful worker shutdown.
 */
export async function flushWorkerSentry(timeoutMs: number = 2000): Promise<void> {
  if (!isInitialized) return;
  try {
    await Sentry.flush(timeoutMs);
  } catch {
    // Best-effort telemetry flush during shutdown
  }
}

export function resetWorkerSentryForTests(): void {
  isInitialized = false;
  initializedDsn = null;
}
