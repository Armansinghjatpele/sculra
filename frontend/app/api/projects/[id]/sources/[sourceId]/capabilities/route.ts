// ==============================================================================
// Sculra Project Source Capabilities API (GET)
// (frontend/app/api/projects/[id]/sources/[sourceId]/capabilities/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getProjectSource } from '@/services/db';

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

    return NextResponse.json({
      success: true,
      sourceId,
      sourceType: source.type,
      capabilities: source.capabilities,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching source capabilities.', 'API Source Capabilities GET Error');
  }
}
