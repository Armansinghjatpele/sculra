'use client';

import * as React from 'react';
import { useAuth } from '@clerk/nextjs';
import { usePathname } from 'next/navigation';
import * as Sentry from '@sentry/nextjs';
import { analytics } from '@/lib/analytics';
import { initializeClientSentry, getClientSentryDsn } from '@/lib/observability/sentry';

export function ObservabilityProvider() {
  const { userId, isLoaded } = useAuth();
  const pathname = usePathname();
  const previousUserIdRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    initializeClientSentry();
    analytics.initAnalytics();
  }, []);

  React.useEffect(() => {
    if (!pathname) return;
    analytics.trackEvent('$pageview', { path: pathname });
  }, [pathname]);

  React.useEffect(() => {
    if (!isLoaded) return;

    if (userId) {
      previousUserIdRef.current = userId;
      analytics.initAnalytics().then(() => {
        analytics.identifyUser(userId);
      });
      if (getClientSentryDsn()) {
        Sentry.setUser({ id: userId });
      }
      return;
    }

    if (previousUserIdRef.current !== null) {
      previousUserIdRef.current = null;
      analytics.resetAnalytics();
      if (getClientSentryDsn()) {
        Sentry.setUser(null);
      }
    }
  }, [isLoaded, userId]);

  return null;
}
