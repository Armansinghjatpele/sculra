import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockAuth = vi.fn();
vi.mock('@clerk/nextjs/server', () => ({
  auth: () => mockAuth(),
}));

interface MockDbState {
  membershipStatus: 'active' | 'removed' | 'suspended';
  role: 'owner' | 'admin' | 'qa_lead' | 'developer' | 'viewer';
  projectOrgUuid: string | null;
  projectClerkOrg: string | null;
  projectCreatedBy: string;
  remediationVerificationStatus: string | null;
  remediationStatus: string;
  remediationFound: boolean;
  approvalClaimSucceeds: boolean;
  decisionInsertError: string | null;
  queriedTables: string[];
  insertedPayloads: Array<{ table: string; data: any }>;
  updatedPayloads: Array<{ table: string; data: any }>;
}

const ORG_UUID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const RELEASE_ID = '33333333-3333-4333-8333-333333333333';
const DEPLOYMENT_ID = '44444444-4444-4444-8444-444444444444';
const REMEDIATION_ID = '55555555-5555-4555-8555-555555555555';
const CAMPAIGN_ID = '66666666-6666-4666-8666-666666666666';

let dbState: MockDbState;

const mockServiceClientAccess = vi.fn(() => {
  throw new Error('SECURITY VIOLATION: user-facing route invoked getSupabaseServiceClient()');
});

