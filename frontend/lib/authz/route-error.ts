import { NextResponse } from 'next/server';
import { AuthorizationError } from './authorization-errors';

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
      },
      { status: typedErr.statusCode || 403 }
    );
  }

  if (logLabel) {
    console.error(`[${logLabel}]:`, err);
  }

  const message = err instanceof Error && err.message ? err.message : fallbackMessage;
  return NextResponse.json(
    {
      success: false,
      error: message,
    },
    { status: 500 }
  );
}
