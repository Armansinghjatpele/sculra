// ==============================================================================
// Sculra Cancel Fix Remediation API Route
// (frontend/app/api/fixes/[id]/cancel/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { cancelFixRemediation, getFixRemediation } from '@/services/db';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.FIX_AGENT_APPLY);

    const { id } = await params;
    const existing = await getFixRemediation(authContext.clerkToken, id);
    if (!existing) {
      return NextResponse.json(
        { success: false, error: 'Failed to cancel remediation or record not found.' },
        { status: 404 }
      );
    }

    await requireProjectPermission(req, existing.remediation.projectId, PERMISSIONS.FIX_AGENT_APPLY);

    const cancelled = await cancelFixRemediation(authContext.clerkToken, id);

    if (!cancelled) {
      return NextResponse.json(
        { success: false, error: 'Failed to cancel remediation or record not found.' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      remediation: cancelled,
      message: 'Fix remediation cancelled successfully.',
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed cancelling remediation.', 'API Fix Cancel Error');
  }
}