function buildSupabaseUserClientMock() {
  return {
    from: vi.fn((table: string) => {
      dbState.queriedTables.push(table);
      const eqFilters: Record<string, any> = {};
      let mode: 'select' | 'insert' | 'update' = 'select';
      let mutationPayload: any = null;

      const executeQuery = (singleMode: 'single' | 'maybeSingle' | 'list') => {
        if (table === 'organizations') {
          if (eqFilters.clerk_organization_id && eqFilters.clerk_organization_id === dbState.projectClerkOrg) {
            return { data: { id: ORG_UUID, clerk_organization_id: dbState.projectClerkOrg }, error: null };
          }
          return { data: null, error: null };
        }

        if (table === 'organization_memberships') {
          if (dbState.membershipStatus === 'removed') {
            return { data: null, error: null };
          }
          return {
            data: {
              id: 'mem-1',
              organization_id: ORG_UUID,
              clerk_user_id: eqFilters.clerk_user_id || 'user_1',
              role: dbState.role,
              status: dbState.membershipStatus,
            },
            error: null,
          };
        }

        if (table === 'projects') {
          const idMatch = !eqFilters.id || eqFilters.id === PROJECT_ID;
          const row = idMatch
            ? {
                id: PROJECT_ID,
                name: 'Sculra Prod App',
                type: 'website',
                url: 'https://example.com',
                organization_id: dbState.projectOrgUuid,
                created_by: dbState.projectCreatedBy,
                organizations: dbState.projectClerkOrg
                  ? { clerk_organization_id: dbState.projectClerkOrg }
                  : null,
              }
            : null;
          return { data: singleMode === 'list' ? (row ? [row] : []) : row, error: null };
        }

        if (table === 'release_gate_policies') {
          if (mode === 'select') {
            return { data: singleMode === 'list' ? [] : { id: 'pol-1', project_id: PROJECT_ID, version: '1.0.0', rules: [] }, error: null };
          }
          return { data: { id: 'pol-1', ...mutationPayload }, error: null };
        }

        if (table === 'release_gate_decisions') {
          if (mode === 'insert') {
            if (dbState.decisionInsertError) {
              return { data: null, error: { message: dbState.decisionInsertError } };
            }
            return { data: mutationPayload, error: null };
          }
          if (mode === 'update') {
            return { data: { id: eqFilters.id || 'dec-1', ...mutationPayload }, error: null };
          }
          const decRow = {
            id: 'dec-1',
            project_id: PROJECT_ID,
            release_id: RELEASE_ID,
            deployment_id: DEPLOYMENT_ID,
            environment_id: null,
            policy_id: 'pol-1',
            policy_version: '1.0.0',
            decision: 'REVIEW',
            blockers: [],
            warnings: [],
            evidence: [],
            confidence: 1,
            evaluated_at: new Date().toISOString(),
            evaluated_by: 'system',
            source: 'AUTOMATIC_CD_PIPELINE',
          };
          return { data: singleMode === 'list' ? [decRow] : decRow, error: null };
        }

        if (table === 'release_gate_approvals') {
          if (mode === 'update') {
            if (!dbState.approvalClaimSucceeds) {
              return { data: null, error: null };
            }
            return { data: { id: 'app-1', status: 'APPROVED' }, error: null };
          }
          return {
            data: {
              id: 'app-1',
              decision_id: 'dec-1',
              release_id: RELEASE_ID,
              deployment_id: DEPLOYMENT_ID,
              project_id: PROJECT_ID,
              organization_id: ORG_UUID,
              status: 'PENDING',
              requester_id: 'user_req',
              approver_id: null,
              reason: 'Need review',
              requested_at: new Date().toISOString(),
              decided_at: null,
              expires_at: new Date(Date.now() + 600_000).toISOString(),
            },
            error: null,
          };
        }

        if (table === 'deployments') {
          return {
            data: {
              id: DEPLOYMENT_ID,
              project_id: PROJECT_ID,
              organization_id: ORG_UUID,
              provider: 'VERCEL',
              status: 'READY',
              commit_sha: 'abc1234',
              branch: 'main',
              deployment_url: 'https://app.example.com',
              project_environments: { name: 'production', type: 'PRODUCTION' },
            },
            error: null,
          };
        }

        if (table === 'test_runs') {
          return {
            data: [
              {
                id: 'run-1',
                project_id: PROJECT_ID,
                overall_score: 92,
                category_scores: {},
              },
            ],
            error: null,
          };
        }

        if (table === 'issues') {
          return { data: [], error: null };
        }

        if (table === 'fix_remediations') {
          if (!dbState.remediationFound) {
            return { data: null, error: null };
          }
          return {
            data: {
              id: REMEDIATION_ID,
              project_id: PROJECT_ID,
              organization_id: ORG_UUID,
              issue_id: 'issue-1',
              source_commit_sha: 'deadbeef1234',
              status: dbState.remediationStatus,
              baseline_status: 'BASELINE_REPRODUCED',
              verification_status: dbState.remediationVerificationStatus,
              changed_files: ['src/index.ts'],
            },
            error: null,
          };
        }

        if (table === 'human_approvals') {
          return {
            data: { id: 'hum-1', ...mutationPayload },
            error: null,
          };
        }

        return { data: singleMode === 'list' ? [] : null, error: null };
      };

      const builder: any = {
        select: vi.fn(() => builder),
        insert: vi.fn((payload: any) => {
          mode = 'insert';
          mutationPayload = payload;
          dbState.insertedPayloads.push({ table, data: payload });
          return builder;
        }),
        update: vi.fn((payload: any) => {
          mode = 'update';
          mutationPayload = payload;
          dbState.updatedPayloads.push({ table, data: payload });
          return builder;
        }),
        eq: vi.fn((col: string, val: any) => {
          eqFilters[col] = val;
          return builder;
        }),
        neq: vi.fn(() => builder),
        order: vi.fn(() => builder),
        limit: vi.fn(() => builder),
        single: vi.fn(async () => executeQuery('single')),
        maybeSingle: vi.fn(async () => executeQuery('maybeSingle')),
        then: (resolve: (value: any) => any) => resolve(executeQuery('list')),
      };
      return builder;
    }),
  };
}

vi.mock('@/lib/supabase', () => ({
  getSupabaseUserClient: () => buildSupabaseUserClientMock(),
  getSupabaseServiceClient: () => mockServiceClientAccess(),
}));

