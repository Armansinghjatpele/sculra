// ==============================================================================
// Sculra Issue Autonomous Timeline API (GET)
// (frontend/app/api/issues/[id]/timeline/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getSupabaseUserClient } from '@/lib/supabase';
import { getEntityAutonomousTimeline } from '@/services/db';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.ISSUES_READ);

    const { id } = await params;
    const supabase = getSupabaseUserClient(authContext.clerkToken);
    if (supabase) {
      const { data: issueRow } = await supabase
        .from('issues')
        .select('id, project_id')
        .eq('id', id)
        .maybeSingle();

      if (!issueRow?.project_id) {
        return NextResponse.json(
          { success: false, error: 'Issue not found or access denied.' },
          { status: 404 }
        );
      }
      await requireProjectPermission(req, issueRow.project_id, PERMISSIONS.ISSUES_READ);
    }

    const timeline = await getEntityAutonomousTimeline(authContext.clerkToken, 'issue', id);

    return NextResponse.json({
      success: true,
      issueId: id,
      count: timeline.length,
      timeline,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching issue timeline.', 'API Issues/[id]/timeline GET Error');
  }
}
