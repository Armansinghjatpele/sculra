// ==============================================================================
// Sculra Release Gate Evaluation API Route
// (frontend/app/api/projects/[id]/release-gates/evaluate/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getSupabaseUserClient } from '@/lib/supabase';
import { ReleaseGatePolicyEvaluator } from '../../../../../../../worker/src/release/gate-policy';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { authContext, project } = await requireProjectPermission(
      req,
      id,
      PERMISSIONS.RELEASE_GATES_EVALUATE
    );

    const body = await req.json().catch(() => ({}));
    const { releaseId, deploymentId, environmentId } = body;

    const supabase = getSupabaseUserClient(authContext.clerkToken);
    if (!supabase) {
      return NextResponse.json({ success: false, error: 'Database service unavailable.' }, { status: 503 });
    }

    const organizationId = project.organization_id ?? project.organizationId ?? null;

    // 1. Fetch active policy
    const { data: policyRow } = await supabase
      .from('release_gate_policies')
      .select('*')
      .eq('project_id', id)
      .eq('is_default', true)
      .maybeSingle();

    // 2. Fetch latest test runs and open issues for project
    const { data: testRuns } = await supabase
      .from('test_runs')
      .select('*')
      .eq('project_id', id)
      .order('created_at', { ascending: false })
      .limit(5);

    const { data: issues } = await supabase
      .from('issues')
      .select('*')
      .eq('project_id', id)
      .neq('status', 'resolved')
      .neq('status', 'ignored')
      .limit(50);

    const hasEvidence = Boolean(testRuns && testRuns.length > 0);

    // 3. Compute readiness scores deterministically
    const latestRun = testRuns && testRuns.length > 0 ? testRuns[0] : null;
    let categoryScores: any = undefined;
    let overallScore: number | undefined = undefined;

    if (latestRun) {
      categoryScores = latestRun.category_scores || undefined;
      overallScore = typeof latestRun.overall_score === 'number' ? latestRun.overall_score : undefined;
    }

    // 4. Deterministic Gate Evaluation (Factual evidence only)
    const decision = ReleaseGatePolicyEvaluator.evaluate({
      projectId: id,
      organizationId,
      policy: policyRow || undefined,
      releaseId: releaseId || null,
      deploymentId: deploymentId || null,
      environmentId: environmentId || null,
      categoryScores,
      overallReadinessScore: overallScore,
      openIssues: issues || [],
      regressions: [],
      hasMeasuredEvidence: hasEvidence,
      evaluatedBy: `user:${authContext.userId}`,
      source: 'USER_ON_DEMAND_EVALUATION',
    });

    // 5. Persist Decision (org-scoped RLS enforced; check errors explicitly)
    if (organizationId) {
      const { error: insertError } = await supabase.from('release_gate_decisions').insert({
        id: decision.id,
        project_id: id,
        organization_id: organizationId,
        release_id: decision.releaseId,
        deployment_id: decision.deploymentId,
        environment_id: decision.environmentId,
        policy_id: policyRow?.id || null,
        policy_version: decision.policyVersion,
        decision: decision.decision,
        blockers: decision.blockers,
        warnings: decision.warnings,
        evidence: decision.evidence,
        confidence: decision.confidence,
        evaluated_by: decision.evaluatedBy,
        source: decision.source,
        evaluated_at: decision.evaluatedAt,
      });

      if (insertError) {
        return NextResponse.json({ success: false, error: insertError.message }, { status: 400 });
      }
    }

    return NextResponse.json({
      success: true,
      decision,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed evaluating release gate.', 'API Release Gates Evaluate Error');
  }
}
