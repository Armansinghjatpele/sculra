// ==============================================================================
// Sculra Project Resource Access & IDOR Verification (frontend/lib/authz/project-access.ts)
// ==============================================================================

import { AuthContext } from './organization-access';
import { OrgAccessDeniedError, ResourceAccessDeniedError } from './authorization-errors';
import { getProject } from '../../services/db';

export interface VerifiedProjectAccess {
  project: any;
  authContext: AuthContext;
}

/**
 * Assures the target project exists and belongs to the authenticated user's active workspace scope.
 *
 * Fails closed if ownership/organization identifiers are missing or mismatched.
 * Returns ResourceAccessDeniedError (404) for tenant/project mismatches to avoid IDOR leaks.
 */
export async function requireProjectAccess(
  authContext: AuthContext,
  projectId: string
): Promise<VerifiedProjectAccess> {
  if (!projectId) {
    throw new ResourceAccessDeniedError('Project');
  }

  const project = await getProject(authContext.clerkToken, projectId);

  if (!project) {
    throw new ResourceAccessDeniedError('Project', projectId);
  }

  const projOrgId = project.organization_id ?? project.organizationId ?? null;
  const projClerkOrgId = project.clerk_organization_id ?? project.clerkOrgId ?? null;
  const projCreator = project.created_by ?? project.createdBy ?? null;

  // 1. Personal Workspace Context: only personal projects owned by the signed-in user
  if (authContext.isPersonalWorkspace || !authContext.orgId) {
    if (projOrgId !== null || projClerkOrgId !== null) {
      throw new ResourceAccessDeniedError('Project', projectId);
    }
    if (!projCreator || projCreator !== authContext.userId) {
      throw new ResourceAccessDeniedError('Project', projectId);
    }
    return { project, authContext };
  }

  // 2. Organization Workspace Context: require active membership
  if (authContext.membershipStatus !== 'ACTIVE') {
    throw new OrgAccessDeniedError(`Access blocked: Membership status is "${authContext.membershipStatus}".`);
  }

  if (projOrgId === null && projClerkOrgId === null) {
    // Personal project accessed from an organization context: only allowed if owned by current user
    if (!projCreator || projCreator !== authContext.userId) {
      throw new ResourceAccessDeniedError('Project', projectId);
    }
    return { project, authContext };
  }

  // Project belongs to an organization: enforce strict fail-closed organizational match.
  const authInternalOrg = authContext.internalOrgId ?? (authContext as any).organizationId ?? null;

  if (projClerkOrgId && projClerkOrgId !== authContext.orgId) {
    throw new ResourceAccessDeniedError('Project', projectId);
  }

  if (authInternalOrg && projOrgId && projOrgId !== authInternalOrg) {
    throw new ResourceAccessDeniedError('Project', projectId);
  }

  const verifiedClerkOrgMatch = Boolean(projClerkOrgId && projClerkOrgId === authContext.orgId);
  const verifiedInternalOrgMatch = Boolean(
    projOrgId &&
      ((authInternalOrg && projOrgId === authInternalOrg) ||
        (!authInternalOrg && projOrgId === authContext.orgId))
  );

  if (!verifiedClerkOrgMatch && !verifiedInternalOrgMatch) {
    throw new ResourceAccessDeniedError('Project', projectId);
  }

  return { project, authContext };
}
