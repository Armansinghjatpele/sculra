// ==============================================================================
// Sculra Deployment Gate API Route (GET)
// (frontend/app/api/projects/[id]/deployments/[deploymentId]/gate/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getSupabaseUserClient } from '@/lib/supabase';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; deploymentId: string }> }
) {
  try {
    const { id, deploymentId } = await params;
    const { authContext } = await requireProjectPermission(req, id, PERMISSIONS.DEPLOYMENTS_READ);

    const supabase = getSupabaseUserClient(authContext.clerkToken);
    if (!supabase) {
      return NextResponse.json({ success: false, error: 'Database service unavailable.' }, { status: 503 });
    }

    // 1. Fetch deployment record or snapshot
    const { data: snapshot } = await supabase
      .from('deployment_snapshots')
      .select('*')
      .eq('project_id', id)
      .eq('deployment_id', deploymentId)
      .maybeSingle();

    // 2. Fetch latest gate decision for deployment
    const { data: decision } = await supabase
      .from('release_gate_decisions')
      .select('*')
      .eq('project_id', id)
      .eq('deployment_id', deploymentId)
      .order('evaluated_at', { ascending: false })
      .maybeSingle();

    // 3. Fetch QA trigger decision
    const { data: triggerDecision } = await supabase
      .from('qa_trigger_decisions')
      .select('*')
      .eq('project_id', id)
      .eq('deployment_id', deploymentId)
      .maybeSingle();

    return NextResponse.json({
      success: true,
      projectId: id,
      deploymentId,
      snapshot: snapshot || null,
      decision: decision || null,
      triggerDecision: triggerDecision || null,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching deployment gate.', 'API Deployment Gate GET Error');
  }
}