const mockGetProjectCIConfig = vi.fn();
const mockUpdateProjectCIConfig = vi.fn();
const mockCreateFixRemediation = vi.fn();
const mockUpdateProjectFixPolicy = vi.fn();
const mockGetCampaign = vi.fn();
const mockGetProjectCampaigns = vi.fn();
const mockGetNotifications = vi.fn();
const mockGetNotificationPreferences = vi.fn();
const mockUpdateNotificationPreference = vi.fn();

vi.mock('@/services/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/db')>();
  return {
    ...actual,
    getProjectCIConfig: (...args: any[]) => mockGetProjectCIConfig(...args),
    updateProjectCIConfig: (...args: any[]) => mockUpdateProjectCIConfig(...args),
    getCICDWebhookEvents: vi.fn(async () => []),
    getCICDGateResults: vi.fn(async () => []),
    getProjectChangeAnalyses: vi.fn(async () => []),
    getProjectFixPolicy: vi.fn(async () => ({ fixAgentEnabled: true, fixRequireHumanApproval: true })),
    getProjectFixRemediations: vi.fn(async () => []),
    createFixRemediation: (...args: any[]) => mockCreateFixRemediation(...args),
    updateProjectFixPolicy: (...args: any[]) => mockUpdateProjectFixPolicy(...args),
    getProjectHumanApprovals: vi.fn(async () => []),
    getCampaign: (...args: any[]) => mockGetCampaign(...args),
    getProjectCampaigns: (...args: any[]) => mockGetProjectCampaigns(...args),
    getNotifications: (...args: any[]) => mockGetNotifications(...args),
    getNotificationPreferences: (...args: any[]) => mockGetNotificationPreferences(...args),
    updateNotificationPreference: (...args: any[]) => mockUpdateNotificationPreference(...args),
  };
});

import { GET as releaseGatesGET, POST as releaseGatesPOST } from '../app/api/projects/[id]/release-gates/route';
import { POST as releaseGateEvaluatePOST } from '../app/api/projects/[id]/release-gates/evaluate/route';
import { POST as releaseApprovePOST } from '../app/api/projects/[id]/releases/[releaseId]/approve/route';
import { POST as releaseOverridePOST } from '../app/api/projects/[id]/releases/[releaseId]/override/route';
import { GET as deploymentGateGET } from '../app/api/projects/[id]/deployments/[deploymentId]/gate/route';
import { POST as deploymentTriggerQaPOST } from '../app/api/projects/[id]/deployments/[deploymentId]/trigger-qa/route';
import { GET as cicdGET, PATCH as cicdPATCH } from '../app/api/projects/[id]/cicd/route';
import { GET as approvalsGET, POST as approvalsPOST } from '../app/api/projects/[id]/autonomous/approvals/route';
import { GET as fixesGET, POST as fixesPOST, PATCH as fixesPATCH } from '../app/api/projects/[id]/fixes/route';
import { GET as campaignDetailGET } from '../app/api/campaigns/[id]/route';
import { GET as notificationsGET } from '../app/api/notifications/route';
import { PATCH as notificationPrefsPATCH } from '../app/api/notifications/preferences/route';

