// ==============================================================================
// Sculra Release Gate Override API Route (POST)
// (frontend/app/api/projects/[id]/releases/[releaseId]/override/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getSupabaseUserClient } from '@/lib/supabase';
import { ReleaseGateApprovalManager } from '../../../../../../../../worker/src/release/human-approval';

const ALLOWED_OVERRIDE_DECISIONS = new Set(['PASS', 'BLOCK', 'REVIEW']);

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; releaseId: string }> }
) {
  try {
    const { id, releaseId } = await params;
    const { authContext, project } = await requireProjectPermission(
      req,
      id,
      PERMISSIONS.RELEASE_GATES_OVERRIDE
    );

    const body = await req.json().catch(() => ({}));
    const { reason, overrideDecision = 'PASS' } = body;

    if (!ALLOWED_OVERRIDE_DECISIONS.has(String(overrideDecision))) {
      return NextResponse.json(
        { success: false, error: 'Invalid overrideDecision. Must be PASS, BLOCK, or REVIEW.' },
        { status: 400 }
      );
    }

    if (!reason || typeof reason !== 'string' || reason.trim().length < 5) {
      return NextResponse.json(
        { success: false, error: 'A detailed justification reason (min 5 characters) is required for override.' },
        { status: 400 }
      );
    }

    const supabase = getSupabaseUserClient(authContext.clerkToken);
    if (!supabase) {
      return NextResponse.json({ success: false, error: 'Database service unavailable.' }, { status: 503 });
    }

    // Fetch latest gate decision for release
    const { data: decisionRow } = await supabase
      .from('release_gate_decisions')
      .select('*')
      .eq('project_id', id)
      .eq('release_id', releaseId)
      .order('evaluated_at', { ascending: false })
      .maybeSingle();

    if (!decisionRow) {
      return NextResponse.json(
        { success: false, error: 'No release gate decision found for this release.' },
        { status: 404 }
      );
    }

    const organizationId = project.organization_id ?? project.organizationId ?? null;
    const { overrideRecord, updatedDecision } = ReleaseGateApprovalManager.processOverride({
      decision: {
        id: decisionRow.id,
        releaseId: decisionRow.release_id,
        deploymentId: decisionRow.deployment_id,
        projectId: decisionRow.project_id,
        environmentId: decisionRow.environment_id,
        policyId: decisionRow.policy_id,
        policyVersion: decisionRow.policy_version,
        decision: decisionRow.decision,
        blockers: decisionRow.blockers || [],
        warnings: decisionRow.warnings || [],
        evidence: decisionRow.evidence || [],
        confidence: Number(decisionRow.confidence) || 1.0,
        evaluatedAt: decisionRow.evaluated_at,
        evaluatedBy: decisionRow.evaluated_by,
        source: decisionRow.source,
      },
      organizationId,
      actorId: authContext.userId,
      actorRole: authContext.role,
      overrideDecision,
      reason: reason.trim(),
      hasOverridePermission: true,
    });

    // Update Decision
    const { error: updateError } = await supabase
      .from('release_gate_decisions')
      .update({
        decision: updatedDecision.decision,
        evaluated_by: updatedDecision.evaluatedBy,
        evaluated_at: updatedDecision.evaluatedAt,
      })
      .eq('id', updatedDecision.id)
      .eq('project_id', id);

    if (updateError) {
      return NextResponse.json({ success: false, error: updateError.message }, { status: 400 });
    }

    return NextResponse.json({
      success: true,
      override: overrideRecord,
      decision: updatedDecision,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed overriding release gate.', 'API Release Override Error');
  }
}
