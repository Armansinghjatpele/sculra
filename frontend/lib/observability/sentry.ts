import * as Sentry from '@sentry/nextjs';
import { redactSensitiveText, redactUnknown, scrubSentryBreadcrumb, scrubSentryEvent } from './redact';

let serverInitialized = false;
let clientInitialized = false;

export function getServerSentryDsn(): string | null {
  const candidate = process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN || '';
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

export function getClientSentryDsn(): string | null {
  const candidate = process.env.NEXT_PUBLIC_SENTRY_DSN || '';
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

export function initializeServerSentry(): boolean {
  if (serverInitialized) return true;
  const dsn = getServerSentryDsn();
  if (!dsn) return false;

  try {
    Sentry.init({
      dsn,
      environment: process.env.VERCEL_ENV || process.env.NODE_ENV || 'development',
      tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 0,
      beforeSend(event) {
        return scrubSentryEvent(event as Record<string, any>) as typeof event;
      },
      beforeBreadcrumb(breadcrumb) {
        return scrubSentryBreadcrumb(breadcrumb as Record<string, any>) as typeof breadcrumb;
      },
    });
    serverInitialized = true;
    return true;
  } catch {
    return false;
  }
}

export function initializeClientSentry(): boolean {
  if (clientInitialized) return true;
  const dsn = getClientSentryDsn();
  if (!dsn) return false;

  try {
    Sentry.init({
      dsn,
      environment: process.env.NEXT_PUBLIC_VERCEL_ENV || process.env.NODE_ENV || 'development',
      tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 0,
      beforeSend(event) {
        return scrubSentryEvent(event as Record<string, any>) as typeof event;
      },
      beforeBreadcrumb(breadcrumb) {
        return scrubSentryBreadcrumb(breadcrumb as Record<string, any>) as typeof breadcrumb;
      },
    });
    clientInitialized = true;
    return true;
  } catch {
    return false;
  }
}

export function captureServerException(
  err: unknown,
  context?: { route?: string; requestId?: string; status?: number; extra?: Record<string, unknown> }
): void {
  if (!initializeServerSentry()) {
    return;
  }
  try {
    Sentry.withScope((scope) => {
      if (context?.route) scope.setTag('route', context.route);
      if (context?.requestId) scope.setTag('requestId', context.requestId);
      if (context?.status !== undefined) scope.setTag('http.status_code', String(context.status));
      if (context?.extra) {
        scope.setExtras(redactUnknown(context.extra) as Record<string, unknown>);
      }
      const normalized =
        err instanceof Error
          ? new Error(redactSensitiveText(err.message))
          : new Error(redactSensitiveText(String(err || 'Unknown server error')));
      if (err instanceof Error && err.stack) {
        normalized.stack = redactSensitiveText(err.stack);
      }
      Sentry.captureException(normalized);
    });
  } catch {
    // Telemetry must never break request handling
  }
}

export function isServerSentryInitialized(): boolean {
  return serverInitialized;
}

export function resetFrontendSentryForTests(): void {
  serverInitialized = false;
  clientInitialized = false;
}
