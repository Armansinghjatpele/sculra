// ==============================================================================
// Real Supabase Row-Level-Security (RLS) & Multi-Tenant Isolation Integration Test
// (frontend/tests/supabase_tenant_isolation.integration.test.ts)
// ==============================================================================
// WARNING: This test harness exercises real database queries and RLS policies.
// It strictly requires a dedicated isolated Supabase test environment
// (e.g. local Supabase container http://127.0.0.1:54321 or isolated test project).
//
// IT REFUSES TO RUN DESTRUCTIVE INTEGRATION TESTS AGAINST PRODUCTION DATA.
// Never uses mock tokens or placeholder credentials for authenticated DB requests.
// ==============================================================================

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  validateRlsPreflight,
  formatPreflightReport,
  verifyServiceRoleConnection,
  TestFixtureRegistry,
  sanitizeErrorMessage,
  queryLocalDatabaseProvenance,
} from './helpers/supabase_rls_preflight';

// ------------------------------------------------------------------------------
// 1. Preflight Configuration & Safety Validation
// ------------------------------------------------------------------------------
const preflight = validateRlsPreflight(process.env);

if (preflight.isBlocked) {
  console.warn('\n' + formatPreflightReport(preflight) + '\n');
}

const runOrSkip = preflight.isReady ? describe : describe.skip;

