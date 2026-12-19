import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getTestRun, getTestEvidenceById } from '@/services/db';
import {
  createSignedEvidenceDownloadUrl,
  EVIDENCE_SIGNED_URL_TTL_SECONDS,
} from '@/lib/storage/evidence';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string; evidenceId: string }> }
) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.TESTS_READ);

    const { id: testRunId, evidenceId } = await context.params;
    if (!testRunId || !evidenceId) {
      return NextResponse.json(
        { success: false, error: 'Missing testRunId or evidenceId' },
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
      runId: testRunId,
    };

    const evidence = await getTestEvidenceById(authContext.clerkToken, evidenceId, testRunId);
    if (!evidence || evidence.projectId !== projectOwnership.id || (evidence.testRunId && evidence.testRunId !== testRunId)) {
      return NextResponse.json(
        { success: false, error: 'Evidence artifact not found or access denied.' },
        { status: evidence && (evidence.projectId !== projectOwnership.id || evidence.testRunId !== testRunId) ? 403 : 404 }
      );
    }

    const minted = await createSignedEvidenceDownloadUrl(
      authContext.clerkToken,
      evidence,
      projectOwnership,
      EVIDENCE_SIGNED_URL_TTL_SECONDS
    );

    if (!minted.signedUrl) {
      const status =
        minted.reason === 'EVIDENCE_PROJECT_MISMATCH' ||
        minted.reason === 'INVALID_OR_UNOWNED_STORAGE_PATH'
          ? 403
          : 404;
      return NextResponse.json(
        {
          success: false,
          error: 'Evidence artifact is unavailable or failed ownership verification.',
          code: minted.reason || 'EVIDENCE_UNAVAILABLE',
        },
        { status }
      );
    }

    return NextResponse.json({
      success: true,
      signedUrl: minted.signedUrl,
      expiresInSeconds: EVIDENCE_SIGNED_URL_TTL_SECONDS,
    });
  } catch (err) {
    return toAuthErrorResponse(
      err,
      'Failed signing test evidence download URL.',
      'API Test-Runs/[id]/evidence/[evidenceId] GET Error'
    );
  }
}
