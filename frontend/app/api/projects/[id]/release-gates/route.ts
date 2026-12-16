// ==============================================================================
// Sculra Project Release Gate Policies API (GET, POST)
// (frontend/app/api/projects/[id]/release-gates/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getSupabaseUserClient } from '@/lib/supabase';
import { DEFAULT_CANONICAL_GATE_RULES, DEFAULT_RELEASE_GATE_POLICY_VERSION } from '../../../../../../worker/src/release/gate-policy';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { authContext } = await requireProjectPermission(req, id, PERMISSIONS.RELEASE_GATES_READ);

    const supabase = getSupabaseUserClient(authContext.clerkToken);
    if (!supabase) {
      return NextResponse.json({ success: false, error: 'Database service unavailable.' }, { status: 503 });
    }

    // 1. Fetch active policy
    const { data: policyData } = await supabase
      .from('release_gate_policies')
      .select('*')
      .eq('project_id', id)
      .eq('is_default', true)
      .maybeSingle();

    const policy = policyData || {
      id: `default-${id}`,
      projectId: id,
      name: 'Standard Release Gate Policy',
      version: DEFAULT_RELEASE_GATE_POLICY_VERSION,
      isDefault: true,
      rules: DEFAULT_CANONICAL_GATE_RULES,
      requireApprovalOnReview: true,
      requireApprovalOnWarn: false,
    };

    // 2. Fetch latest gate decisions
    const { data: decisions } = await supabase
      .from('release_gate_decisions')
      .select('*')
      .eq('project_id', id)
      .order('evaluated_at', { ascending: false })
      .limit(10);

    return NextResponse.json({
      success: true,
      projectId: id,
      policy,
      recentDecisions: decisions || [],
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching release gates.', 'API Release Gates GET Error');
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { authContext, project } = await requireProjectPermission(
      req,
      id,
      PERMISSIONS.RELEASE_GATES_CONFIGURE
    );

    const body = await req.json();
    const { name, version, rules, requireApprovalOnReview, requireApprovalOnWarn } = body;

    const supabase = getSupabaseUserClient(authContext.clerkToken);
    if (!supabase) {
      return NextResponse.json({ success: false, error: 'Database service unavailable.' }, { status: 503 });
    }

    const organizationId = project.organization_id ?? project.organizationId ?? null;
    const payload = {
      project_id: id,
      organization_id: organizationId,
      name: name || 'Custom Release Gate Policy',
      version: version || '1.1.0',
      is_default: true,
      rules: rules || DEFAULT_CANONICAL_GATE_RULES,
      require_approval_on_review: requireApprovalOnReview ?? true,
      require_approval_on_warn: requireApprovalOnWarn ?? false,
      updated_at: new Date().toISOString(),
    };

    const { data: existing } = await supabase
      .from('release_gate_policies')
      .select('id')
      .eq('project_id', id)
      .eq('is_default', true)
      .maybeSingle();

    const mutation = existing?.id
      ? await supabase
          .from('release_gate_policies')
          .update(payload)
          .eq('id', existing.id)
          .eq('project_id', id)
          .select('*')
          .single()
      : await supabase
          .from('release_gate_policies')
          .insert(payload)
          .select('*')
          .single();

    if (mutation.error) {
      return NextResponse.json({ success: false, error: mutation.error.message }, { status: 400 });
    }

    return NextResponse.json({
      success: true,
      policy: mutation.data,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed updating release gate policy.', 'API Release Gates POST Error');
  }
}
