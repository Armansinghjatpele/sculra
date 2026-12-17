import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import {
  executeProjectDeletion,
  getRequiredServiceClientOrThrow,
} from '@/lib/lifecycle/deletion';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const { project } = await requireProjectPermission(req, id, PERMISSIONS.PROJECTS_READ);

    return NextResponse.json({
      success: true,
      project,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed loading project.', 'API Projects/[id] GET Error');
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: projectId } = await context.params;
    if (!projectId) {
      return NextResponse.json(
        { success: false, error: 'Missing required parameter "id".' },
        { status: 400 }
      );
    }

    const { authContext, project } = await requireProjectPermission(
      req,
      projectId,
      PERMISSIONS.PROJECTS_DELETE
    );

    const body = await req.json().catch(() => ({}));
    const confirmed =
      body?.confirmProjectId === projectId ||
      (typeof body?.confirmName === 'string' &&
        project?.name &&
        body.confirmName === project.name) ||
      body?.confirmText === 'DELETE';

    if (!confirmed) {
      return NextResponse.json(
        {
          success: false,
          code: 'CONFIRMATION_REQUIRED',
          error:
            'Explicit confirmation required: supply confirmProjectId, confirmName, or confirmText: "DELETE".',
        },
        { status: 400 }
      );
    }

    const service = getRequiredServiceClientOrThrow();
    const projectOrgId = project?.organization_id ?? project?.organizationId ?? null;

    const result = await executeProjectDeletion({
      service,
      actorUserId: authContext.userId,
      projectId,
      organizationId: projectOrgId,
    });

    return NextResponse.json({
      success: true,
      ...result,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed deleting project.', 'API Projects/[id] DELETE Error');
  }
}
