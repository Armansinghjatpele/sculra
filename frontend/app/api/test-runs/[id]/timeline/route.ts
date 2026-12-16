// ==============================================================================
// Sculra Test Run Autonomous Timeline API (GET)
// (frontend/app/api/test-runs/[id]/timeline/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getEntityAutonomousTimeline, getTestRun } from '@/services/db';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.TESTS_READ);

    const { id } = await params;
    const testRun = await getTestRun(authContext.clerkToken, id);
    if (!testRun) {
      return NextResponse.json(
        { success: false, error: 'Test run not found or access denied.' },
        { status: 404 }
      );
    }

    await requireProjectPermission(req, testRun.projectId, PERMISSIONS.TESTS_READ);

    const timeline = await getEntityAutonomousTimeline(authContext.clerkToken, 'testRun', id);

    return NextResponse.json({
      success: true,
      testRunId: id,
      count: timeline.length,
      timeline,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching test run timeline.', 'API Test-Runs/[id]/timeline GET Error');
  }
}
