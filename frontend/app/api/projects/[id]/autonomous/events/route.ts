// ==============================================================================
// Sculra Project Autonomous Events Stream API (GET)
// (frontend/app/api/projects/[id]/autonomous/events/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getProjectAutonomousEvents } from '@/services/db';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { authContext } = await requireProjectPermission(req, id, PERMISSIONS.OBSERVABILITY_READ);

    const { searchParams } = new URL(req.url);
    const limit = Math.min(
      Math.max(parseInt(searchParams.get('limit') || '50', 10), 1),
      200
    );

    const events = await getProjectAutonomousEvents(authContext.clerkToken, id, limit);

    return NextResponse.json({
      success: true,
      projectId: id,
      count: events.length,
      events,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching autonomous events.', 'API Project Autonomous Events GET Error');
  }
}
