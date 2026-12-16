// ==============================================================================
// Sculra Release Gate Human Approval API Route (POST)
// (frontend/app/api/projects/[id]/releases/[releaseId]/approve/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getSupabaseUserClient } from '@/lib/supabase';
import { ReleaseGateApprovalManager } from '../../../../../../../../worker/src/release/human-approval';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; releaseId: string }> }
) {
  try {
    const { id, releaseId } = await params;
    const { authContext } = await requireProjectPermission(
      req,
      id,
      PERMISSIONS.RELEASE_GATES_APPROVE
    );

    const body = await req.json().catch(() => ({}));
    const { reason = 'Approved release for deployment promotion.', approvalId } = body;

    const supabase = getSupabaseUserClient(authContext.clerkToken);
    if (!supabase) {
      return NextResponse.json({ success: false, error: 'Database service unavailable.' }, { status: 503 });
    }

    // 1. Fetch latest pending approval for release
    let query = supabase
      .from('release_gate_approvals')
      .select('*')
      .eq('project_id', id)
      .eq('release_id', releaseId)
      .eq('status', 'PENDING');

    if (approvalId) {
      query = query.eq('id', approvalId);
    }

    const { data: approvalRow } = await query.order('requested_at', { ascending: false }).maybeSingle();

    if (!approvalRow) {
      return NextResponse.json(
        { success: false, error: 'No pending approval request found for this release.' },
        { status: 404 }
      );
    }

    // 2. Fetch corresponding decision scoped strictly to this project & release
    const { data: decisionRow } = await supabase
      .from('release_gate_decisions')
      .select('*')
      .eq('id', approvalRow.decision_id)
      .eq('project_id', id)
      .maybeSingle();

    if (!decisionRow || (decisionRow.release_id && decisionRow.release_id !== releaseId)) {
      return NextResponse.json(
        { success: false, error: 'Corresponding release gate decision record not found.' },
        { status: 404 }
      );
    }

    // 3. Process Approval using DB-verified RBAC role
    const { updatedApproval, updatedDecision } = ReleaseGateApprovalManager.processApproval({
      approval: {
        id: approvalRow.id,
        decisionId: approvalRow.decision_id,
        releaseId: approvalRow.release_id,
        deploymentId: approvalRow.deployment_id,
        projectId: approvalRow.project_id,
        organizationId: approvalRow.organization_id,
        status: approvalRow.status,
        requesterId: approvalRow.requester_id,
        approverId: approvalRow.approver_id,
        reason: approvalRow.reason,
        requestedAt: approvalRow.requested_at,
        decidedAt: approvalRow.decided_at,
        expiresAt: approvalRow.expires_at,
      },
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
      approverId: authContext.userId,
      approverRole: authContext.role,
      outcome: 'APPROVED',
      reason,
    });

    // 4. Atomically update PENDING approval record first to prevent concurrent double-approval
    const { data: updatedApprovalRow, error: approvalUpdateError } = await supabase
      .from('release_gate_approvals')
      .update({
        status: updatedApproval.status,
        approver_id: updatedApproval.approverId,
        reason: updatedApproval.reason,
        decided_at: updatedApproval.decidedAt,
      })
      .eq('id', updatedApproval.id)
      .eq('project_id', id)
      .eq('status', 'PENDING')
      .select('id')
      .maybeSingle();

    if (approvalUpdateError) {
      return NextResponse.json({ success: false, error: approvalUpdateError.message }, { status: 400 });
    }
    if (!updatedApprovalRow) {
      return NextResponse.json(
        { success: false, error: 'Approval request was already finalized.' },
        { status: 409 }
      );
    }

    const { error: decisionUpdateError } = await supabase
      .from('release_gate_decisions')
      .update({
        decision: updatedDecision.decision,
        evaluated_by: updatedDecision.evaluatedBy,
        evaluated_at: updatedDecision.evaluatedAt,
      })
      .eq('id', updatedDecision.id)
      .eq('project_id', id);

    if (decisionUpdateError) {
      return NextResponse.json({ success: false, error: decisionUpdateError.message }, { status: 400 });
    }

    return NextResponse.json({
      success: true,
      approval: updatedApproval,
      decision: updatedDecision,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed approving release gate.', 'API Release Approve Error');
  }
}
