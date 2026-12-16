import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getTestRun, cancelTestRun } from '@/services/db';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.TESTS_CANCEL);

    const resolvedParams = await params;
    const testRunId = resolvedParams.id;

    if (!testRunId) {
      return NextResponse.json(
        { success: false, error: 'Missing test run ID' },
        { status: 400 }
      );
    }

    // Verify test run exists and user has project-level cancel permission
    const testRun = await getTestRun(authContext.clerkToken, testRunId);
    if (!testRun) {
      return NextResponse.json(
        { success: false, error: 'Test run not found or access denied in this workspace scope.' },
        { status: 404 }
      );
    }

    await requireProjectPermission(req, testRun.projectId, PERMISSIONS.TESTS_CANCEL);

    if (testRun.status === 'passed' || testRun.status === 'failed' || testRun.status === 'cancelled') {
      return NextResponse.json(
        { success: false, error: `Cannot cancel test run with final status "${testRun.status}".` },
        { status: 400 }
      );
    }

    await cancelTestRun(authContext.clerkToken, testRunId);

    return NextResponse.json({
      success: true,
      message: 'Test run cancelled successfully.',
    });

  } catch (err) {
    return toAuthErrorResponse(err, 'Internal error cancelling test run', 'API /api/test-runs/[id]/cancel Exception');
  }
}
