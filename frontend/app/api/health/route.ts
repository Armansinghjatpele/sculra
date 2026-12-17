import { NextResponse } from 'next/server';
import { getPlatformHealthStatus } from '@/lib/observability/health';

export const dynamic = 'force-dynamic';

export async function GET() {
  const health = await getPlatformHealthStatus();
  const statusCode = health.checks.database === 'ok' ? 200 : 503;

  return NextResponse.json(health, {
    status: statusCode,
    headers: {
      'Cache-Control': 'no-store',
    },
  });
}
