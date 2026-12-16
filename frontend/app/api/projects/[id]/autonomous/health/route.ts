// ==============================================================================
// Sculra Project Autonomous Telemetry & Health API (GET)
// (frontend/app/api/projects/[id]/autonomous/health/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getProjectAutonomousHealth } from '@/services/db';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { authContext } = await requireProjectPermission(req, id, PERMISSIONS.OBSERVABILITY_READ);

    const health = await getProjectAutonomousHealth(authContext.clerkToken, id);

    return NextResponse.json({
      success: true,
      projectId: id,
      health,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching autonomous health.', 'API Project Autonomous Health GET Error');
  }
}
