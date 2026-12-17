import * as Sentry from '@sentry/nextjs';
import { scrubSentryEvent } from './lib/observability/redact';
import { getServerSentryDsn } from './lib/observability/sentry';

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config');
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config');
  }
}

export const onRequestError: typeof Sentry.captureRequestError = (...args) => {
  if (!getServerSentryDsn()) {
    return;
  }
  const [err, requestInfo, errorContext] = args;
  const sanitizedRequest = scrubSentryEvent({
    request: {
      url: requestInfo?.path,
      headers: requestInfo?.headers,
    },
  });
  return Sentry.captureRequestError(
    err,
    {
      ...requestInfo,
      headers: (sanitizedRequest.request?.headers || {}) as Record<string, string | string[] | undefined>,
    },
    errorContext
  );
};
