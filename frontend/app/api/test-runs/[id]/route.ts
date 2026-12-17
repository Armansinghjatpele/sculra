import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getTestRun, getTestEvidence, getTestRunIssues, getTestRunHistorySignals } from '@/services/db';
import { attachSignedEvidenceUrls } from '@/lib/storage/evidence';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.TESTS_READ);

    const resolvedParams = await params;
    const testRunId = resolvedParams.id;

    if (!testRunId) {
      return NextResponse.json(
        { success: false, error: 'Missing test run ID' },
        { status: 400 }
      );
    }

    const testRun = await getTestRun(authContext.clerkToken, testRunId);
    if (!testRun) {
      return NextResponse.json(
        { success: false, error: 'Test run not found or access denied in this workspace scope.' },
        { status: 404 }
      );
    }

    const access = await requireProjectPermission(req, testRun.projectId, PERMISSIONS.TESTS_READ);
    const projectOwnership = {
      id: access?.project?.id || testRun.projectId,
      organizationId:
        access?.project?.organization_id ??
        access?.project?.organizationId ??
        (testRun as any).organizationId ??
        null,
    };

    const [rawEvidence, issues, signals] = await Promise.all([
      getTestEvidence(authContext.clerkToken, testRunId),
      getTestRunIssues(authContext.clerkToken, testRunId),
      getTestRunHistorySignals(authContext.clerkToken, testRunId),
    ]);

    const evidence = await attachSignedEvidenceUrls(
      authContext.clerkToken,
      rawEvidence,
      projectOwnership
    );

    return NextResponse.json({
      success: true,
      testRun,
      evidence,
      issues,
      signals: signals || [],
    });

  } catch (err) {
    return toAuthErrorResponse(err, 'Internal error retrieving test run', 'API /api/test-runs/[id] Exception');
  }
}