runOrSkip('Supabase Real Database RLS & Multi-Tenant Isolation Verification', () => {
  let adminClient: SupabaseClient;
  let tenantAClient: SupabaseClient;
  let tenantBClient: SupabaseClient;
  let personalUserCClient: SupabaseClient;
  let unauthenticatedClient: SupabaseClient;

  const fixtureRegistry = new TestFixtureRegistry();

  // Fresh, randomly generated UUIDs for this specific test execution
  const testOrgAId = crypto.randomUUID();
  const testOrgBId = crypto.randomUUID();
  const testProjectAId = crypto.randomUUID();
  const testProjectBId = crypto.randomUUID();
  const testPersonalProjectCId = crypto.randomUUID();
  const testPersonalProjectDId = crypto.randomUUID();
  const testIncidentAId = crypto.randomUUID();
  const testIncidentBId = crypto.randomUUID();
  const testRunAId = crypto.randomUUID();
  const testRunBId = crypto.randomUUID();
  const testIssueAId = crypto.randomUUID();
  const testIssueBId = crypto.randomUUID();
  const testEnvironmentAId = crypto.randomUUID();

  // Extract authentic Clerk user identifiers from validated JWT claims (no fallback to synthetic orgs)
  const userAId = preflight.config?.tenantA.sub || '';
  const userBId = preflight.config?.tenantB.sub || '';
  const userCId = preflight.config?.userC.sub || '';
  const userDId = preflight.config?.userD?.sub || `user_other_personal_${crypto.randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    if (!preflight.isReady || !preflight.config) return;

    const { url, serviceRoleKey, anonKey, tenantA, tenantB, userC } = preflight.config;

    // 1. Initialize Service-Role Admin Client
    adminClient = createClient(url, serviceRoleKey, {
      auth: { persistSession: false },
    });

    // 2. Validate Service-Role Connection before touching any fixtures
    const connCheck = await verifyServiceRoleConnection(adminClient);
    if (!connCheck.ok) {
      throw new Error(`Admin service-role connection verification failed: ${sanitizeErrorMessage(connCheck.error)}`);
    }

    // Log database provenance for verified local targets
    if (preflight.config.isLocal) {
      const provenance = queryLocalDatabaseProvenance();
      if (provenance) {
        console.log(
          `\n[Database Provenance] Database: ${provenance.database} | Server Version: ${provenance.serverVersion} | Image: ${provenance.containerImage || 'unknown'}\n`
        );
      }
    }

    // 3. Initialize Public / Unauthenticated Client
    unauthenticatedClient = createClient(url, anonKey, {
      auth: { persistSession: false },
    });

    // 4. Initialize Authenticated Tenant Clients with authentic, validated JWTs
    tenantAClient = createClient(url, anonKey, {
      auth: { persistSession: false },
      global: {
        headers: {
          Authorization: `Bearer ${tenantA.jwt}`,
        },
      },
    });

    tenantBClient = createClient(url, anonKey, {
      auth: { persistSession: false },
      global: {
        headers: {
          Authorization: `Bearer ${tenantB.jwt}`,
        },
      },
    });

    personalUserCClient = createClient(url, anonKey, {
      auth: { persistSession: false },
      global: {
        headers: {
          Authorization: `Bearer ${userC.jwt}`,
        },
      },
    });

    // 5. Provision Disposable Test Fixtures with atomic error checking & tracking
    try {
      // Organizations (strictly authentic clerk_organization_id from validated tenant JWT claims; no synthetic fallbacks)
      fixtureRegistry.recordOrg(testOrgAId);
      fixtureRegistry.recordOrg(testOrgBId);
      const { error: orgErr } = await adminClient.from('organizations').upsert([
        { id: testOrgAId, clerk_organization_id: tenantA.orgId, name: 'Test Tenant A', slug: `tenant-a-${testOrgAId.slice(0, 6)}` },
        { id: testOrgBId, clerk_organization_id: tenantB.orgId, name: 'Test Tenant B', slug: `tenant-b-${testOrgBId.slice(0, 6)}` },
      ]);
      if (orgErr) throw new Error(`Setup error (organizations): ${sanitizeErrorMessage(orgErr.message)}`);

      // Organization Memberships (active status required by RLS)
      fixtureRegistry.recordMembership(testOrgAId, userAId);
      fixtureRegistry.recordMembership(testOrgBId, userBId);
      const { error: memErr } = await adminClient.from('organization_memberships').upsert([
        { organization_id: testOrgAId, clerk_user_id: userAId, role: 'admin', status: 'active' },
        { organization_id: testOrgBId, clerk_user_id: userBId, role: 'admin', status: 'active' },
      ]);
      if (memErr) throw new Error(`Setup error (organization_memberships): ${sanitizeErrorMessage(memErr.message)}`);

      // Projects
      fixtureRegistry.recordProject(testProjectAId);
      fixtureRegistry.recordProject(testProjectBId);
      fixtureRegistry.recordProject(testPersonalProjectCId);
      fixtureRegistry.recordProject(testPersonalProjectDId);
      const { error: projErr } = await adminClient.from('projects').upsert([
        {
          id: testProjectAId,
          organization_id: testOrgAId,
          name: 'Project Tenant A',
          slug: `proj-tenant-a-${testProjectAId.slice(0, 6)}`,
          source_type: 'website',
          created_by: userAId,
        },
        {
          id: testProjectBId,
          organization_id: testOrgBId,
          name: 'Project Tenant B',
          slug: `proj-tenant-b-${testProjectBId.slice(0, 6)}`,
          source_type: 'website',
          created_by: userBId,
        },
        {
          id: testPersonalProjectCId,
          organization_id: null,
          name: 'Personal Project User C',
          slug: `proj-user-c-${testPersonalProjectCId.slice(0, 6)}`,
          source_type: 'website',
          created_by: userCId,
        },
        {
          id: testPersonalProjectDId,
          organization_id: null,
          name: 'Personal Project User D',
          slug: `proj-user-d-${testPersonalProjectDId.slice(0, 6)}`,
          source_type: 'website',
          created_by: userDId,
        },
      ]);
      if (projErr) throw new Error(`Setup error (projects): ${sanitizeErrorMessage(projErr.message)}`);

      // Test Runs
      fixtureRegistry.recordTestRun(testRunAId);
      fixtureRegistry.recordTestRun(testRunBId);
      const { error: runErr } = await adminClient.from('test_runs').upsert([
        {
          id: testRunAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          trigger_type: 'manual',
          status: 'passed',
          created_by: userAId,
        },
        {
          id: testRunBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          trigger_type: 'manual',
          status: 'passed',
          created_by: userBId,
        },
      ]);
      if (runErr) throw new Error(`Setup error (test_runs): ${sanitizeErrorMessage(runErr.message)}`);

      // Issues
      fixtureRegistry.recordIssue(testIssueAId);
      fixtureRegistry.recordIssue(testIssueBId);
      const { error: issueErr } = await adminClient.from('issues').upsert([
        {
          id: testIssueAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          test_run_id: testRunAId,
          title: 'Issue Tenant A',
          severity: 'high',
          category: 'functional',
          status: 'open',
        },
        {
          id: testIssueBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          test_run_id: testRunBId,
          title: 'Issue Tenant B',
          severity: 'high',
          category: 'functional',
          status: 'open',
        },
      ]);
      if (issueErr) throw new Error(`Setup error (issues): ${sanitizeErrorMessage(issueErr.message)}`);

      // Notification Incidents
      fixtureRegistry.recordIncident(testIncidentAId);
      fixtureRegistry.recordIncident(testIncidentBId);
      const { error: incErr } = await adminClient.from('notification_incidents').upsert([
        {
          id: testIncidentAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          status: 'OPEN',
          severity: 'HIGH',
          title: 'Incident Tenant A',
          summary: 'Test summary A',
          fingerprint: `fp-a-${testIncidentAId.slice(0, 6)}`,
          primary_entity_type: 'project',
          primary_entity_id: testProjectAId,
        },
        {
          id: testIncidentBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          status: 'OPEN',
          severity: 'HIGH',
          title: 'Incident Tenant B',
          summary: 'Test summary B',
          fingerprint: `fp-b-${testIncidentBId.slice(0, 6)}`,
          primary_entity_type: 'project',
          primary_entity_id: testProjectBId,
        },
      ]);
      if (incErr) throw new Error(`Setup error (notification_incidents): ${sanitizeErrorMessage(incErr.message)}`);

      // Notification Preferences
      fixtureRegistry.recordPreference(testProjectAId);
      fixtureRegistry.recordPreference(testProjectBId);
      const { error: prefErr } = await adminClient.from('notification_preferences').upsert([
        {
          clerk_user_id: userAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          channel: 'EMAIL',
          frequency: 'IMMEDIATE',
          min_severity: 'HIGH',
          enabled: true,
        },
        {
          clerk_user_id: userBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          channel: 'EMAIL',
          frequency: 'DAILY_DIGEST',
          min_severity: 'MEDIUM',
          enabled: false,
        },
      ]);
      if (prefErr) throw new Error(`Setup error (notification_preferences): ${sanitizeErrorMessage(prefErr.message)}`);

      // Project Environments (for deployment boundary verification)
      fixtureRegistry.recordEnvironment(testEnvironmentAId);
      const { error: envErr } = await adminClient.from('project_environments').upsert([
        {
          id: testEnvironmentAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          name: 'Environment Tenant A',
          slug: `env-tenant-a-${testEnvironmentAId.slice(0, 6)}`,
          type: 'STAGING',
          base_url: 'https://staging.tenant-a.example.com',
          status: 'ACTIVE',
          health_status: 'HEALTHY',
        },
      ]);
      if (envErr) throw new Error(`Setup error (project_environments): ${sanitizeErrorMessage(envErr.message)}`);
    } catch (setupErr: any) {
      // Partial setup failure: cleanup already recorded resources and report both errors if rollback fails
      const sanitizedSetupMsg = sanitizeErrorMessage(setupErr?.message || String(setupErr));
      const rollback = await fixtureRegistry.cleanup(adminClient);
      if (!rollback.success) {
        throw new Error(
          `Fixture setup failed: ${sanitizedSetupMsg}. Rollback cleanup also failed: ${rollback.errors.join('; ')}`
        );
      }
      throw new Error(`Fixture setup failed: ${sanitizedSetupMsg}`);
    }
  });

  afterAll(async () => {
    if (!preflight.isReady || !adminClient) return;

    // Reliable cleanup & fail-closed verification
    const cleanupResult = await fixtureRegistry.cleanup(adminClient);
    const verification = await fixtureRegistry.verifyCleanedUp(adminClient);

    const failures: string[] = [];
    if (!cleanupResult.success) {
      failures.push(`Cleanup operations failed: ${cleanupResult.errors.join('; ')}`);
    }
    if (!verification.clean) {
      if (verification.verificationErrors.length > 0) {
        failures.push(`Verification queries failed: ${verification.verificationErrors.join('; ')}`);
      }
      if (verification.lingering.length > 0) {
        failures.push(`Lingering fixtures detected: ${verification.lingering.join('; ')}`);
      }
    }

    if (failures.length > 0) {
      throw new Error(`Post-test lifecycle failure:\n${failures.join('\n')}`);
    }
  });

  // ----------------------------------------------------------------------------
  // Scenario 1: Own-project, test runs, issues, and incidents access
  // ----------------------------------------------------------------------------
  it('1. Tenant A can access its own permitted project, test runs, issues, and incidents', async () => {
    const { data: projectA, error: pError } = await tenantAClient
      .from('projects')
      .select('*')
      .eq('id', testProjectAId)
      .maybeSingle();

    expect(pError).toBeNull();
    expect(projectA).not.toBeNull();
    expect(projectA?.id).toBe(testProjectAId);

    const { data: runs, error: rError } = await tenantAClient
      .from('test_runs')
      .select('*')
      .eq('project_id', testProjectAId);

    expect(rError).toBeNull();
    expect(runs).toHaveLength(1);
    expect(runs![0].id).toBe(testRunAId);

    const { data: issues, error: iError } = await tenantAClient
      .from('issues')
      .select('*')
      .eq('project_id', testProjectAId);

    expect(iError).toBeNull();
    expect(issues).toHaveLength(1);
    expect(issues![0].id).toBe(testIssueAId);

    const { data: incidents, error: incError } = await tenantAClient
      .from('notification_incidents')
      .select('*')
      .eq('project_id', testProjectAId);

    expect(incError).toBeNull();
    expect(incidents).toHaveLength(1);
    expect(incidents![0].id).toBe(testIncidentAId);
  });

  // ----------------------------------------------------------------------------
  // Scenario 2: Cross-organization project read and write denial
  // ----------------------------------------------------------------------------
  it('2. Tenant A cannot read or mutate Tenant B project', async () => {
    // Tenant B can read its own project
    const { data: tenantBProject, error: bReadErr } = await tenantBClient
      .from('projects')
      .select('*')
      .eq('id', testProjectBId)
      .maybeSingle();

    expect(bReadErr).toBeNull();
    expect(tenantBProject).not.toBeNull();
    expect(tenantBProject?.id).toBe(testProjectBId);

    // Read denial: RLS filters out rows where is_org_member is false
    const { data: projectB, error: readError } = await tenantAClient
      .from('projects')
      .select('*')
      .eq('id', testProjectBId)
      .maybeSingle();

    expect(readError).toBeNull();
    expect(projectB).toBeNull();

    // Write denial: RLS USING clause prevents updating rows belonging to other orgs
    const { data: updatedB, error: writeError } = await tenantAClient
      .from('projects')
      .update({ name: 'Hacked Project B' })
      .eq('id', testProjectBId)
      .select();

    expect(writeError).toBeNull();
    expect(updatedB).toHaveLength(0);

    // Verify record was untouched in database via admin client
    const { data: intactProject } = await adminClient
      .from('projects')
      .select('name')
      .eq('id', testProjectBId)
      .single();
    expect(intactProject?.name).toBe('Project Tenant B');
  });

  // ----------------------------------------------------------------------------
  // Scenario 3: Cross-project incident query and mutation denial
  // ----------------------------------------------------------------------------
  it('3. Cross-project incident query returns empty and mutation fails at project boundary', async () => {
    // Positive control: Tenant A can query its own permitted incident
    const { data: ownIncident, error: ownReadErr } = await tenantAClient
      .from('notification_incidents')
      .select('*')
      .eq('id', testIncidentAId)
      .eq('project_id', testProjectAId)
      .maybeSingle();

    expect(ownReadErr).toBeNull();
    expect(ownIncident).not.toBeNull();
    expect(ownIncident?.id).toBe(testIncidentAId);

    // Negative control: Cross-project incident query returns empty
    const { data: incident, error: readError } = await tenantAClient
      .from('notification_incidents')
      .select('*')
      .eq('id', testIncidentBId)
      .eq('project_id', testProjectAId)
      .maybeSingle();

    expect(readError).toBeNull();
    expect(incident).toBeNull();

    // Negative control: Mutation fails at cross-project boundary
    const { data: updated, error: updateError } = await tenantAClient
      .from('notification_incidents')
      .update({ status: 'RESOLVED' })
      .eq('id', testIncidentBId)
      .eq('project_id', testProjectAId)
      .select();

    expect(updateError).toBeNull();
    expect(updated).toHaveLength(0);

    // Verify status was not modified
    const { data: intactIncident, error: verifyErr } = await adminClient
      .from('notification_incidents')
      .select('status')
      .eq('id', testIncidentBId)
      .single();
    expect(verifyErr).toBeNull();
    expect(intactIncident?.status).toBe('OPEN');
  });

  // ----------------------------------------------------------------------------
  // Scenario 4: Personal-project isolation
  // ----------------------------------------------------------------------------
  it('4. Personal-workspace users cannot access another user personal project', async () => {
    // Positive control: User C can read its own personal project
    const { data: ownProject, error: ownErr } = await personalUserCClient
      .from('projects')
      .select('*')
      .eq('id', testPersonalProjectCId)
      .maybeSingle();

    expect(ownErr).toBeNull();
    expect(ownProject).not.toBeNull();
    expect(ownProject?.id).toBe(testPersonalProjectCId);

    // Positive control: User C can update its own personal project
    const { data: ownUpdated, error: ownUpErr } = await personalUserCClient
      .from('projects')
      .update({ name: 'Updated Personal Project C' })
      .eq('id', testPersonalProjectCId)
      .select();

    expect(ownUpErr).toBeNull();
    expect(ownUpdated).toHaveLength(1);
    expect(ownUpdated![0].name).toBe('Updated Personal Project C');

    // Negative control: User C cannot read User D's personal project
    const { data: otherProject, error: otherErr } = await personalUserCClient
      .from('projects')
      .select('*')
      .eq('id', testPersonalProjectDId)
      .maybeSingle();

    expect(otherErr).toBeNull();
    expect(otherProject).toBeNull();

    // Negative control: User C cannot update User D's personal project
    const { data: updatedOther, error: updateErr } = await personalUserCClient
      .from('projects')
      .update({ name: 'Tampered Personal Project' })
      .eq('id', testPersonalProjectDId)
      .select();

    expect(updateErr).toBeNull();
    expect(updatedOther).toHaveLength(0);
  });

  // ----------------------------------------------------------------------------
  // Scenario 5: Unauthorized insertion into other tenant projects rejected
  // ----------------------------------------------------------------------------
  it('5. Unauthorized users cannot insert incidents into other tenant projects', async () => {
    // Negative control: Unauthorized insert into Tenant B project rejected
    const { data, error } = await tenantAClient
      .from('notification_incidents')
      .insert({
        project_id: testProjectBId,
        organization_id: testOrgBId,
        status: 'OPEN',
        severity: 'CRITICAL',
        title: 'Injected Incident',
        summary: 'Attacker payload',
        fingerprint: 'fp-injected-rls-test',
        primary_entity_type: 'project',
        primary_entity_id: testProjectBId,
      })
      .select();

    expect(data).toBeNull();
    expect(error).not.toBeNull();
    // PostgreSQL RLS error code 42501 (insufficient_privilege)
    expect(error?.code).toBe('42501');

    // Verify incident was not created in Tenant B project
    const { data: existing, error: existErr } = await adminClient
      .from('notification_incidents')
      .select('id')
      .eq('fingerprint', 'fp-injected-rls-test');
    expect(existErr).toBeNull();
    expect(existing).toHaveLength(0);
  });

  // ----------------------------------------------------------------------------
  // Scenario 6: Notification preference isolation
  // ----------------------------------------------------------------------------
  it('6. Notification preferences cannot be read or changed across tenant boundaries', async () => {
    // Positive control: Tenant A reading its own preferences
    const { data: ownPrefs, error: ownReadErr } = await tenantAClient
      .from('notification_preferences')
      .select('*')
      .eq('clerk_user_id', userAId);

    expect(ownReadErr).toBeNull();
    expect(ownPrefs).toHaveLength(1);

    // Negative control: Tenant A reading User B's preferences
    const { data: userBPrefs, error: readErr } = await tenantAClient
      .from('notification_preferences')
      .select('*')
      .eq('clerk_user_id', userBId);

    expect(readErr).toBeNull();
    expect(userBPrefs).toHaveLength(0);

    // Negative control: Tenant A updating User B's preferences
    const { data: updated, error: updateErr } = await tenantAClient
      .from('notification_preferences')
      .update({ enabled: true })
      .eq('clerk_user_id', userBId)
      .select();

    expect(updateErr).toBeNull();
    expect(updated).toHaveLength(0);

    // Verify User B's preference is still disabled
    const { data: intactPref, error: intactErr } = await adminClient
      .from('notification_preferences')
      .select('enabled')
      .eq('clerk_user_id', userBId)
      .single();
    expect(intactErr).toBeNull();
    expect(intactPref?.enabled).toBe(false);
  });

  // ----------------------------------------------------------------------------
  // Scenario 7: Cross-organization test runs and issues isolation
  // ----------------------------------------------------------------------------
  it('7. Tenant A cannot view or mutate Tenant B test runs and issues', async () => {
    // Positive control: Tenant B reading its own test runs and issues
    const { data: ownRunsB, error: ownRunsErr } = await tenantBClient
      .from('test_runs')
      .select('*')
      .eq('project_id', testProjectBId);
    expect(ownRunsErr).toBeNull();
    expect(ownRunsB).toHaveLength(1);

    const { data: ownIssuesB, error: ownIssuesErr } = await tenantBClient
      .from('issues')
      .select('*')
      .eq('project_id', testProjectBId);
    expect(ownIssuesErr).toBeNull();
    expect(ownIssuesB).toHaveLength(1);

    // Negative control: Tenant A reading Tenant B test runs
    const { data: runsB, error: runsErr } = await tenantAClient
      .from('test_runs')
      .select('*')
      .eq('project_id', testProjectBId);

    expect(runsErr).toBeNull();
    expect(runsB).toHaveLength(0);

    // Negative control: Tenant A reading Tenant B issues
    const { data: issuesB, error: issuesErr } = await tenantAClient
      .from('issues')
      .select('*')
      .eq('project_id', testProjectBId);

    expect(issuesErr).toBeNull();
    expect(issuesB).toHaveLength(0);

    // Negative control: Tenant A inserting a test run into Tenant B project
    const { data: insertedRun, error: insertRunErr } = await tenantAClient
      .from('test_runs')
      .insert({
        project_id: testProjectBId,
        organization_id: testOrgBId,
        trigger_type: 'manual',
        status: 'queued',
        created_by: userAId,
      })
      .select();

    expect(insertedRun).toBeNull();
    expect(insertRunErr).not.toBeNull();
    // PostgreSQL RLS error code 42501 (insufficient_privilege)
    expect(insertRunErr?.code).toBe('42501');
  });

  // ----------------------------------------------------------------------------
  // Scenario 8: Organization membership and organization entity privacy
  // ----------------------------------------------------------------------------
  it('8. Organization memberships and organization records cannot be viewed across tenant boundaries', async () => {
    // Positive control: Tenant A can read its own membership and organization
    const { data: ownMemA, error: ownMemErr } = await tenantAClient
      .from('organization_memberships')
      .select('*')
      .eq('organization_id', testOrgAId);
    expect(ownMemErr).toBeNull();
    expect(ownMemA).toHaveLength(1);
    expect(ownMemA![0].clerk_user_id).toBe(userAId);

    const { data: ownOrgA, error: ownOrgErr } = await tenantAClient
      .from('organizations')
      .select('*')
      .eq('id', testOrgAId)
      .maybeSingle();
    expect(ownOrgErr).toBeNull();
    expect(ownOrgA).not.toBeNull();
    expect(ownOrgA?.id).toBe(testOrgAId);

    // Negative control: Tenant A reading Tenant B memberships
    const { data: membershipsB, error: memErr } = await tenantAClient
      .from('organization_memberships')
      .select('*')
      .eq('organization_id', testOrgBId);

    expect(memErr).toBeNull();
    expect(membershipsB).toHaveLength(0);

    // Negative control: Tenant A reading Tenant B organization
    const { data: orgB, error: orgBErr } = await tenantAClient
      .from('organizations')
      .select('*')
      .eq('id', testOrgBId)
      .maybeSingle();

    expect(orgBErr).toBeNull();
    expect(orgB).toBeNull();
  });

  // ----------------------------------------------------------------------------
  // Scenario 9: Unauthenticated requests completely denied by RLS
  // ----------------------------------------------------------------------------
  it('9. Unauthenticated requests are completely rejected by RLS across all resources', async () => {
    const { data: projects, error: pErr } = await unauthenticatedClient
      .from('projects')
      .select('*')
      .eq('id', testProjectAId);

    expect(pErr).toBeNull();
    expect(projects).toHaveLength(0);

    const { data: incidents, error: incErr } = await unauthenticatedClient
      .from('notification_incidents')
      .select('*')
      .eq('id', testIncidentAId);

    expect(incErr).toBeNull();
    expect(incidents).toHaveLength(0);

    const { data: preferences, error: prefErr } = await unauthenticatedClient
      .from('notification_preferences')
      .select('*')
      .eq('project_id', testProjectAId);

    expect(prefErr).toBeNull();
    expect(preferences).toHaveLength(0);

    const { data: runs, error: rErr } = await unauthenticatedClient
      .from('test_runs')
      .select('*')
      .eq('id', testRunAId);

    expect(rErr).toBeNull();
    expect(runs).toHaveLength(0);

    const { data: issues, error: iErr } = await unauthenticatedClient
      .from('issues')
      .select('*')
      .eq('id', testIssueAId);

    expect(iErr).toBeNull();
    expect(issues).toHaveLength(0);

    const { data: memberships, error: memErr } = await unauthenticatedClient
      .from('organization_memberships')
      .select('*')
      .eq('organization_id', testOrgAId);

    expect(memErr).toBeNull();
    expect(memberships).toHaveLength(0);

    const { data: orgs, error: orgErr } = await unauthenticatedClient
      .from('organizations')
      .select('*')
      .eq('id', testOrgAId);

    expect(orgErr).toBeNull();
    expect(orgs).toHaveLength(0);
  });

  // ----------------------------------------------------------------------------
  // Scenario 10: Projects ownership transition & personal workspace updates (SEC-VULN-02)
  // ----------------------------------------------------------------------------
  it('10. Projects cannot be detached to personal workspace; legitimate personal updates succeed', async () => {
    // Negative control: Attempting to detach an organization project to personal workspace (organization_id -> NULL)
    // is strictly rejected by the project ownership transition trigger and RLS WITH CHECK policy.
    const { data: updatedOrgProj, error: orgProjErr } = await tenantAClient
      .from('projects')
      .update({ organization_id: null })
      .eq('id', testProjectAId)
      .select();

    expect(orgProjErr).not.toBeNull();
    // PostgreSQL insufficient_privilege / trigger rejection error code 42501
    expect(orgProjErr?.code).toBe('42501');
    expect(updatedOrgProj).toBeNull();

    // Verify database state: project still belongs to testOrgAId
    const { data: intactOrgProject, error: verifyOrgErr } = await adminClient
      .from('projects')
      .select('organization_id')
      .eq('id', testProjectAId)
      .single();
    expect(verifyOrgErr).toBeNull();
    expect(intactOrgProject?.organization_id).toBe(testOrgAId);

    // Positive control: Personal workspace owner can legitimately update their personal project
    const { data: updatedPersonal, error: personalErr } = await personalUserCClient
      .from('projects')
      .update({ name: 'Updated Personal Project Name' })
      .eq('id', testPersonalProjectCId)
      .select();

    expect(personalErr).toBeNull();
    expect(updatedPersonal).toHaveLength(1);
    expect(updatedPersonal![0].name).toBe('Updated Personal Project Name');

    // Verify personal project update in database
    const { data: verifiedPersonal, error: verifyPersErr } = await adminClient
      .from('projects')
      .select('name')
      .eq('id', testPersonalProjectCId)
      .single();
    expect(verifyPersErr).toBeNull();
    expect(verifiedPersonal?.name).toBe('Updated Personal Project Name');
  });

  // ----------------------------------------------------------------------------
  // Scenario 11: Test run creator identity spoofing strictly rejected (SEC-GAP-03)
  // ----------------------------------------------------------------------------
  it('11. Test run creator identity spoofing (created_by != sub) is strictly rejected on INSERT', async () => {
    const spoofedRunId = crypto.randomUUID();

    // Negative control: Tenant A attempts to insert a test run claiming created_by = userBId
    const { data: spoofedRun, error: spoofErr } = await tenantAClient
      .from('test_runs')
      .insert({
        id: spoofedRunId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        trigger_type: 'manual',
        status: 'queued',
        created_by: userBId,
      })
      .select();

    expect(spoofedRun).toBeNull();
    expect(spoofErr).not.toBeNull();
    expect(spoofErr?.code).toBe('42501');

    // Verify spoofed test run was not created
    const { data: existingSpoof, error: verifySpoofErr } = await adminClient
      .from('test_runs')
      .select('id')
      .eq('id', spoofedRunId);
    expect(verifySpoofErr).toBeNull();
    expect(existingSpoof).toHaveLength(0);

    // Positive control: Tenant A inserting with authentic created_by = userAId succeeds
    const legitimateRunId = crypto.randomUUID();
    fixtureRegistry.recordTestRun(legitimateRunId);

    const { data: legitimateRun, error: legitErr } = await tenantAClient
      .from('test_runs')
      .insert({
        id: legitimateRunId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        trigger_type: 'manual',
        status: 'queued',
        created_by: userAId,
      })
      .select();

    expect(legitErr).toBeNull();
    expect(legitimateRun).toHaveLength(1);

    // Verify legitimate test run exists with authentic created_by
    const { data: verifiedLegit, error: verifyLegitErr } = await adminClient
      .from('test_runs')
      .select('id, created_by')
      .eq('id', legitimateRunId)
      .single();
    expect(verifyLegitErr).toBeNull();
    expect(verifiedLegit?.created_by).toBe(userAId);
  });

  // ----------------------------------------------------------------------------
  // Scenario 12: Test run cross-tenant project/organization mismatch (SEC-GAP-01)
  // ----------------------------------------------------------------------------
  it('12. Test run project/organization mismatch is strictly rejected on INSERT and UPDATE', async () => {
    const mismatchedRunId = crypto.randomUUID();

    // Negative control (INSERT): Tenant A attempts to insert a test run claiming organization_id = testOrgAId
    // but project_id = testProjectBId (belonging to Tenant B).
    const { data: mismatchedRun, error: mismatchErr } = await tenantAClient
      .from('test_runs')
      .insert({
        id: mismatchedRunId,
        organization_id: testOrgAId,
        project_id: testProjectBId,
        trigger_type: 'manual',
        status: 'queued',
        created_by: userAId,
      })
      .select();

    expect(mismatchedRun).toBeNull();
    expect(mismatchErr).not.toBeNull();
    expect(mismatchErr?.code).toBe('42501');

    // Verify mismatched run was not inserted
    const { data: existingMismatch, error: verifyMismatchErr } = await adminClient
      .from('test_runs')
      .select('id')
      .eq('id', mismatchedRunId);
    expect(verifyMismatchErr).toBeNull();
    expect(existingMismatch).toHaveLength(0);

    // Negative control (UPDATE): Tenant A attempts to update existing testRunAId to point to testProjectBId
    const { data: updatedRun } = await tenantAClient
      .from('test_runs')
      .update({ project_id: testProjectBId })
      .eq('id', testRunAId)
      .select();

    expect(updatedRun === null || (updatedRun && updatedRun.length === 0)).toBe(true);

    // Verify testRunAId project remains testProjectAId
    const { data: intactRun, error: verifyIntactErr } = await adminClient
      .from('test_runs')
      .select('project_id')
      .eq('id', testRunAId)
      .single();
    expect(verifyIntactErr).toBeNull();
    expect(intactRun?.project_id).toBe(testProjectAId);
  });

  // ----------------------------------------------------------------------------
  // Scenario 13: Deployments cross-tenant project/organization mismatch (SEC-GAP-01)
  // ----------------------------------------------------------------------------
  it('13. Deployment project/organization mismatch is strictly rejected on INSERT and UPDATE', async () => {
    const mismatchedDepId = crypto.randomUUID();

    // Negative control (INSERT): Tenant A attempts to insert deployment with mismatched project
    const { data: mismatchedDep, error: depErr } = await tenantAClient
      .from('deployments')
      .insert({
        id: mismatchedDepId,
        organization_id: testOrgAId,
        project_id: testProjectBId,
        environment_id: testEnvironmentAId,
        commit_sha: 'commit123456',
        provider: 'GENERIC',
        status: 'QUEUED',
        trigger: 'MANUAL',
      })
      .select();

    expect(mismatchedDep).toBeNull();
    expect(depErr).not.toBeNull();
    expect(depErr?.code).toBe('42501');

    // Verify deployment was not created
    const { data: existingDep, error: verifyDepErr } = await adminClient
      .from('deployments')
      .select('id')
      .eq('id', mismatchedDepId);
    expect(verifyDepErr).toBeNull();
    expect(existingDep).toHaveLength(0);

    // Positive control (INSERT): Tenant A inserts matching deployment
    const validDepId = crypto.randomUUID();
    fixtureRegistry.recordDeployment(validDepId);

    const { data: validDep, error: validDepErr } = await tenantAClient
      .from('deployments')
      .insert({
        id: validDepId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        environment_id: testEnvironmentAId,
        commit_sha: 'commit123456',
        provider: 'GENERIC',
        status: 'QUEUED',
        trigger: 'MANUAL',
      })
      .select();

    expect(validDepErr).toBeNull();
    expect(validDep).toHaveLength(1);

    // Negative control (UPDATE): Tenant A attempts to mutate deployment project_id to foreign project
    const { data: updatedDep } = await tenantAClient
      .from('deployments')
      .update({ project_id: testProjectBId })
      .eq('id', validDepId)
      .select();

    expect(updatedDep === null || (updatedDep && updatedDep.length === 0)).toBe(true);

    // Verify deployment project_id remains testProjectAId
    const { data: intactDep, error: verifyIntactDepErr } = await adminClient
      .from('deployments')
      .select('project_id, organization_id')
      .eq('id', validDepId)
      .single();
    expect(verifyIntactDepErr).toBeNull();
    expect(intactDep?.project_id).toBe(testProjectAId);
    expect(intactDep?.organization_id).toBe(testOrgAId);
  });

  // ----------------------------------------------------------------------------
  // Scenario 14: Notification incidents cross-tenant organization reassignment (SEC-VULN-01)
  // ----------------------------------------------------------------------------
  it('14. Notification incident cross-tenant organization reassignment is rejected on UPDATE', async () => {
    // Negative control: Tenant A attempts to reassign incident to Tenant B organization
    const { data: reassignedInc } = await tenantAClient
      .from('notification_incidents')
      .update({ organization_id: testOrgBId })
      .eq('id', testIncidentAId)
      .select();

    expect(reassignedInc === null || (reassignedInc && reassignedInc.length === 0)).toBe(true);

    // Verify incident organization_id in database is unchanged
    const { data: intactInc, error: verifyIntactIncErr } = await adminClient
      .from('notification_incidents')
      .select('organization_id')
      .eq('id', testIncidentAId)
      .single();
    expect(verifyIntactIncErr).toBeNull();
    expect(intactInc?.organization_id).toBe(testOrgAId);

    // Positive control: Tenant A legitimately updates incident status/summary
    const { data: updatedInc, error: updateIncErr } = await tenantAClient
      .from('notification_incidents')
      .update({ summary: 'Updated Tenant A Incident Summary' })
      .eq('id', testIncidentAId)
      .select();

    expect(updateIncErr).toBeNull();
    expect(updatedInc).toHaveLength(1);

    // Verify update persisted
    const { data: verifiedInc, error: verifyIncErr } = await adminClient
      .from('notification_incidents')
      .select('summary')
      .eq('id', testIncidentAId)
      .single();
    expect(verifyIncErr).toBeNull();
    expect(verifiedInc?.summary).toBe('Updated Tenant A Incident Summary');
  });

  // ----------------------------------------------------------------------------
  // Scenario 15: Release gate policies project/organization mismatch (SEC-GAP-02)
  // ----------------------------------------------------------------------------
  it('15. Release gate policy project/organization mismatch is strictly rejected on INSERT and UPDATE', async () => {
    const mismatchedPolicyId = crypto.randomUUID();

    // Negative control (INSERT): Tenant A attempts to insert policy with organization_id = testOrgAId and project_id = testProjectBId
    const { data: mismatchedPol, error: polErr } = await tenantAClient
      .from('release_gate_policies')
      .insert({
        id: mismatchedPolicyId,
        organization_id: testOrgAId,
        project_id: testProjectBId,
        name: 'Mismatched Policy',
        version: '1.0.0',
        rules: [],
      })
      .select();

    expect(mismatchedPol).toBeNull();
    expect(polErr).not.toBeNull();
    expect(polErr?.code).toBe('42501');

    // Verify policy was not created
    const { data: existingPol, error: verifyPolErr } = await adminClient
      .from('release_gate_policies')
      .select('id')
      .eq('id', mismatchedPolicyId);
    expect(verifyPolErr).toBeNull();
    expect(existingPol).toHaveLength(0);

    // Positive control (INSERT): Tenant A inserts matching release gate policy
    const validPolicyId = crypto.randomUUID();
    fixtureRegistry.recordReleaseGatePolicy(validPolicyId);

    const { data: validPol, error: validPolErr } = await tenantAClient
      .from('release_gate_policies')
      .insert({
        id: validPolicyId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        name: 'Valid Gate Policy A',
        version: '1.0.0',
        rules: [],
      })
      .select();

    expect(validPolErr).toBeNull();
    expect(validPol).toHaveLength(1);

    // Negative control (UPDATE): Tenant A attempts to update policy to foreign project
    const { data: updatedPol } = await tenantAClient
      .from('release_gate_policies')
      .update({ project_id: testProjectBId })
      .eq('id', validPolicyId)
      .select();

    expect(updatedPol === null || (updatedPol && updatedPol.length === 0)).toBe(true);

    // Verify policy in database is unchanged
    const { data: intactPol, error: verifyIntactPolErr } = await adminClient
      .from('release_gate_policies')
      .select('project_id, organization_id')
      .eq('id', validPolicyId)
      .single();
    expect(verifyIntactPolErr).toBeNull();
    expect(intactPol?.project_id).toBe(testProjectAId);
    expect(intactPol?.organization_id).toBe(testOrgAId);
  });
});
