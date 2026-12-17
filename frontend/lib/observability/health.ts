import { getSupabaseServiceClient } from '@/lib/supabase';

export type ComponentHealthState = 'ok' | 'degraded' | 'unavailable' | 'unconfigured';

export interface PlatformHealthReport {
  status: 'ok' | 'degraded' | 'unavailable';
  timestamp: string;
  checks: {
    api: 'ok';
    database: ComponentHealthState;
    worker: ComponentHealthState;
    telemetry: 'configured' | 'unconfigured';
  };
}

const HEALTH_PROBE_TIMEOUT_MS = 2500;

async function checkDatabaseConnectivity(): Promise<ComponentHealthState> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    return 'unconfigured';
  }

  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (serviceKey) {
    try {
      const supabase = getSupabaseServiceClient();
      const probePromise = supabase
        .from('organizations')
        .select('id', { count: 'exact', head: true })
        .limit(1);

      const timeoutPromise = new Promise<{ error: Error }>((resolve) =>
        setTimeout(() => resolve({ error: new Error('timeout') }), HEALTH_PROBE_TIMEOUT_MS)
      );

      const result = await Promise.race([probePromise, timeoutPromise]);
      return result?.error ? 'unavailable' : 'ok';
    } catch {
      return 'unavailable';
    }
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS);
    try {
      const res = await fetch(`${url.replace(/\/$/, '')}/rest/v1/`, {
        method: 'GET',
        headers: { apikey: anonKey },
        cache: 'no-store',
        signal: controller.signal,
      });
      return res.ok ? 'ok' : 'unavailable';
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return 'unavailable';
  }
}

async function checkWorkerConnectivity(): Promise<ComponentHealthState> {
  const rawWorkerUrl =
    process.env.SCULRA_WORKER_HEALTH_URL ||
    process.env.WORKER_HEALTH_URL ||
    process.env.SCULRA_WORKER_URL;

  if (!rawWorkerUrl || !rawWorkerUrl.trim()) {
    return 'unconfigured';
  }

  let readyUrl: string;
  try {
    const parsed = new URL(rawWorkerUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return 'unconfigured';
    }
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/ready';
    }
    readyUrl = parsed.toString();
  } catch {
    return 'unconfigured';
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS);
    try {
      const res = await fetch(readyUrl, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      });
      return res.ok ? 'ok' : 'unavailable';
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return 'unavailable';
  }
}

export async function getPlatformHealthStatus(): Promise<PlatformHealthReport> {
  const [database, worker] = await Promise.all([
    checkDatabaseConnectivity(),
    checkWorkerConnectivity(),
  ]);

  const telemetry: 'configured' | 'unconfigured' =
    process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN ? 'configured' : 'unconfigured';

  const status: 'ok' | 'degraded' | 'unavailable' =
    database !== 'ok' ? 'unavailable' : worker === 'unavailable' ? 'degraded' : 'ok';

  return {
    status,
    timestamp: new Date().toISOString(),
    checks: {
      api: 'ok',
      database,
      worker,
      telemetry,
    },
  };
}
