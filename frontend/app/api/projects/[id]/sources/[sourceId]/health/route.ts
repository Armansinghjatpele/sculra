// ==============================================================================
// Sculra Project Source Health API (GET / POST)
// (frontend/app/api/projects/[id]/sources/[sourceId]/health/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import {
  getProjectSource,
  getProjectSourceHealth,
  validateProjectSource,
} from '@/services/db';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; sourceId: string }> }
) {
  try {
    const { id, sourceId } = await params;
    const { authContext } = await requireProjectPermission(req, id, PERMISSIONS.SOURCES_READ);

    const source = await getProjectSource(authContext.clerkToken, sourceId);
    if (!source || source.projectId !== id) {
      return NextResponse.json(
        { success: false, error: 'Source not found.' },
        { status: 404 }
      );
    }

    const healthHistory = await getProjectSourceHealth(authContext.clerkToken, sourceId);

    return NextResponse.json({
      success: true,
      sourceId,
      healthHistory,
      latest: healthHistory[0] || null,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching health history.', 'API Source Health GET Error');
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; sourceId: string }> }
) {
  try {
    const { id, sourceId } = await params;
    const { authContext } = await requireProjectPermission(req, id, PERMISSIONS.SOURCES_VALIDATE);

    const source = await getProjectSource(authContext.clerkToken, sourceId);
    if (!source || source.projectId !== id) {
      return NextResponse.json(
        { success: false, error: 'Source not found.' },
        { status: 404 }
      );
    }

    // Trigger fresh check
    const validation = await validateProjectSource(
      authContext.clerkToken,
      source.type,
      source.locator,
      source.configuration
    );

    const newObservation = {
      id: `hobs-${Date.now()}`,
      projectSourceId: sourceId,
      status: validation.health,
      latencyMs: validation.latencyMs,
      metadata: {
        warningsCount: validation.warnings.length,
        errorsCount: validation.errors.length,
      },
      observedAt: new Date().toISOString(),
    };

    return NextResponse.json({
      success: true,
      observation: newObservation,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed executing health check.', 'API Source Health POST Error');
  }
}
