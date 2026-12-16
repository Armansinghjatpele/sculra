import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const { mockAuth, mockGetSupabaseUserClient } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockGetSupabaseUserClient: vi.fn(),
}));

vi.mock('@clerk/nextjs/server', () => ({
  auth: mockAuth,
}));

vi.mock('../lib/supabase', () => ({
  getSupabaseUserClient: mockGetSupabaseUserClient,
  getSupabaseServiceClient: vi.fn(),
}));

import { getAuthContext } from '../lib/authz/organization-access';
import { requireProjectAccess } from '../lib/authz/project-access';
import { requireProjectPermission } from '../lib/authz/permission-check';
import {
  OrgAccessDeniedError,
  PermissionDeniedError,
  ResourceAccessDeniedError,
} from '../lib/authz/authorization-errors';
import { PERMISSIONS } from '../lib/authz/permissions';
import { createProject, getProject } from '../services/db';

interface MockDataset {
  organizations?: Array<{ id: string; clerk_organization_id: string; name?: string }>;
  organization_memberships?: Array<{
    id: string;
    organization_id: string;
    clerk_user_id: string;
    role: string;
    status: string;
  }>;
  projects?: Array<{
    id: string;
    name: string;
    slug?: string;
    source_type?: string;
    status?: string;
    organization_id: string | null;
    created_by: string | null;
    target_url?: string | null;
    repo_url?: string | null;
    environments?: string[];
    organizations?: { clerk_organization_id: string } | null;
  }>;
}

function buildSupabaseMock(dataset: MockDataset) {
  const insertedProjects: Record<string, any>[] = [];

  const from = vi.fn((table: string) => {
    const filters: Record<string, any> = {};
    let isInsert = false;
    let insertPayload: Record<string, any> | null = null;

    const resolveRows = () => {
      if (table === 'organizations') {
        return (dataset.organizations || []).filter((row) =>
          Object.entries(filters).every(([k, v]) => (row as any)[k] === v)
        );
      }
      if (table === 'organization_memberships') {
        return (dataset.organization_memberships || []).filter((row) =>
          Object.entries(filters).every(([k, v]) => (row as any)[k] === v)
        );
      }
      if (table === 'projects') {
        if (isInsert && insertPayload) {
          return [{ id: 'proj_new_1', ...insertPayload }];
        }
        return (dataset.projects || [])
          .filter((row) => Object.entries(filters).every(([k, v]) => (row as any)[k] === v))
          .map((row) => {
            if (row.organizations !== undefined) return row;
            const org = row.organization_id
              ? (dataset.organizations || []).find((o) => o.id === row.organization_id)
              : null;
            return {
              ...row,
              organizations: org ? { clerk_organization_id: org.clerk_organization_id } : null,
            };
          });
      }
      return [];
    };

    const builder: any = {
      select: vi.fn(() => builder),
      eq: vi.fn((col: string, val: any) => {
        filters[col] = val;
        return builder;
      }),
      order: vi.fn(() => builder),
      insert: vi.fn((payload: Record<string, any>) => {
        isInsert = true;
        insertPayload = payload;
        insertedProjects.push(payload);
        return builder;
      }),
      maybeSingle: vi.fn(async () => {
        const rows = resolveRows();
        return { data: rows[0] || null, error: null };
      }),
      single: vi.fn(async () => {
        const rows = resolveRows();
        if (!rows[0]) {
          return { data: null, error: { code: 'PGRST116', message: 'Row not found' } };
        }
        return { data: rows[0], error: null };
      }),
    };
    return builder;
  });

  return { from, insertedProjects };
}

function makeReq(path = 'http://localhost:3000/api/projects/proj_a') {
  return new NextRequest(path, { method: 'GET' });
}

