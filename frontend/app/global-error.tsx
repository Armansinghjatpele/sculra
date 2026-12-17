'use client';

import * as React from 'react';
import * as Sentry from '@sentry/nextjs';
import { getClientSentryDsn } from '@/lib/observability/sentry';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  React.useEffect(() => {
    if (getClientSentryDsn()) {
      Sentry.captureException(error);
    }
  }, [error]);

  return (
    <html lang="en">
      <body className="bg-zinc-950 text-zinc-100 antialiased min-h-screen flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-xl border border-white/10 bg-zinc-900/70 p-6 text-center space-y-4">
          <h1 className="text-lg font-semibold">Something went wrong</h1>
          <p className="text-sm text-zinc-400">
            An unexpected error occurred while rendering this page.
          </p>
          <button
            type="button"
            onClick={() => reset()}
            className="inline-flex items-center justify-center rounded-lg bg-white text-black px-4 py-2 text-xs font-medium hover:bg-zinc-200 transition-colors"
          >
            Try again
          </button>
        </div>
      </body>
    </html>
  );
}
