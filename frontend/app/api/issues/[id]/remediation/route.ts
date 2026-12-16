// ==============================================================================
// Sculra Issue Remediation & Root Cause Diagnosis API Route
// (frontend/app/api/issues/[id]/remediation/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getSupabaseUserClient } from '@/lib/supabase';
import { getIssueRemediationAnalysis } from '@/services/db';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.ISSUES_READ);

    const { id: issueId } = await params;
    const supabase = getSupabaseUserClient(authContext.clerkToken);
    if (supabase) {
      const { data: issueRow } = await supabase
        .from('issues')
        .select('id, project_id')
        .eq('id', issueId)
        .maybeSingle();

      if (!issueRow?.project_id) {
        return NextResponse.json(
          { success: false, error: 'Issue not found or access denied.' },
          { status: 404 }
        );
      }
      await requireProjectPermission(req, issueRow.project_id, PERMISSIONS.ISSUES_READ);
    }

    const remediation = await getIssueRemediationAnalysis(authContext.clerkToken, issueId);

    return NextResponse.json({
      success: true,
      remediation,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed to retrieve remediation analysis', 'API Issues/[id]/remediation GET Error');
  }
}
