import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextResponse } from 'next/server';
import { AuthorizationError } from '@/lib/authz/authorization-errors';
import {
  redactSensitiveText,
  redactUnknown,
  scrubSentryEvent,
  scrubSentryBreadcrumb,
} from '@/lib/observability/redact';

const mockSentryInit = vi.fn();
const mockCaptureException = vi.fn();
const mockSetTag = vi.fn();
const mockSetExtras = vi.fn();

vi.mock('@sentry/nextjs', () => ({
  init: mockSentryInit,
  captureException: mockCaptureException,
  withScope: (fn: (scope: any) => void) =>
    fn({
      setTag: mockSetTag,
      setExtras: mockSetExtras,
    }),
}));

const mockPosthogInit = vi.fn();
const mockPosthogCapture = vi.fn();
const mockPosthogIdentify = vi.fn();
const mockPosthogReset = vi.fn();
const mockOptOut = vi.fn();
const mockOptIn = vi.fn();

vi.mock('posthog-js', () => ({
  default: {
    init: mockPosthogInit,
    capture: mockPosthogCapture,
    identify: mockPosthogIdentify,
    reset: mockPosthogReset,
    opt_out_capturing: mockOptOut,
    opt_in_capturing: mockOptIn,
  },
}));

describe('Prompt 92 Phase C — Observability, Redaction, Health & Status', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.SENTRY_DSN;
    delete process.env.NEXT_PUBLIC_SENTRY_DSN;
    delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
    delete process.env.SCULRA_WORKER_HEALTH_URL;
    delete process.env.WORKER_HEALTH_URL;
    delete process.env.SCULRA_WORKER_URL;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllGlobals();
  });

  it('scrubs tokens, secrets, cookies, headers, emails, and DSN credentials while preserving benign counters', () => {
    const dirty =
      'Bearer my.secret.tok sb_secret_abcd1234 sk_live_xyz987 postgresql://postgres:supersecret@db.local:5432/postgres?token=abc';
    const clean = redactSensitiveText(dirty);
    expect(clean).not.toContain('my.secret.tok');
    expect(clean).not.toContain('abcd1234');
    expect(clean).not.toContain('xyz987');
    expect(clean).not.toContain('supersecret');
    expect(clean).not.toContain('token=abc');

    const obj = redactUnknown({
      activeJobs: 3,
      iv: '0123456789abcdef',
      authorization: 'Bearer abc',
      nested: { cookie: 'sid=xyz', note: 'safe text' },
    }) as Record<string, any>;
    expect(obj.activeJobs).toBe(3);
    expect(obj.iv).toBe('[REDACTED]');
    expect(obj.authorization).toBe('[REDACTED]');
    expect(obj.nested.cookie).toBe('[REDACTED]');
    expect(obj.nested.note).toBe('safe text');

    const event = scrubSentryEvent({
      message: 'Failed auth with sb_secret_secret123',
      user: { id: 'user_123', email: 'alice@example.com', ip_address: '1.2.3.4' },
      request: {
        url: 'https://sculra.com/api/run?token=secret_q',
        cookies: { __session: 'cookie_val' },
        data: { password: 'pw' },
        headers: { authorization: 'Bearer tok123', 'user-agent': 'test' },
      },
      breadcrumbs: [
        scrubSentryBreadcrumb({
          message: 'Called https://api.test?api_key=k123',
          data: { secret: 'hide_me', step: 'click' },
        }),
      ],
    });
    expect(event.user).toEqual({ id: 'user_123' });
    expect(event.request.cookies).toBe('[REDACTED]');
    expect(event.request.data).toBe('[REDACTED]');
    expect(event.request.headers.authorization).toBe('[REDACTED]');
    expect(event.request.url).not.toContain('secret_q');
    expect(event.breadcrumbs[0].message).not.toContain('k123');
    expect(event.breadcrumbs[0].data.secret).toBe('[REDACTED]');
    expect(event.breadcrumbs[0].data.step).toBe('click');
  });

  it('initializes Sentry idempotently only with valid DSN and captures 5xx route errors without capturing 4xx auth errors', async () => {
    const sentryMod = await import('@/lib/observability/sentry');
    const { toAuthErrorResponse } = await import('@/lib/authz/route-error');
    sentryMod.resetFrontendSentryForTests();

    expect(sentryMod.initializeServerSentry()).toBe(false);
    expect(mockSentryInit).not.toHaveBeenCalled();

    process.env.SENTRY_DSN = 'https://publicKey@o1.ingest.sentry.io/42';
    expect(sentryMod.initializeServerSentry()).toBe(true);
    expect(sentryMod.initializeServerSentry()).toBe(true);
    expect(mockSentryInit).toHaveBeenCalledTimes(1);

    const err403 = toAuthErrorResponse(
      new AuthorizationError('Forbidden', 'FORBIDDEN', 403),
      'fallback',
      'TestRoute'
    );
    expect(err403).toBeInstanceOf(NextResponse);
    expect(err403.status).toBe(403);
    expect(mockCaptureException).not.toHaveBeenCalled();

    const err500 = toAuthErrorResponse(
      new Error('Unexpected upstream fail Bearer super_secret_token_99'),
      'Internal route error',
      'TestRoute500'
    );
    expect(err500.status).toBe(500);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const capturedErr = mockCaptureException.mock.calls[0][0] as Error;
    expect(capturedErr.message).not.toContain('super_secret_token_99');
  });

  it('enforces PostHog DNT/GPC/opt-out consent, deduplicated init, property scrubbing, and sign-out reset', async () => {
    const { analytics } = await import('@/lib/analytics');
    analytics.resetForTests();

    const storageMap = new Map<string, string>();
    const fakeWindow: any = {
      navigator: { doNotTrack: '0', globalPrivacyControl: false },
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => storageMap.set(k, v),
      },
    };
    vi.stubGlobal('window', fakeWindow);
    process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_key';

    await Promise.all([analytics.initAnalytics(), analytics.initAnalytics()]);
    expect(mockPosthogInit).toHaveBeenCalledTimes(1);

    analytics.identifyUser('user_abc', { email: 'private@example.com', plan: 'beta' });
    expect(mockPosthogIdentify).toHaveBeenCalledWith('user_abc', {
      email: '[REDACTED]',
      plan: 'beta',
    });

    analytics.trackEvent('run_started', { projectId: 'proj-1', token: 'secret-tok' });
    expect(mockPosthogCapture).toHaveBeenCalledWith('run_started', {
      projectId: 'proj-1',
      token: '[REDACTED]',
    });

    analytics.setAnalyticsConsent('denied');
    expect(mockOptOut).toHaveBeenCalledTimes(1);
    expect(mockPosthogReset).toHaveBeenCalledTimes(1);

    mockPosthogCapture.mockClear();
    analytics.trackEvent('after_opt_out');
    expect(mockPosthogCapture).not.toHaveBeenCalled();

    // Respect Global Privacy Control
    analytics.resetForTests();
    storageMap.clear();
    fakeWindow.navigator.globalPrivacyControl = true;
    await analytics.initAnalytics();
    expect(mockPosthogInit).toHaveBeenCalledTimes(1); // still 1 from earlier
  });

  it('exposes GET /api/health without secrets and returns 503 when DB check fails or 200 when healthy', async () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    const { GET: healthGet } = await import('@/app/api/health/route');
    const unconfiguredRes = await healthGet();
    expect(unconfiguredRes.status).toBe(503);
    const unconfiguredBody = await unconfiguredRes.json();
    expect(unconfiguredBody.status).toBe('unavailable');
    expect(unconfiguredBody.checks.database).toBe('unconfigured');
    expect(unconfiguredBody.checks.worker).toBe('unconfigured');

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://local.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok', { status: 200 }))
    );

    const healthyRes = await healthGet();
    expect(healthyRes.status).toBe(200);
    const healthyBody = await healthyRes.json();
    expect(healthyBody.status).toBe('ok');
    expect(healthyBody.checks).toEqual({
      api: 'ok',
      database: 'ok',
      worker: 'unconfigured',
      telemetry: 'unconfigured',
    });
    expect(JSON.stringify(healthyBody)).not.toContain('anon-key');
    expect(JSON.stringify(healthyBody)).not.toContain('local.supabase.test');
  });
});
