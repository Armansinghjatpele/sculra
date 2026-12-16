// ==============================================================================
// Sculra Remediation Fix Autonomous Timeline API (GET)
// (frontend/app/api/fixes/[id]/timeline/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getEntityAutonomousTimeline, getFixRemediation } from '@/services/db';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.FIX_AGENT_READ);

    const { id } = await params;
    const existing = await getFixRemediation(authContext.clerkToken, id);
    if (!existing) {
      return NextResponse.json(
        { success: false, error: 'Fix remediation record not found.' },
        { status: 404 }
      );
    }

    await requireProjectPermission(req, existing.remediation.projectId, PERMISSIONS.FIX_AGENT_READ);

    const timeline = await getEntityAutonomousTimeline(authContext.clerkToken, 'remediation', id);

    return NextResponse.json({
      success: true,
      remediationId: id,
      count: timeline.length,
      timeline,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching remediation timeline.', 'API Fixes/[id]/timeline GET Error');
  }
}
