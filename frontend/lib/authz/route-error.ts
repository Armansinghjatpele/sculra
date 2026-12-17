import { NextResponse } from 'next/server';
import { AuthorizationError } from './authorization-errors';
import { redactSensitiveText } from '../observability/redact';
import { captureServerException } from '../observability/sentry';

/**
 * Converts route exceptions into consistent HTTP status responses without
 * leaking internal stack details or swallowing AuthorizationError status codes.
 */
export function toAuthErrorResponse(err: unknown, fallbackMessage: string, logLabel?: string): NextResponse {
  if (err instanceof AuthorizationError || (typeof (err as any)?.statusCode === 'number' && (err as any).statusCode < 500)) {
    const typedErr = err as any;
    return NextResponse.json(
      {
        success: false,
        error: typedErr.message || fallbackMessage,
        ...(typedErr.code ? { code: typedErr.code } : {}),
        ...(typedErr.name === 'LifecycleDeletionError' && typedErr.details
          ? { details: typedErr.details }
          : {}),
      },
      { status: typedErr.statusCode || 403 }
    );
  }

  const safeErrorMessage =
    err instanceof Error && err.message ? redactSensitiveText(err.message) : fallbackMessage;

  if (logLabel) {
    console.error(`[${logLabel}]:`, safeErrorMessage);
  }

  captureServerException(err, { route: logLabel, status: 500 });

  const status =
    typeof (err as any)?.statusCode === 'number' &&
    (err as any).statusCode >= 500 &&
    (err as any).statusCode < 600
      ? (err as any).statusCode
      : 500;
  const code = typeof (err as any)?.code === 'string' ? (err as any).code : undefined;

  return NextResponse.json(
    {
      success: false,
      error: process.env.NODE_ENV === 'production' ? fallbackMessage : safeErrorMessage,
      ...(code ? { code } : {}),
    },
    { status }
  );
}