describe('Phase 7 — Exhaustive Route RBAC, Service-Role Removal & Tenant Guard Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState = {
      membershipStatus: 'active',
      role: 'admin',
      projectOrgUuid: ORG_UUID,
      projectClerkOrg: 'org_tenant_a',
      projectCreatedBy: 'user_creator',
      remediationVerificationStatus: 'VERIFIED_FIXED',
      remediationStatus: 'VERIFIED',
      remediationFound: true,
      approvalClaimSucceeds: true,
      decisionInsertError: null,
      queriedTables: [],
      insertedPayloads: [],
      updatedPayloads: [],
    };
    mockAuth.mockResolvedValue({
      userId: 'user_actor',
      orgId: 'org_tenant_a',
      orgRole: 'org:member',
      getToken: vi.fn(async () => 'clerk-jwt-token'),
    });
    mockGetProjectCIConfig.mockResolvedValue({
      projectId: PROJECT_ID,
      ciEnabled: true,
      ciWebhookSecret: 'whsec_real_super_secret_9876',
    });
    mockUpdateProjectCIConfig.mockImplementation(async (_t: string, _id: string, upd: any) => ({
      id: PROJECT_ID,
      ci_enabled: upd.ciEnabled ?? true,
      ci_webhook_secret: upd.ciWebhookSecret ?? 'whsec_real_super_secret_9876',
    }));
  });

  it('Release gates GET/POST enforce RBAC without calling getSupabaseServiceClient()', async () => {
    dbState.role = 'viewer';
    const getRes = await releaseGatesGET(new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/release-gates`), {
      params: Promise.resolve({ id: PROJECT_ID }),
    });
    expect(getRes.status).toBe(200);

    const postDenied = await releaseGatesPOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/release-gates`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Strict Gate' }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(postDenied.status).toBe(403);

    dbState.role = 'admin';
    const postAllowed = await releaseGatesPOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/release-gates`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Strict Gate' }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(postAllowed.status).toBe(200);
    expect(dbState.updatedPayloads[0]?.data.organization_id).toBe(ORG_UUID);
    expect(mockServiceClientAccess).not.toHaveBeenCalled();
  });

  it('Release gate evaluate uses issues table (never bug_observations) and surfaces DB insert errors', async () => {
    dbState.role = 'developer';
    const deniedRes = await releaseGateEvaluatePOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/release-gates/evaluate`, {
        method: 'POST',
        body: JSON.stringify({ releaseId: RELEASE_ID }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(deniedRes.status).toBe(403);

    dbState.role = 'qa_lead';
    const okRes = await releaseGateEvaluatePOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/release-gates/evaluate`, {
        method: 'POST',
        body: JSON.stringify({ releaseId: RELEASE_ID }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(okRes.status).toBe(200);
    expect(dbState.queriedTables).toContain('issues');
    expect(dbState.queriedTables).not.toContain('bug_observations');

    dbState.decisionInsertError = 'Foreign release reference rejected by RLS';
    const failRes = await releaseGateEvaluatePOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/release-gates/evaluate`, {
        method: 'POST',
        body: JSON.stringify({ releaseId: RELEASE_ID }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(failRes.status).toBe(400);
  });

  it('Release override removes creator-ID bypass inside org projects and restricts override strictly to RELEASE_GATES_OVERRIDE', async () => {
    // Even when actor is project creator, DEVELOPER/QA_LEAD in an org project cannot override
    mockAuth.mockResolvedValue({
      userId: 'user_creator',
      orgId: 'org_tenant_a',
      orgRole: 'org:admin', // Attempted spoofed Clerk claim ignored in favor of DB role!
      getToken: vi.fn(async () => 'clerk-jwt-token'),
    });
    dbState.role = 'developer';

    const creatorBypassBlocked = await releaseOverridePOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/releases/${RELEASE_ID}/override`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Trying creator escalation', overrideDecision: 'PASS' }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID, releaseId: RELEASE_ID }) }
    );
    expect(creatorBypassBlocked.status).toBe(403);

    dbState.role = 'admin';
    const badEnum = await releaseOverridePOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/releases/${RELEASE_ID}/override`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Admin override', overrideDecision: 'BOGUS' }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID, releaseId: RELEASE_ID }) }
    );
    expect(badEnum.status).toBe(400);

    const adminAllowed = await releaseOverridePOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/releases/${RELEASE_ID}/override`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Verified hotfix exception', overrideDecision: 'PASS' }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID, releaseId: RELEASE_ID }) }
    );
    expect(adminAllowed.status).toBe(200);
  });

  it('Release approve enforces RELEASE_GATES_APPROVE and prevents duplicate concurrent approvals (409)', async () => {
    dbState.role = 'developer';
    const devDenied = await releaseApprovePOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/releases/${RELEASE_ID}/approve`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Dev self-approve' }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID, releaseId: RELEASE_ID }) }
    );
    expect(devDenied.status).toBe(403);

    dbState.role = 'qa_lead';
    dbState.approvalClaimSucceeds = false;
    const conflictRes = await releaseApprovePOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/releases/${RELEASE_ID}/approve`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Concurrent approve' }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID, releaseId: RELEASE_ID }) }
    );
    expect(conflictRes.status).toBe(409);

    dbState.approvalClaimSucceeds = true;
    const okRes = await releaseApprovePOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/releases/${RELEASE_ID}/approve`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'QA sign-off' }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID, releaseId: RELEASE_ID }) }
    );
    expect(okRes.status).toBe(200);
  });

  it('Deployment gate GET and trigger-qa POST enforce permissions and user client without service_role', async () => {
    dbState.membershipStatus = 'removed';
    const removedRes = await deploymentGateGET(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/deployments/${DEPLOYMENT_ID}/gate`),
      { params: Promise.resolve({ id: PROJECT_ID, deploymentId: DEPLOYMENT_ID }) }
    );
    expect(removedRes.status).toBe(403);

    dbState.membershipStatus = 'active';
    dbState.role = 'developer';
    const devTriggerDenied = await deploymentTriggerQaPOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/deployments/${DEPLOYMENT_ID}/trigger-qa`, {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: PROJECT_ID, deploymentId: DEPLOYMENT_ID }) }
    );
    expect(devTriggerDenied.status).toBe(403);

    dbState.role = 'qa_lead';
    const triggerOk = await deploymentTriggerQaPOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/deployments/${DEPLOYMENT_ID}/trigger-qa`, {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: PROJECT_ID, deploymentId: DEPLOYMENT_ID }) }
    );
    expect(triggerOk.status).toBe(200);
    expect(mockServiceClientAccess).not.toHaveBeenCalled();
  });

  it('CI/CD route masks ciWebhookSecret on GET, ignores echoed mask on PATCH, and uses CSPRNG on regenerateSecret', async () => {
    dbState.role = 'viewer';
    const getRes = await cicdGET(new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/cicd`), {
      params: Promise.resolve({ id: PROJECT_ID }),
    });
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json();
    expect(getJson.config.ciWebhookSecret).toBe('whsec_••••••••9876');
    expect(getJson.config.hasWebhookSecret).toBe(true);

    // VIEWER cannot PATCH
    const patchDenied = await cicdPATCH(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/cicd`, {
        method: 'PATCH',
        body: JSON.stringify({ regenerateSecret: true }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(patchDenied.status).toBe(403);

    // Echoing masked value does NOT overwrite existing secret
    dbState.role = 'admin';
    await cicdPATCH(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/cicd`, {
        method: 'PATCH',
        body: JSON.stringify({ ciEnabled: true, ciWebhookSecret: 'whsec_••••••••9876' }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(mockUpdateProjectCIConfig).toHaveBeenLastCalledWith('clerk-jwt-token', PROJECT_ID, {
      ciEnabled: true,
    });

    // regenerateSecret emits 48-hex-char CSPRNG whsec_ token
    const regenRes = await cicdPATCH(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/cicd`, {
        method: 'PATCH',
        body: JSON.stringify({ regenerateSecret: true }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(regenRes.status).toBe(200);
    const regenJson = await regenRes.json();
    expect(regenJson.config.generatedWebhookSecret).toMatch(/^whsec_[0-9a-f]{48}$/);
  });

  it('Autonomous approvals POST rejects VIEWER, cross-project remediations, and forged verificationPassed claims', async () => {
    dbState.role = 'viewer';
    const getRes = await approvalsGET(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/autonomous/approvals`),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(getRes.status).toBe(200);

    const viewerPost = await approvalsPOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/autonomous/approvals`, {
        method: 'POST',
        body: JSON.stringify({ remediationId: REMEDIATION_ID }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(viewerPost.status).toBe(403);

    dbState.role = 'developer';
    dbState.remediationFound = false;
    const missingRem = await approvalsPOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/autonomous/approvals`, {
        method: 'POST',
        body: JSON.stringify({ remediationId: REMEDIATION_ID }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(missingRem.status).toBe(404);

    // Forged verificationPassed: true when DB remediation_status is VERIFICATION_FAILED
    dbState.remediationFound = true;
    dbState.remediationVerificationStatus = 'VERIFICATION_FAILED';
    const forgedRes = await approvalsPOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/autonomous/approvals`, {
        method: 'POST',
        body: JSON.stringify({ remediationId: REMEDIATION_ID, verificationPassed: true }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(forgedRes.status).toBe(400);

    // Legitimate verified remediation uses status APPROVAL_REQUIRED and verified org UUID
    dbState.remediationVerificationStatus = 'VERIFIED_FIXED';
    const validRes = await approvalsPOST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/autonomous/approvals`, {
        method: 'POST',
        body: JSON.stringify({ remediationId: REMEDIATION_ID, verificationPassed: true }),
      }),
      { params: Promise.resolve({ id: PROJECT_ID }) }
    );
    expect(validRes.status).toBe(200);
    const inserted = dbState.insertedPayloads.find((p) => p.table === 'human_approvals')?.data;
    expect(inserted.status).toBe('APPROVAL_REQUIRED');
    expect(inserted.organization_id).toBe(ORG_UUID);
  });

  it('Project fixes, campaigns, and notifications reject privilege escalation and org spoofing', async () => {
    dbState.role = 'viewer';
    expect(
      (await fixesGET(new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/fixes`), { params: Promise.resolve({ id: PROJECT_ID }) })).status
    ).toBe(200);
    expect(
      (
        await fixesPOST(
          new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/fixes`, {
            method: 'POST',
            body: JSON.stringify({ issueId: 'i1', mode: 'PLAN_ONLY' }),
          }),
          { params: Promise.resolve({ id: PROJECT_ID }) }
        )
      ).status
    ).toBe(403);

    dbState.role = 'developer';
    expect(
      (
        await fixesPOST(
          new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/fixes`, {
            method: 'POST',
            body: JSON.stringify({ issueId: 'i1', mode: 'APPLY_AND_VERIFY' }),
          }),
          { params: Promise.resolve({ id: PROJECT_ID }) }
        )
      ).status
    ).toBe(403);
    expect(
      (
        await fixesPATCH(
          new NextRequest(`http://localhost/api/projects/${PROJECT_ID}/fixes`, {
            method: 'PATCH',
            body: JSON.stringify({ fixAgentEnabled: false }),
          }),
          { params: Promise.resolve({ id: PROJECT_ID }) }
        )
      ).status
    ).toBe(403);

    // Campaign cross-project access check
    mockGetCampaign.mockResolvedValue({ id: CAMPAIGN_ID, projectId: 'other-project-999' });
    const campDenied = await campaignDetailGET(
      new NextRequest(`http://localhost/api/campaigns/${CAMPAIGN_ID}`),
      { params: Promise.resolve({ id: CAMPAIGN_ID }) }
    );
    expect(campDenied.status).toBe(404);

    // Notifications query/body cross-organization spoofing rejected
    const spoofGet = await notificationsGET(
      new NextRequest('http://localhost/api/notifications?orgId=org_tenant_b')
    );
    expect(spoofGet.status).toBe(403);
    const spoofPatch = await notificationPrefsPATCH(
      new NextRequest('http://localhost/api/notifications/preferences', {
        method: 'PATCH',
        body: JSON.stringify({ organization_id: 'org_tenant_b', enabled: false }),
      })
    );
    expect(spoofPatch.status).toBe(403);
  });
});