describe('Phase 1 — Organization Membership Verification & Project Access Control', () => {
  const ORG_A_UUID = '11111111-1111-1111-1111-11111111111a';
  const ORG_B_UUID = '22222222-2222-2222-2222-22222222222b';
  const ORG_A_CLERK = 'org_clerk_alpha';
  const ORG_B_CLERK = 'org_clerk_beta';

  const baseDataset: MockDataset = {
    organizations: [
      { id: ORG_A_UUID, clerk_organization_id: ORG_A_CLERK, name: 'Org Alpha' },
      { id: ORG_B_UUID, clerk_organization_id: ORG_B_CLERK, name: 'Org Beta' },
    ],
    organization_memberships: [
      { id: 'mem_owner', organization_id: ORG_A_UUID, clerk_user_id: 'user_owner', role: 'owner', status: 'active' },
      { id: 'mem_admin', organization_id: ORG_A_UUID, clerk_user_id: 'user_admin', role: 'admin', status: 'active' },
      { id: 'mem_dev', organization_id: ORG_A_UUID, clerk_user_id: 'user_dev', role: 'developer', status: 'active' },
      { id: 'mem_viewer', organization_id: ORG_A_UUID, clerk_user_id: 'user_viewer', role: 'viewer', status: 'active' },
      { id: 'mem_removed', organization_id: ORG_A_UUID, clerk_user_id: 'user_removed', role: 'admin', status: 'removed' },
      { id: 'mem_suspended', organization_id: ORG_A_UUID, clerk_user_id: 'user_suspended', role: 'admin', status: 'suspended' },
      // Multi-org user: active member in BOTH Org Alpha and Org Beta
      { id: 'mem_multi_a', organization_id: ORG_A_UUID, clerk_user_id: 'user_multi', role: 'admin', status: 'active' },
      { id: 'mem_multi_b', organization_id: ORG_B_UUID, clerk_user_id: 'user_multi', role: 'admin', status: 'active' },
    ],
    projects: [
      {
        id: 'proj_a',
        name: 'Alpha App',
        organization_id: ORG_A_UUID,
        created_by: 'user_owner',
      },
      {
        id: 'proj_b',
        name: 'Beta App',
        organization_id: ORG_B_UUID,
        created_by: 'user_beta_owner',
      },
      {
        id: 'proj_personal_c',
        name: 'Personal C',
        organization_id: null,
        created_by: 'user_personal_c',
      },
      {
        id: 'proj_personal_d',
        name: 'Personal D',
        organization_id: null,
        created_by: 'user_personal_d',
      },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSupabaseUserClient.mockImplementation(() => buildSupabaseMock(baseDataset));
  });

  it('1. Organization owner receives verified OWNER context and passes project + org permission checks', async () => {
    mockAuth.mockResolvedValue({
      userId: 'user_owner',
      orgId: ORG_A_CLERK,
      orgRole: 'org:member', // even if stale Clerk token says member, server DB membership governs
      getToken: async () => 'jwt_owner',
    });

    const ctx = await getAuthContext(makeReq());
    expect(ctx.role).toBe('OWNER');
    expect(ctx.membershipStatus).toBe('ACTIVE');
    expect(ctx.internalOrgId).toBe(ORG_A_UUID);

    const verified = await requireProjectPermission(makeReq(), 'proj_a', PERMISSIONS.PROJECTS_DELETE);
    expect(verified.project.organization_id).toBe(ORG_A_UUID);
    expect(verified.project.clerk_organization_id).toBe(ORG_A_CLERK);
  });

  it('2. Organization admin receives ADMIN context, manages projects, but is blocked from ORGANIZATION_DELETE', async () => {
    mockAuth.mockResolvedValue({
      userId: 'user_admin',
      orgId: ORG_A_CLERK,
      orgRole: 'org:admin',
      getToken: async () => 'jwt_admin',
    });

    const ctx = await getAuthContext(makeReq());
    expect(ctx.role).toBe('ADMIN');
    expect(ctx.permissions.has(PERMISSIONS.PROJECTS_UPDATE)).toBe(true);
    expect(ctx.permissions.has(PERMISSIONS.ORGANIZATION_DELETE)).toBe(false);

    const verified = await requireProjectPermission(makeReq(), 'proj_a', PERMISSIONS.PROJECTS_UPDATE);
    expect(verified.project.id).toBe('proj_a');

    await expect(
      requireProjectPermission(makeReq(), 'proj_a', PERMISSIONS.ORGANIZATION_DELETE)
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('3. Authorized developer passes DEVELOPER permissions (e.g. ISSUES_UPDATE, DEPLOYMENTS_CREATE) but cannot create/delete projects', async () => {
    mockAuth.mockResolvedValue({
      userId: 'user_dev',
      orgId: ORG_A_CLERK,
      orgRole: 'org:member',
      getToken: async () => 'jwt_dev',
    });

    const ctx = await getAuthContext(makeReq());
    expect(ctx.role).toBe('DEVELOPER');

    const verified = await requireProjectPermission(makeReq(), 'proj_a', PERMISSIONS.DEPLOYMENTS_CREATE);
    expect(verified.authContext.role).toBe('DEVELOPER');

    await expect(
      requireProjectPermission(makeReq(), 'proj_a', PERMISSIONS.PROJECTS_UPDATE)
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('4. Viewer retains read access but is rejected on all project/campaign/release mutations', async () => {
    mockAuth.mockResolvedValue({
      userId: 'user_viewer',
      orgId: ORG_A_CLERK,
      orgRole: 'org:viewer',
      getToken: async () => 'jwt_viewer',
    });

    const verified = await requireProjectPermission(makeReq(), 'proj_a', PERMISSIONS.PROJECTS_READ);
    expect(verified.authContext.role).toBe('VIEWER');

    await expect(
      requireProjectPermission(makeReq(), 'proj_a', PERMISSIONS.CAMPAIGNS_CREATE)
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(
      requireProjectPermission(makeReq(), 'proj_a', PERMISSIONS.TESTS_RUN)
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('5. Non-member with Clerk orgId session fails closed with OrgAccessDeniedError', async () => {
    mockAuth.mockResolvedValue({
      userId: 'user_non_member',
      orgId: ORG_A_CLERK,
      orgRole: 'org:admin', // forged/stale session claim
      getToken: async () => 'jwt_non_member',
    });

    await expect(getAuthContext(makeReq())).rejects.toBeInstanceOf(OrgAccessDeniedError);
    await expect(
      requireProjectPermission(makeReq(), 'proj_a', PERMISSIONS.PROJECTS_READ)
    ).rejects.toBeInstanceOf(OrgAccessDeniedError);
  });

  it('6. Removed member fails closed with OrgAccessDeniedError even with admin role on inactive record', async () => {
    mockAuth.mockResolvedValue({
      userId: 'user_removed',
      orgId: ORG_A_CLERK,
      orgRole: 'org:admin',
      getToken: async () => 'jwt_removed',
    });

    await expect(getAuthContext(makeReq())).rejects.toThrow(/REMOVED/);
    await expect(getAuthContext(makeReq())).rejects.toBeInstanceOf(OrgAccessDeniedError);
  });

  it('7. Suspended member fails closed with OrgAccessDeniedError and cannot read or mutate org projects', async () => {
    mockAuth.mockResolvedValue({
      userId: 'user_suspended',
      orgId: ORG_A_CLERK,
      orgRole: 'org:admin',
      getToken: async () => 'jwt_suspended',
    });

    await expect(getAuthContext(makeReq())).rejects.toThrow(/SUSPENDED/);
    await expect(
      requireProjectPermission(makeReq(), 'proj_a', PERMISSIONS.PROJECTS_READ)
    ).rejects.toBeInstanceOf(OrgAccessDeniedError);
  });

  it('8. Personal project owner accesses own personal project safely', async () => {
    mockAuth.mockResolvedValue({
      userId: 'user_personal_c',
      orgId: null,
      orgRole: null,
      getToken: async () => 'jwt_personal_c',
    });

    const ctx = await getAuthContext(makeReq());
    expect(ctx.isPersonalWorkspace).toBe(true);
    expect(ctx.internalOrgId).toBeNull();

    const verified = await requireProjectPermission(makeReq(), 'proj_personal_c', PERMISSIONS.PROJECTS_UPDATE);
    expect(verified.project.organization_id).toBeNull();
    expect(verified.project.created_by).toBe('user_personal_c');
  });

  it('9. Different personal project owner is denied access to another personal project', async () => {
    mockAuth.mockResolvedValue({
      userId: 'user_personal_d',
      orgId: null,
      orgRole: null,
      getToken: async () => 'jwt_personal_d',
    });

    const ctx = await getAuthContext(makeReq());
    await expect(requireProjectAccess(ctx, 'proj_personal_c')).rejects.toBeInstanceOf(
      ResourceAccessDeniedError
    );
    // Personal workspace user also cannot access organization project
    await expect(requireProjectAccess(ctx, 'proj_a')).rejects.toBeInstanceOf(
      ResourceAccessDeniedError
    );
  });

  it('10. Cross-organization project access is denied even for a multi-org user when active session is scoped to Org A', async () => {
    mockAuth.mockResolvedValue({
      userId: 'user_multi',
      orgId: ORG_A_CLERK,
      orgRole: 'org:admin',
      getToken: async () => 'jwt_multi',
    });

    const ctx = await getAuthContext(makeReq());
    expect(ctx.internalOrgId).toBe(ORG_A_UUID);

    // Allowed on Org Alpha
    const ok = await requireProjectAccess(ctx, 'proj_a');
    expect(ok.project.id).toBe('proj_a');

    // Denied on Org Beta despite also holding membership there (strict active session scoping)
    await expect(requireProjectAccess(ctx, 'proj_b')).rejects.toBeInstanceOf(
      ResourceAccessDeniedError
    );
  });

  it('getProject preserves both snake_case and camelCase org/creator fields from joined organization row', async () => {
    const proj = await getProject('jwt_owner', 'proj_a');
    expect(proj).not.toBeNull();
    expect(proj?.organization_id).toBe(ORG_A_UUID);
    expect(proj?.organizationId).toBe(ORG_A_UUID);
    expect(proj?.created_by).toBe('user_owner');
    expect(proj?.createdBy).toBe('user_owner');
    expect(proj?.clerk_organization_id).toBe(ORG_A_CLERK);
    expect(proj?.clerkOrgId).toBe(ORG_A_CLERK);
  });

  it('createProject fails closed when clerkOrgId has no verified provisioned org or active membership (no personal fallback)', async () => {
    const supabaseMock = buildSupabaseMock(baseDataset);
    mockGetSupabaseUserClient.mockReturnValue(supabaseMock);

    await expect(
      createProject('jwt_removed', {
        name: 'Forged Personal Downgrade',
        type: 'website',
        url: 'https://example.com',
        clerkOrgId: ORG_A_CLERK,
        clerkUserId: 'user_removed',
      })
    ).rejects.toThrow(/Active organization membership is required/i);

    await expect(
      createProject('jwt_unknown', {
        name: 'Unprovisioned Org Project',
        type: 'website',
        url: 'https://example.com',
        clerkOrgId: 'org_unprovisioned',
        clerkUserId: 'user_owner',
      })
    ).rejects.toThrow(/Organization workspace is not provisioned/i);

    expect(supabaseMock.insertedProjects).toHaveLength(0);
  });
});
