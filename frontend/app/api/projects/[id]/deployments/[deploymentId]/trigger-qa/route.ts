// ==============================================================================
// Sculra Deployment Trigger QA API Route (POST)
// (frontend/app/api/projects/[id]/deployments/[deploymentId]/trigger-qa/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getSupabaseUserClient } from '@/lib/supabase';
import { buildDeploymentEvent } from '../../../../../../../../worker/src/release/deployment-event';
import { CDOrchestrator } from '../../../../../../../../worker/src/release/cd-orchestrator';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; deploymentId: string }> }
) {
  try {
    const { id, deploymentId } = await params;
    const { authContext, project } = await requireProjectPermission(req, id, PERMISSIONS.TESTS_RUN);

    const supabase = getSupabaseUserClient(authContext.clerkToken);
    if (!supabase) {
      return NextResponse.json({ success: false, error: 'Database service unavailable.' }, { status: 503 });
    }

    // Fetch deployment record under user RLS
    const { data: deployment } = await supabase
      .from('deployments')
      .select('*, project_environments(*)')
      .eq('project_id', id)
      .eq('id', deploymentId)
      .maybeSingle();

    if (!deployment) {
      return NextResponse.json({ success: false, error: 'Deployment record not found.' }, { status: 404 });
    }

    const mappedStatus =
      deployment.status === 'SUCCEEDED' || deployment.status === 'READY'
        ? 'READY'
        : deployment.status === 'RUNNING'
        ? 'DEPLOYING'
        : deployment.status === 'FAILED'
        ? 'FAILED'
        : 'RECEIVED';

    const organizationId = project.organization_id ?? project.organizationId ?? null;
    const event = buildDeploymentEvent({
      projectId: id,
      orgId: organizationId,
      provider: deployment.provider || 'GENERIC',
      deploymentId: deployment.id,
      environmentId: deployment.environment_id,
      environmentName: deployment.project_environments?.name || null,
      environmentType: deployment.project_environments?.type || null,
      deploymentStatus: mappedStatus,
      commitSha: deployment.commit_sha,
      branch: deployment.branch,
      deploymentUrl: deployment.deployment_url,
      source: 'MANUAL',
    });

    const result = await CDOrchestrator.orchestrate({
      event,
      supabaseClient: supabase,
    });

    return NextResponse.json({
      success: true,
      eligibility: result.eligibility,
      campaignDecision: result.campaignDecision,
      gateDecision: result.gateDecision,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed triggering deployment QA.', 'API Deployment Trigger QA Error');
  }
}
