// ==============================================================================
// Sculra Project Source Snapshots API (GET)
// (frontend/app/api/projects/[id]/sources/[sourceId]/snapshots/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getProjectSource, getProjectSourceSnapshots } from '@/services/db';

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

    const snapshots = await getProjectSourceSnapshots(authContext.clerkToken, sourceId);

    return NextResponse.json({
      success: true,
      sourceId,
      snapshots,
      count: snapshots.length,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching source snapshots.', 'API Source Snapshots GET Error');
  }
}
