// ==============================================================================
// Sculra Project Human Approvals API (GET, POST)
// (frontend/app/api/projects/[id]/autonomous/approvals/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getProjectHumanApprovals } from '@/services/db';
import { getSupabaseUserClient } from '@/lib/supabase';

const ALLOWED_ACTION_TYPES = new Set([
  'APPLY_REMEDIATION',
  'CREATE_PR',
  'ENABLE_FIX_AGENT',
  'SECURITY_SENSITIVE_FIX',
  'AUTH_SENSITIVE_FIX',
  'DATABASE_MODIFICATION',
  'RELEASE_GATE_OVERRIDE',
]);

const ALLOWED_RISK_LEVELS = new Set(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']);

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { authContext } = await requireProjectPermission(req, id, PERMISSIONS.APPROVALS_READ);

    const { searchParams } = new URL(req.url);
    const status = searchParams.get('status') || undefined;

    const approvals = await getProjectHumanApprovals(authContext.clerkToken, id, status);

    return NextResponse.json({
      success: true,
      projectId: id,
      count: approvals.length,
      approvals,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching human approvals.', 'API Project Human Approvals GET Error');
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
      PERMISSIONS.REMEDIATION_REQUEST
    );

    const body = await req.json().catch(() => ({}));
    const {
      remediationId,
      sourceSha,
      fixPlanVersion = 1,
      actionType = 'APPLY_REMEDIATION',
      riskLevel = 'HIGH',
      reason = 'Human approval required before applying remediation.',
      filesAffected = [],
      diffPreview,
      verificationPassed,
      securityChecksPassed,
    } = body;

    if (!remediationId || typeof remediationId !== 'string') {
      return NextResponse.json(
        { success: false, error: 'Missing required field: remediationId' },
        { status: 400 }
      );
    }

    if (!ALLOWED_ACTION_TYPES.has(String(actionType))) {
      return NextResponse.json(
        { success: false, error: 'Invalid approval actionType.' },
        { status: 400 }
      );
    }

    if (!ALLOWED_RISK_LEVELS.has(String(riskLevel))) {
      return NextResponse.json(
        { success: false, error: 'Invalid riskLevel.' },
        { status: 400 }
      );
    }

    const supabase = getSupabaseUserClient(authContext.clerkToken);
    if (!supabase) {
      return NextResponse.json(
        { success: false, error: 'Database service unavailable.' },
        { status: 503 }
      );
    }

    // Verify the referenced remediation exists within this exact project and read authoritative server verification state
    const { data: remediation, error: remError } = await supabase
      .from('fix_remediations')
      .select('id, project_id, organization_id, issue_id, source_commit_sha, status, baseline_status, verification_status, changed_files')
      .eq('id', remediationId)
      .eq('project_id', id)
      .maybeSingle();

    if (remError || !remediation) {
      return NextResponse.json(
        { success: false, error: 'Referenced remediation record not found in this project.' },
        { status: 404 }
      );
    }

    const serverVerified = remediation.verification_status === 'VERIFIED_FIXED';
    const serverSecurityValid = !['FAILED', 'BLOCKED', 'CANCELLED', 'ROLLED_BACK'].includes(
      remediation.status
    );

    // Reject forged client claims that contradict authoritative server state
    if (verificationPassed === true && !serverVerified) {
      return NextResponse.json(
        {
          success: false,
          error: `Rejected forged verificationPassed attestation: remediation verification_status is '${remediation.verification_status ?? 'UNVERIFIED'}'.`,
        },
        { status: 400 }
      );
    }

    if (securityChecksPassed === true && !serverSecurityValid) {
      return NextResponse.json(
        {
          success: false,
          error: `Rejected forged securityChecksPassed attestation: remediation status is '${remediation.status}'.`,
        },
        { status: 400 }
      );
    }

    const effectiveSourceSha = remediation.source_commit_sha || sourceSha;
    if (!effectiveSourceSha || typeof effectiveSourceSha !== 'string') {
      return NextResponse.json(
        { success: false, error: 'Missing required field: sourceSha' },
        { status: 400 }
      );
    }

    const organizationId = project.organization_id ?? project.organizationId ?? null;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();

    const { data, error } = await supabase
      .from('human_approvals')
      .insert({
        organization_id: organizationId,
        project_id: id,
        remediation_id: remediationId,
        action_type: actionType,
        status: 'APPROVAL_REQUIRED',
        source_sha: effectiveSourceSha,
        fix_plan_version: Number(fixPlanVersion) || 1,
        files_affected: Array.isArray(filesAffected)
          ? filesAffected
          : Array.isArray(remediation.changed_files)
          ? remediation.changed_files
          : [],
        diff_preview: typeof diffPreview === 'string' ? diffPreview : null,
        risk_level: riskLevel,
        reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'Human approval required.',
        requested_by: authContext.userId,
        policy_context: {
          verificationPassed: serverVerified,
          securityChecksPassed: serverSecurityValid,
          verificationStatus: remediation.verification_status,
          baselineStatus: remediation.baseline_status,
          remediationStatus: remediation.status,
          issueId: remediation.issue_id,
        },
        expires_at: expiresAt,
      })
      .select()
      .maybeSingle();

    if (error || !data) {
      console.error('[API Project Human Approvals POST Error]:', error);
      return NextResponse.json(
        { success: false, error: error?.message || 'Failed creating human approval request.' },
        { status: 400 }
      );
    }

    return NextResponse.json({
      success: true,
      approval: data,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed creating human approval request.', 'API Project Human Approvals POST Error');
  }
}
