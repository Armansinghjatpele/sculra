// ==============================================================================
// Sculra Fix Remediation Detail API Route
// (frontend/app/api/fixes/[id]/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getFixRemediation } from '@/services/db';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.FIX_AGENT_READ);

    const { id } = await params;
    const result = await getFixRemediation(authContext.clerkToken, id);

    if (!result) {
      return NextResponse.json(
        { success: false, error: 'Fix remediation record not found.' },
        { status: 404 }
      );
    }

    await requireProjectPermission(req, result.remediation.projectId, PERMISSIONS.FIX_AGENT_READ);

    return NextResponse.json({
      success: true,
      remediation: result.remediation,
      evidence: result.evidence,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching fix remediation.', 'API Fix Detail GET Error');
  }
}
