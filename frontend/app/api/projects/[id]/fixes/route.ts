// ==============================================================================
// Sculra Project Fix Agent Remediations & Policy API Route
// (frontend/app/api/projects/[id]/fixes/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import {
  getProjectFixPolicy,
  updateProjectFixPolicy,
  getProjectFixRemediations,
  createFixRemediation,
} from '@/services/db';
import { FixAgentMode } from '@/lib/demoData';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { authContext, project } = await requireProjectPermission(
      req,
      id,
      PERMISSIONS.FIX_AGENT_READ
    );

    const [policy, remediations] = await Promise.all([
      getProjectFixPolicy(authContext.clerkToken, id),
      getProjectFixRemediations(authContext.clerkToken, id, 30),
    ]);

    return NextResponse.json({
      success: true,
      project,
      policy,
      remediations,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching fix agent records.', 'API Project Fixes GET Error');
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { authContext } = await requireProjectPermission(
      req,
      id,
      PERMISSIONS.REMEDIATION_REQUEST
    );

    const body = await req.json().catch(() => ({}));
    const { issueId, remediationAnalysisId } = body;
    const mode: FixAgentMode = body.mode || 'PLAN_ONLY';

    if (mode !== 'PLAN_ONLY' && mode !== 'DRY_RUN') {
      requirePermission(authContext, PERMISSIONS.FIX_AGENT_APPLY);
    }

    if (!issueId) {
      return NextResponse.json(
        { success: false, error: 'issueId is required to initiate remediation.' },
        { status: 400 }
      );
    }

    const policy = await getProjectFixPolicy(authContext.clerkToken, id);
    if (policy && !policy.fixAgentEnabled && mode !== 'PLAN_ONLY') {
      return NextResponse.json(
        {
          success: false,
          error: `Fix agent is disabled for this project. Only PLAN_ONLY is permitted.`,
        },
        { status: 403 }
      );
    }

    const remediation = await createFixRemediation(authContext.clerkToken, {
      projectId: id,
      issueId,
      remediationAnalysisId,
      mode,
    });

    return NextResponse.json({
      success: true,
      remediation,
      message: `Fix remediation initiated in ${mode} mode.`,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed creating fix remediation.', 'API Project Fixes POST Error');
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { authContext } = await requireProjectPermission(
      req,
      id,
      PERMISSIONS.FIX_AGENT_CONFIGURE
    );

    const body = await req.json().catch(() => ({}));
    const updatedPolicy = await updateProjectFixPolicy(authContext.clerkToken, id, body);

    return NextResponse.json({
      success: true,
      policy: updatedPolicy,
      message: 'Project Fix Agent policy updated successfully.',
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed updating fix agent policy.', 'API Project Fixes PATCH Error');
  }
}
