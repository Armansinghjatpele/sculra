// ==============================================================================
// Sculra Organization Context & Identity Extraction (frontend/lib/authz/organization-access.ts)
// ==============================================================================

import { auth } from '@clerk/nextjs/server';
import { NextRequest } from 'next/server';
import { SculraRole, MembershipStatus, ActorType, mapClerkRoleToSculra } from './roles';
import { SculraPermission } from './permissions';
import { ROLE_PERMISSIONS } from './role-permissions';
import { UnauthenticatedError, OrgAccessDeniedError } from './authorization-errors';
import { getSupabaseUserClient } from '../supabase';

export interface AuthContext {
  actorType: ActorType;
  userId: string;
  orgId: string | null;
  internalOrgId?: string | null;
  orgRole: string | null;
  role: SculraRole;
  membershipStatus: MembershipStatus;
  permissions: ReadonlySet<SculraPermission>;
  clerkToken: string;
  isPersonalWorkspace: boolean;
}

/**
 * Verifies the active Clerk user's current organization membership against Supabase.
 * Fails closed when the organization or active membership record cannot be confirmed.
 */
async function verifyActiveOrganizationMembership(
  clerkToken: string,
  userId: string,
  clerkOrgId: string
): Promise<{ internalOrgId: string; role: SculraRole; status: MembershipStatus }> {
  if (!clerkToken) {
    throw new OrgAccessDeniedError('Authentication token missing for organization verification.');
  }

  let supabase: ReturnType<typeof getSupabaseUserClient>;
  try {
    supabase = getSupabaseUserClient(clerkToken);
  } catch {
    throw new OrgAccessDeniedError('Unable to verify organization membership.');
  }

  const { data: orgRow, error: orgError } = await supabase
    .from('organizations')
    .select('id, clerk_organization_id')
    .eq('clerk_organization_id', clerkOrgId)
    .maybeSingle();

  if (orgError || !orgRow?.id) {
    throw new OrgAccessDeniedError('Organization workspace is not provisioned or access is denied.');
  }

  const { data: membership, error: membError } = await supabase
    .from('organization_memberships')
    .select('id, organization_id, clerk_user_id, role, status')
    .eq('organization_id', orgRow.id)
    .eq('clerk_user_id', userId)
    .maybeSingle();

  if (membError || !membership) {
    throw new OrgAccessDeniedError('You do not have an active membership in this organization.');
  }

  const normalizedStatus = String(membership.status || '').trim().toUpperCase();
  if (normalizedStatus !== 'ACTIVE') {
    const blockedStatus =
      normalizedStatus === 'SUSPENDED' || normalizedStatus === 'REMOVED' || normalizedStatus === 'INVITED'
        ? normalizedStatus
        : 'INACTIVE';
    throw new OrgAccessDeniedError(`Access blocked: Membership status is "${blockedStatus}".`);
  }

  if (membership.clerk_user_id && membership.clerk_user_id !== userId) {
    throw new OrgAccessDeniedError('Organization membership identity mismatch.');
  }

  // Derive role strictly from verified server membership (defaults to least-privilege VIEWER if unknown).
  const role = mapClerkRoleToSculra(membership.role);

  return {
    internalOrgId: orgRow.id,
    role,
    status: 'ACTIVE',
  };
}

/**
 * Resolves and verifies session identity and active workspace context from explicit session fields.
 * Separated from Next/Clerk `auth()` wrapper so server and PostgreSQL integration suites can verify
 * real membership and tenant-isolation logic without bypassing database checks.
 */
export async function resolveAuthContext(session: {
  userId?: string | null;
  orgId?: string | null;
  orgRole?: string | null;
  clerkToken?: string | null;
}): Promise<AuthContext> {
  const { userId, orgId, orgRole } = session;

  if (!userId) {
    throw new UnauthenticatedError();
  }

  const clerkToken = session.clerkToken || '';

  // 1. Personal Workspace Context (no Clerk Organization selected)
  if (!orgId) {
    // In personal sandbox, user is the Owner of their own personal resources
    return {
      actorType: 'HUMAN_ACTOR',
      userId,
      orgId: null,
      internalOrgId: null,
      orgRole: null,
      role: 'OWNER',
      membershipStatus: 'ACTIVE',
      permissions: ROLE_PERMISSIONS['OWNER'],
      clerkToken,
      isPersonalWorkspace: true,
    };
  }

  // 2. Organization Workspace Context — enforce real active DB membership
  const verifiedMembership = await verifyActiveOrganizationMembership(clerkToken, userId, orgId);
  const permissions = ROLE_PERMISSIONS[verifiedMembership.role];

  return {
    actorType: 'HUMAN_ACTOR',
    userId,
    orgId,
    internalOrgId: verifiedMembership.internalOrgId,
    orgRole: orgRole || null,
    role: verifiedMembership.role,
    membershipStatus: verifiedMembership.status,
    permissions,
    clerkToken,
    isPersonalWorkspace: false,
  };
}

/**
 * Extracts and verifies the current session identity and active workspace context.
 * Throws UnauthenticatedError (401) if not signed in, or OrgAccessDeniedError (403)
 * if the active organization membership is missing, suspended, or removed.
 */
export async function getAuthContext(_req?: NextRequest): Promise<AuthContext> {
  const session = await auth();
  const { userId, orgId, orgRole, getToken } = session;

  if (!userId) {
    throw new UnauthenticatedError();
  }

  const clerkToken = (await getToken()) || '';
  return resolveAuthContext({ userId, orgId, orgRole, clerkToken });
}

/**
 * Assures an active organization workspace is selected (not a personal workspace).
 * Throws OrgAccessDeniedError (403) if organization is missing or inactive.
 */
export function requireOrganizationMembership(ctx: AuthContext): void {
  if (ctx.isPersonalWorkspace || !ctx.orgId || !ctx.internalOrgId) {
    throw new OrgAccessDeniedError('This operation requires an active organization workspace.');
  }

  if (ctx.membershipStatus !== 'ACTIVE') {
    throw new OrgAccessDeniedError(`Access blocked: Membership status is "${ctx.membershipStatus}".`);
  }
}
