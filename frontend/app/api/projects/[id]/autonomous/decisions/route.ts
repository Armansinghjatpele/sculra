// ==============================================================================
// Sculra Project Autonomous Decisions API (GET)
// (frontend/app/api/projects/[id]/autonomous/decisions/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getProjectAutonomousDecisions } from '@/services/db';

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

    const decisions = await getProjectAutonomousDecisions(authContext.clerkToken, id, limit);

    return NextResponse.json({
      success: true,
      projectId: id,
      count: decisions.length,
      decisions,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching autonomous decisions.', 'API Project Autonomous Decisions GET Error');
  }
}
