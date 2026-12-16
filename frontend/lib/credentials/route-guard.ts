// ==============================================================================
// Shared Tenant & Project Scope Verification for Credential API Routes
// (frontend/lib/credentials/route-guard.ts)
// ==============================================================================

import {
  AuthContext,
  requireOrganizationMembership,
  requireProjectAccess,
  ResourceAccessDeniedError,
} from '@/lib/authz';
import { getCredentialRecord } from '@/services/db';
import type { CredentialRecord } from '@/lib/demoData';

export class CredentialCrossTenantError extends Error {
  public readonly statusCode = 403;

  constructor(message = 'Access denied: credential belongs to a different organization.') {
    super(message);
    this.name = 'CredentialCrossTenantError';
  }
}

/**
 * Verifies that an active organization member may target a specific credential ID,
 * validating both active workspace UUID equality and linked project ownership.
 */
export async function requireScopedCredentialAccess(
  authContext: AuthContext,
  credentialId: string
): Promise<CredentialRecord> {
  requireOrganizationMembership(authContext);

  const credential = await getCredentialRecord(authContext.clerkToken, credentialId);
  if (!credential) {
    throw new ResourceAccessDeniedError('Credential', credentialId);
  }

  if (!credential.organizationId || credential.organizationId !== authContext.internalOrgId) {
    throw new CredentialCrossTenantError();
  }

  if (credential.projectId) {
    await requireProjectAccess(authContext, credential.projectId);
  }

  return credential;
}
