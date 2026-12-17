import * as Sentry from '@sentry/nextjs';
import { initializeClientSentry, getClientSentryDsn } from './lib/observability/sentry';

initializeClientSentry();

export const onRouterTransitionStart = (
  ...args: Parameters<typeof Sentry.captureRouterTransitionStart>
) => {
  if (!getClientSentryDsn()) {
    return;
  }
  return Sentry.captureRouterTransitionStart(...args);
};
