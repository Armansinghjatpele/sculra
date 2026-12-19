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
  queryLocalSecurityCatalogAudit,
  signHs256Jwt,
  DEFAULT_LOCAL_JWT_SECRET,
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
  let tenantAMemberClient: SupabaseClient | null = null;
  let tenantBClient: SupabaseClient;
  let personalUserCClient: SupabaseClient;
  let personalUserDClient: SupabaseClient | null = null;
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
  const testEnvironmentBId = crypto.randomUUID();
  const testPersonalEnvironmentCId = crypto.randomUUID();
  const testCredentialAId = crypto.randomUUID();
  const testCredentialBId = crypto.randomUUID();
  const testCredentialSecretAId = crypto.randomUUID();
  const testCredentialSecretBId = crypto.randomUUID();
  const testCredentialRotationAId = crypto.randomUUID();
  const testCredentialRotationBId = crypto.randomUUID();
  const testCredentialAccessLogAId = crypto.randomUUID();
  const testCredentialAccessLogBId = crypto.randomUUID();

  // Extract authentic Clerk user identifiers from validated JWT claims (no fallback to synthetic orgs)
  const userAId = preflight.config?.tenantA.sub || '';
  const userAMemberId = `user_local_member_a_${crypto.randomUUID().slice(0, 8)}`;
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

    if (preflight.config.userD?.jwt || preflight.config.isLocal) {
      const userDJwt =
        preflight.config.userD?.jwt ||
        signHs256Jwt(
          {
            sub: userDId,
            role: 'authenticated',
            aud: 'authenticated',
            app_metadata: { provider: 'clerk' },
            exp: Math.floor(Date.now() / 1000) + 86400,
            iat: Math.floor(Date.now() / 1000),
          },
          process.env.LOCAL_SUPABASE_JWT_SECRET?.trim() ||
            process.env.SUPABASE_JWT_SECRET?.trim() ||
            DEFAULT_LOCAL_JWT_SECRET
        );
      personalUserDClient = createClient(url, anonKey, {
        auth: { persistSession: false },
        global: {
          headers: {
            Authorization: `Bearer ${userDJwt}`,
          },
        },
      });
    }

    if (preflight.config.isLocal) {
      const localSecret =
        process.env.LOCAL_SUPABASE_JWT_SECRET?.trim() ||
        process.env.SUPABASE_JWT_SECRET?.trim() ||
        DEFAULT_LOCAL_JWT_SECRET;
      const now = Math.floor(Date.now() / 1000);
      const memberJwt = signHs256Jwt(
        {
          sub: userAMemberId,
          org_id: tenantA.orgId,
          role: 'authenticated',
          aud: 'authenticated',
          app_metadata: { provider: 'clerk' },
          exp: now + 86400,
          iat: now,
        },
        localSecret
      );
      tenantAMemberClient = createClient(url, anonKey, {
        auth: { persistSession: false },
        global: {
          headers: {
            Authorization: `Bearer ${memberJwt}`,
          },
        },
      });
    }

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

      // Project Environments (for deployment and release boundary verification)
      fixtureRegistry.recordEnvironment(testEnvironmentAId);
      fixtureRegistry.recordEnvironment(testEnvironmentBId);
      fixtureRegistry.recordEnvironment(testPersonalEnvironmentCId);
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
        {
          id: testEnvironmentBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          name: 'Environment Tenant B',
          slug: `env-tenant-b-${testEnvironmentBId.slice(0, 6)}`,
          type: 'STAGING',
          base_url: 'https://staging.tenant-b.example.com',
          status: 'ACTIVE',
          health_status: 'HEALTHY',
        },
        {
          id: testPersonalEnvironmentCId,
          organization_id: null,
          project_id: testPersonalProjectCId,
          name: 'Environment Personal C',
          slug: `env-personal-c-${testPersonalEnvironmentCId.slice(0, 6)}`,
          type: 'STAGING',
          base_url: 'https://staging.personal-c.example.com',
          status: 'ACTIVE',
          health_status: 'HEALTHY',
        },
      ]);
      if (envErr) throw new Error(`Setup error (project_environments): ${sanitizeErrorMessage(envErr.message)}`);

      // Tier 1: Disposable Credential Vault Fixtures (synthetic values only)
      fixtureRegistry.recordCredentialRecord(testCredentialAId);
      fixtureRegistry.recordCredentialRecord(testCredentialBId);
      const { error: credErr } = await adminClient.from('credential_records').upsert([
        {
          id: testCredentialAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          provider: 'GITHUB',
          credential_type: 'GITHUB_TOKEN',
          display_name: 'Tenant A Synthetic Credential',
          status: 'ACTIVE',
          scope: 'READ_ONLY',
          created_by: userAId,
        },
        {
          id: testCredentialBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          provider: 'OPENAI',
          credential_type: 'OPENAI_API_KEY',
          display_name: 'Tenant B Synthetic Credential',
          status: 'ACTIVE',
          scope: 'READ_ONLY',
          created_by: userBId,
        },
      ]);
      if (credErr) throw new Error(`Setup error (credential_records): ${sanitizeErrorMessage(credErr.message)}`);

      fixtureRegistry.recordCredentialSecret(testCredentialSecretAId);
      fixtureRegistry.recordCredentialSecret(testCredentialSecretBId);
      const { error: secretErr } = await adminClient.from('credential_secrets').upsert([
        {
          id: testCredentialSecretAId,
          credential_id: testCredentialAId,
          encrypted_data: 'disposable_synthetic_ciphertext_a',
          iv: 'disposable_iv_a',
          auth_tag: 'disposable_tag_a',
          key_version: 'v1',
          algorithm: 'AES-256-GCM',
        },
        {
          id: testCredentialSecretBId,
          credential_id: testCredentialBId,
          encrypted_data: 'disposable_synthetic_ciphertext_b',
          iv: 'disposable_iv_b',
          auth_tag: 'disposable_tag_b',
          key_version: 'v1',
          algorithm: 'AES-256-GCM',
        },
      ]);
      if (secretErr) throw new Error(`Setup error (credential_secrets): ${sanitizeErrorMessage(secretErr.message)}`);

      fixtureRegistry.recordCredentialRotation(testCredentialRotationAId);
      fixtureRegistry.recordCredentialRotation(testCredentialRotationBId);
      const { error: rotErr } = await adminClient.from('credential_rotations').upsert([
        {
          id: testCredentialRotationAId,
          credential_id: testCredentialAId,
          old_key_version: 'v1',
          new_key_version: 'v2',
          initiated_by: userAId,
          status: 'COMPLETED',
        },
        {
          id: testCredentialRotationBId,
          credential_id: testCredentialBId,
          old_key_version: 'v1',
          new_key_version: 'v2',
          initiated_by: userBId,
          status: 'COMPLETED',
        },
      ]);
      if (rotErr) throw new Error(`Setup error (credential_rotations): ${sanitizeErrorMessage(rotErr.message)}`);

      fixtureRegistry.recordCredentialAccessLog(testCredentialAccessLogAId);
      fixtureRegistry.recordCredentialAccessLog(testCredentialAccessLogBId);
      const { error: logErr } = await adminClient.from('credential_access_logs').upsert([
        {
          id: testCredentialAccessLogAId,
          credential_id: testCredentialAId,
          actor_type: 'SERVICE',
          actor_id: 'worker_test_a',
          service_identity: 'sculra-worker',
          purpose: 'TEST_EXECUTION',
          provider: 'GITHUB',
          result: 'SUCCESS',
        },
        {
          id: testCredentialAccessLogBId,
          credential_id: testCredentialBId,
          actor_type: 'SERVICE',
          actor_id: 'worker_test_b',
          service_identity: 'sculra-worker',
          purpose: 'TEST_EXECUTION',
          provider: 'OPENAI',
          result: 'SUCCESS',
        },
      ]);
      if (logErr) throw new Error(`Setup error (credential_access_logs): ${sanitizeErrorMessage(logErr.message)}`);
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

  // ============================================================================
  // TIER 1 — CREDENTIALS & SECRETS ISOLATION (PROMPT 82)
  // ============================================================================
  describe('Tier 1 — Credentials & Secrets RLS', () => {
    beforeAll(async () => {
      if (!tenantAMemberClient) return;
      fixtureRegistry.recordMembership(testOrgAId, userAMemberId);
      const { error: memErr } = await adminClient.from('organization_memberships').upsert([
        { organization_id: testOrgAId, clerk_user_id: userAMemberId, role: 'developer', status: 'active' },
      ]);
      if (memErr) throw new Error(`Setup error (member organization_memberships): ${sanitizeErrorMessage(memErr.message)}`);
    });

    // --------------------------------------------------------------------------
    // Scenario 16: Credential records & credential_secrets confidentiality & RBAC
    // --------------------------------------------------------------------------
    it('16. Credential records and secret envelopes enforce cross-tenant isolation, RBAC, and service-role-only secrets access', async () => {
    // Positive control: Org A admin & non-admin member can view safe credential metadata in their org
    const { data: ownCredA, error: ownCredErr } = await tenantAClient
      .from('credential_records')
      .select('id, organization_id, project_id, display_name, status')
      .eq('id', testCredentialAId)
      .maybeSingle();
    expect(ownCredErr).toBeNull();
    expect(ownCredA?.id).toBe(testCredentialAId);

    if (tenantAMemberClient) {
      const { data: memberCredA, error: memberReadErr } = await tenantAMemberClient
        .from('credential_records')
        .select('id, organization_id')
        .eq('id', testCredentialAId)
        .maybeSingle();
      expect(memberReadErr).toBeNull();
      expect(memberCredA?.id).toBe(testCredentialAId);
    }

    // Positive control: Service-role backend can read credential_secrets (check existence without printing envelope)
    const { data: svcSecrets, error: svcSecretErr } = await adminClient
      .from('credential_secrets')
      .select('id, credential_id, key_version, algorithm')
      .eq('credential_id', testCredentialAId);
    expect(svcSecretErr).toBeNull();
    expect(svcSecrets).toHaveLength(1);

    // Positive control: Org A admin can create, update, and delete its own disposable credential record
    const disposableCredId = crypto.randomUUID();
    fixtureRegistry.recordCredentialRecord(disposableCredId);
    const { data: createdCred, error: createCredErr } = await tenantAClient
      .from('credential_records')
      .insert({
        id: disposableCredId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        provider: 'GENERIC_HTTP',
        credential_type: 'API_KEY',
        display_name: 'Disposable Tenant A Credential',
        created_by: userAId,
      })
      .select('id, display_name');
    expect(createCredErr).toBeNull();
    expect(createdCred).toHaveLength(1);

    const { data: updatedOwnCred, error: updateOwnErr } = await tenantAClient
      .from('credential_records')
      .update({ display_name: 'Updated Disposable Credential' })
      .eq('id', disposableCredId)
      .select('id, display_name');
    expect(updateOwnErr).toBeNull();
    expect(updatedOwnCred).toHaveLength(1);
    expect(updatedOwnCred![0].display_name).toBe('Updated Disposable Credential');

    const { error: deleteOwnErr } = await tenantAClient
      .from('credential_records')
      .delete()
      .eq('id', disposableCredId);
    expect(deleteOwnErr).toBeNull();

    // Positive control: Org A admin can create org-wide credential with project_id = null
    const orgWideCredId = crypto.randomUUID();
    fixtureRegistry.recordCredentialRecord(orgWideCredId);
    const { data: orgWideCred, error: orgWideErr } = await tenantAClient
      .from('credential_records')
      .insert({
        id: orgWideCredId,
        organization_id: testOrgAId,
        project_id: null,
        provider: 'OPENAI',
        credential_type: 'OPENAI_API_KEY',
        display_name: 'Org-Wide Synthetic Credential',
        created_by: userAId,
      })
      .select('id, project_id');
    expect(orgWideErr).toBeNull();
    expect(orgWideCred).toHaveLength(1);
    expect(orgWideCred![0].project_id).toBeNull();

    // Negative control: Cross-tenant confidentiality (Tenant A and Personal User C cannot read Tenant B or Org A)
    const { data: crossCredB, error: crossReadErr } = await tenantAClient
      .from('credential_records')
      .select('id')
      .eq('id', testCredentialBId);
    expect(crossReadErr).toBeNull();
    expect(crossCredB).toHaveLength(0);

    const { data: personalCredA, error: personalReadErr } = await personalUserCClient
      .from('credential_records')
      .select('id')
      .in('id', [testCredentialAId, testCredentialBId]);
    expect(personalReadErr).toBeNull();
    expect(personalCredA).toHaveLength(0);

    // Personal workspace credential insert is denied by current org-scoped policy
    const personalAttemptId = crypto.randomUUID();
    fixtureRegistry.recordCredentialRecord(personalAttemptId);
    const { data: personalInsertData, error: personalInsertErr } = await personalUserCClient
      .from('credential_records')
      .insert({
        id: personalAttemptId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        provider: 'GENERIC_HTTP',
        credential_type: 'API_KEY',
        display_name: 'Personal Credential Attempt',
        created_by: userCId,
      })
      .select('id');
    expect(personalInsertData).toBeNull();
    expect(personalInsertErr?.code).toBe('42501');

    // Confidentiality of credential_secrets: even Org A admin, developer, Tenant B, Personal User C, and anon are denied
    for (const client of [tenantAClient, tenantBClient, personalUserCClient, unauthenticatedClient]) {
      const { data: leakedSecrets, error: secReadErr } = await client
        .from('credential_secrets')
        .select('id, credential_id')
        .in('credential_id', [testCredentialAId, testCredentialBId]);
      expect(secReadErr).toBeNull();
      expect(leakedSecrets).toHaveLength(0);
    }

    const injectedSecretId = crypto.randomUUID();
    fixtureRegistry.recordCredentialSecret(injectedSecretId);
    const { data: injectedSecret, error: injectSecErr } = await tenantAClient
      .from('credential_secrets')
      .insert({
        id: injectedSecretId,
        credential_id: testCredentialAId,
        encrypted_data: 'unauthorized_overwrite',
        iv: 'iv_bad',
        auth_tag: 'tag_bad',
      })
      .select('id');
    expect(injectedSecret).toBeNull();
    expect(injectSecErr?.code).toBe('42501');

    // Negative control: Cross-tenant update/delete and org reassignment rejected
    const { data: crossUpdatedCred, error: crossUpErr } = await tenantAClient
      .from('credential_records')
      .update({ display_name: 'Tampered Tenant B Cred' })
      .eq('id', testCredentialBId)
      .select('id');
    expect(crossUpErr).toBeNull();
    expect(crossUpdatedCred).toHaveLength(0);

    const { data: crossDeletedCred, error: crossDelErr } = await tenantAClient
      .from('credential_records')
      .delete()
      .eq('id', testCredentialBId)
      .select('id');
    expect(crossDelErr).toBeNull();
    expect(crossDeletedCred).toHaveLength(0);

    const { data: reassignedCred } = await tenantAClient
      .from('credential_records')
      .update({ organization_id: testOrgBId })
      .eq('id', testCredentialAId)
      .select('id');
    expect(reassignedCred === null || reassignedCred.length === 0).toBe(true);

    // Negative control: Non-admin member cannot mutate credential_records in own org
    if (tenantAMemberClient) {
      const memberAttemptId = crypto.randomUUID();
      fixtureRegistry.recordCredentialRecord(memberAttemptId);
      const { data: memberIns, error: memberInsErr } = await tenantAMemberClient
        .from('credential_records')
        .insert({
          id: memberAttemptId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          provider: 'GITHUB',
          credential_type: 'API_KEY',
          display_name: 'Member Attempt',
          created_by: userAMemberId,
        })
        .select('id');
      expect(memberIns).toBeNull();
      expect(memberInsErr?.code).toBe('42501');

      const { data: memberUp, error: memberUpErr } = await tenantAMemberClient
        .from('credential_records')
        .update({ display_name: 'Member Tampered' })
        .eq('id', testCredentialAId)
        .select('id');
      expect(memberUpErr).toBeNull();
      expect(memberUp).toHaveLength(0);
    }

    // Verify intact DB state via adminClient
    const { data: intactB } = await adminClient
      .from('credential_records')
      .select('display_name, organization_id')
      .eq('id', testCredentialBId)
      .single();
    expect(intactB?.display_name).toBe('Tenant B Synthetic Credential');
    expect(intactB?.organization_id).toBe(testOrgBId);

    const { data: intactA } = await adminClient
      .from('credential_records')
      .select('display_name, organization_id')
      .eq('id', testCredentialAId)
      .single();
    expect(intactA?.display_name).toBe('Tenant A Synthetic Credential');
    expect(intactA?.organization_id).toBe(testOrgAId);
  });

  // ----------------------------------------------------------------------------
  // Scenario 17: Credential records project/organization cross-tenant alignment
  // ----------------------------------------------------------------------------
  it('17. Credential records cannot reference a project belonging to another organization', async () => {
    const mismatchedCredId = crypto.randomUUID();
    const disposableValidCredId = crypto.randomUUID();
    fixtureRegistry.recordCredentialRecord(mismatchedCredId);
    fixtureRegistry.recordCredentialRecord(disposableValidCredId);

    // Execute INSERT mismatch
    const { data: insertedMismatch, error: insertMismatchErr } = await tenantAClient
      .from('credential_records')
      .insert({
        id: mismatchedCredId,
        organization_id: testOrgAId,
        project_id: testProjectBId,
        provider: 'GITHUB',
        credential_type: 'GITHUB_TOKEN',
        display_name: 'Cross-Tenant Project Mismatch Credential',
        created_by: userAId,
      })
      .select('id');

    // Check if Tenant B can read the mismatched credential metadata via project_id SELECT policy
    const { data: leakedToB } = await tenantBClient
      .from('credential_records')
      .select('id')
      .eq('id', mismatchedCredId);

    // Execute UPDATE mismatch on a disposable Org A credential
    await adminClient.from('credential_records').insert({
      id: disposableValidCredId,
      organization_id: testOrgAId,
      project_id: testProjectAId,
      provider: 'GITHUB',
      credential_type: 'GITHUB_TOKEN',
      display_name: 'Disposable Valid Cred A',
      created_by: userAId,
    });

    const { data: updatedMismatch, error: updateMismatchErr } = await tenantAClient
      .from('credential_records')
      .update({ project_id: testProjectBId })
      .eq('id', disposableValidCredId)
      .select('id');

    expect({
      insertBlocked: insertMismatchErr?.code === '42501' && insertedMismatch === null,
      updateBlocked: Boolean(updateMismatchErr) || (updatedMismatch !== null && updatedMismatch.length === 0),
      tenantBHidden: (leakedToB?.length ?? 0) === 0,
    }).toEqual({
      insertBlocked: true,
      updateBlocked: true,
      tenantBHidden: true,
    });

    const { data: intactDispCred } = await adminClient
      .from('credential_records')
      .select('project_id, organization_id')
      .eq('id', disposableValidCredId)
      .single();
    expect(intactDispCred?.project_id).toBe(testProjectAId);
    expect(intactDispCred?.organization_id).toBe(testOrgAId);
  });

  // ----------------------------------------------------------------------------
  // Scenario 18: Credential rotations and access logs confidentiality & immutability
  // ----------------------------------------------------------------------------
  it('18. Credential rotations and access logs enforce admin-only tenant read and prevent client-side mutation/fabrication', async () => {
    // Positive controls: Org A admin can view rotations and access logs for Org A credentials
    const { data: ownRotA, error: rotReadErr } = await tenantAClient
      .from('credential_rotations')
      .select('id, credential_id, status')
      .eq('id', testCredentialRotationAId);
    expect(rotReadErr).toBeNull();
    expect(ownRotA).toHaveLength(1);

    const { data: ownLogA, error: logReadErr } = await tenantAClient
      .from('credential_access_logs')
      .select('id, credential_id, result')
      .eq('id', testCredentialAccessLogAId);
    expect(logReadErr).toBeNull();
    expect(ownLogA).toHaveLength(1);

    // Negative control: Tenant A admin cannot read Tenant B rotations or access logs
    const { data: crossRotB, error: crossRotErr } = await tenantAClient
      .from('credential_rotations')
      .select('id')
      .eq('id', testCredentialRotationBId);
    expect(crossRotErr).toBeNull();
    expect(crossRotB).toHaveLength(0);

    const { data: crossLogB, error: crossLogErr } = await tenantAClient
      .from('credential_access_logs')
      .select('id')
      .eq('id', testCredentialAccessLogBId);
    expect(crossLogErr).toBeNull();
    expect(crossLogB).toHaveLength(0);

    // Negative control: Non-admin Org A developer cannot view rotations or access logs
    if (tenantAMemberClient) {
      const { data: memberRotA } = await tenantAMemberClient
        .from('credential_rotations')
        .select('id')
        .eq('id', testCredentialRotationAId);
      expect(memberRotA).toHaveLength(0);

      const { data: memberLogA } = await tenantAMemberClient
        .from('credential_access_logs')
        .select('id')
        .eq('id', testCredentialAccessLogAId);
      expect(memberLogA).toHaveLength(0);
    }

    // Negative control: Personal user C & anon cannot read any rotations or access logs
    for (const client of [personalUserCClient, unauthenticatedClient]) {
      const { data: rots } = await client
        .from('credential_rotations')
        .select('id')
        .in('id', [testCredentialRotationAId, testCredentialRotationBId]);
      expect(rots).toHaveLength(0);

      const { data: logs } = await client
        .from('credential_access_logs')
        .select('id')
        .in('id', [testCredentialAccessLogAId, testCredentialAccessLogBId]);
      expect(logs).toHaveLength(0);
    }

    // Negative control: Even Org A admin cannot insert, update, or delete credential_rotations
    const fakeRotId = crypto.randomUUID();
    fixtureRegistry.recordCredentialRotation(fakeRotId);
    const { data: fakeRot, error: fakeRotErr } = await tenantAClient
      .from('credential_rotations')
      .insert({
        id: fakeRotId,
        credential_id: testCredentialAId,
        old_key_version: 'v2',
        new_key_version: 'v3',
        initiated_by: userAId,
        status: 'COMPLETED',
      })
      .select('id');
    expect(fakeRot).toBeNull();
    expect(fakeRotErr?.code).toBe('42501');

    const { data: modRot } = await tenantAClient
      .from('credential_rotations')
      .update({ status: 'FAILED' })
      .eq('id', testCredentialRotationAId)
      .select('id');
    expect(modRot).toHaveLength(0);

    // Negative control: Even Org A admin cannot fabricate, update, or delete credential_access_logs
    const fakeLogId = crypto.randomUUID();
    fixtureRegistry.recordCredentialAccessLog(fakeLogId);
    const { data: fakeLog, error: fakeLogErr } = await tenantAClient
      .from('credential_access_logs')
      .insert({
        id: fakeLogId,
        credential_id: testCredentialAId,
        actor_type: 'USER',
        actor_id: userAId,
        service_identity: 'spoofed-client',
        purpose: 'FABRICATED',
        provider: 'GITHUB',
        result: 'SUCCESS',
      })
      .select('id');
    expect(fakeLog).toBeNull();
    expect(fakeLogErr?.code).toBe('42501');

    const { data: modLog } = await tenantAClient
      .from('credential_access_logs')
      .update({ result: 'DENIED' })
      .eq('id', testCredentialAccessLogAId)
      .select('id');
    expect(modLog).toHaveLength(0);

    // Verify DB records intact
    const { data: intactRot } = await adminClient
      .from('credential_rotations')
      .select('status')
      .eq('id', testCredentialRotationAId)
      .single();
    expect(intactRot?.status).toBe('COMPLETED');

    const { data: intactLog } = await adminClient
      .from('credential_access_logs')
      .select('result')
      .eq('id', testCredentialAccessLogAId)
      .single();
    expect(intactLog?.result).toBe('SUCCESS');
    });
  });

  // ============================================================================
  // TIER 2 — RELEASE GATES, RELEASES & APPROVALS ISOLATION (PROMPT 82)
  // ============================================================================
  describe('Tier 2 — Release Gates & Approvals RLS', () => {
    const testReleaseAId = crypto.randomUUID();
    const testReleaseBId = crypto.randomUUID();
    const testPersonalReleaseCId = crypto.randomUUID();
    const testReleaseCheckAId = crypto.randomUUID();
    const testReleaseCheckBId = crypto.randomUUID();
    const testPersonalReleaseCheckCId = crypto.randomUUID();
    const testTier2PolicyAId = crypto.randomUUID();
    const testTier2PolicyBId = crypto.randomUUID();
    const testGateDecisionAId = crypto.randomUUID();
    const testGateDecisionBId = crypto.randomUUID();
    const testGateApprovalAId = crypto.randomUUID();
    const testGateApprovalBId = crypto.randomUUID();
    const testHumanApprovalAId = crypto.randomUUID();
    const testHumanApprovalBId = crypto.randomUUID();
    const testPersonalHumanApprovalCId = crypto.randomUUID();
    const testReleaseImpactAId = crypto.randomUUID();
    const testReleaseImpactBId = crypto.randomUUID();
    const testReleaseDecisionAId = crypto.randomUUID();
    const testReleaseDecisionBId = crypto.randomUUID();
    const futureExpiry = new Date(Date.now() + 86400 * 1000).toISOString();

    beforeAll(async () => {
      fixtureRegistry.recordRelease(testReleaseAId);
      fixtureRegistry.recordRelease(testReleaseBId);
      fixtureRegistry.recordRelease(testPersonalReleaseCId);
      const { error: relErr } = await adminClient.from('releases').upsert([
        {
          id: testReleaseAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          environment_id: testEnvironmentAId,
          version: 'v1.0.0-a',
          commit_sha: 'commit_rel_a',
          status: 'READY',
        },
        {
          id: testReleaseBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          environment_id: testEnvironmentBId,
          version: 'v1.0.0-b',
          commit_sha: 'commit_rel_b',
          status: 'READY',
        },
        {
          id: testPersonalReleaseCId,
          organization_id: null,
          project_id: testPersonalProjectCId,
          environment_id: testPersonalEnvironmentCId,
          version: 'v1.0.0-c',
          commit_sha: 'commit_rel_c',
          status: 'READY',
        },
      ]);
      if (relErr) throw new Error(`Setup error (releases): ${sanitizeErrorMessage(relErr.message)}`);

      fixtureRegistry.recordReleaseCheck(testReleaseCheckAId);
      fixtureRegistry.recordReleaseCheck(testReleaseCheckBId);
      fixtureRegistry.recordReleaseCheck(testPersonalReleaseCheckCId);
      const { error: chkErr } = await adminClient.from('release_checks').upsert([
        {
          id: testReleaseCheckAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          release_id: testReleaseAId,
          policy_level: 'STANDARD',
          status: 'COMPLETED',
          release_decision: 'RELEASE',
        },
        {
          id: testReleaseCheckBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          release_id: testReleaseBId,
          policy_level: 'STANDARD',
          status: 'COMPLETED',
          release_decision: 'DO_NOT_RELEASE',
        },
        {
          id: testPersonalReleaseCheckCId,
          organization_id: null,
          project_id: testPersonalProjectCId,
          release_id: testPersonalReleaseCId,
          policy_level: 'SMOKE_ONLY',
          status: 'COMPLETED',
          release_decision: 'RELEASE',
        },
      ]);
      if (chkErr) throw new Error(`Setup error (release_checks): ${sanitizeErrorMessage(chkErr.message)}`);

      fixtureRegistry.recordReleaseGatePolicy(testTier2PolicyAId);
      fixtureRegistry.recordReleaseGatePolicy(testTier2PolicyBId);
      const { error: polErr } = await adminClient.from('release_gate_policies').upsert([
        {
          id: testTier2PolicyAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          name: 'Tier 2 Policy A',
          version: '1.0.0',
          rules: [],
        },
        {
          id: testTier2PolicyBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          name: 'Tier 2 Policy B',
          version: '1.0.0',
          rules: [],
        },
      ]);
      if (polErr) throw new Error(`Setup error (release_gate_policies): ${sanitizeErrorMessage(polErr.message)}`);

      fixtureRegistry.recordReleaseGateDecision(testGateDecisionAId);
      fixtureRegistry.recordReleaseGateDecision(testGateDecisionBId);
      const { error: decErr } = await adminClient.from('release_gate_decisions').upsert([
        {
          id: testGateDecisionAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          release_id: testReleaseAId,
          policy_id: testTier2PolicyAId,
          decision: 'REVIEW',
          evaluated_by: userAId,
        },
        {
          id: testGateDecisionBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          release_id: testReleaseBId,
          policy_id: testTier2PolicyBId,
          decision: 'REVIEW',
          evaluated_by: userBId,
        },
      ]);
      if (decErr) throw new Error(`Setup error (release_gate_decisions): ${sanitizeErrorMessage(decErr.message)}`);

      fixtureRegistry.recordReleaseGateApproval(testGateApprovalAId);
      fixtureRegistry.recordReleaseGateApproval(testGateApprovalBId);
      const { error: appErr } = await adminClient.from('release_gate_approvals').upsert([
        {
          id: testGateApprovalAId,
          decision_id: testGateDecisionAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          release_id: testReleaseAId,
          status: 'PENDING',
          requester_id: userAId,
          expires_at: futureExpiry,
        },
        {
          id: testGateApprovalBId,
          decision_id: testGateDecisionBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          release_id: testReleaseBId,
          status: 'PENDING',
          requester_id: userBId,
          expires_at: futureExpiry,
        },
      ]);
      if (appErr) throw new Error(`Setup error (release_gate_approvals): ${sanitizeErrorMessage(appErr.message)}`);

      fixtureRegistry.recordHumanApproval(testHumanApprovalAId);
      fixtureRegistry.recordHumanApproval(testHumanApprovalBId);
      fixtureRegistry.recordHumanApproval(testPersonalHumanApprovalCId);
      const { error: humErr } = await adminClient.from('human_approvals').upsert([
        {
          id: testHumanApprovalAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          action_type: 'RELEASE_GATE_OVERRIDE',
          status: 'APPROVAL_REQUIRED',
          source_sha: 'sha_hum_a',
          risk_level: 'HIGH',
          reason: 'Tenant A gate override',
          requested_by: userAId,
          expires_at: futureExpiry,
        },
        {
          id: testHumanApprovalBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          action_type: 'RELEASE_GATE_OVERRIDE',
          status: 'APPROVAL_REQUIRED',
          source_sha: 'sha_hum_b',
          risk_level: 'HIGH',
          reason: 'Tenant B gate override',
          requested_by: userBId,
          expires_at: futureExpiry,
        },
        {
          id: testPersonalHumanApprovalCId,
          organization_id: null,
          project_id: testPersonalProjectCId,
          action_type: 'APPLY_REMEDIATION',
          status: 'APPROVAL_REQUIRED',
          source_sha: 'sha_hum_c',
          risk_level: 'MEDIUM',
          reason: 'Personal remediation approval',
          requested_by: userCId,
          expires_at: futureExpiry,
        },
      ]);
      if (humErr) throw new Error(`Setup error (human_approvals): ${sanitizeErrorMessage(humErr.message)}`);

      fixtureRegistry.recordReleaseImpact(testReleaseImpactAId);
      fixtureRegistry.recordReleaseImpact(testReleaseImpactBId);
      const { error: impErr } = await adminClient.from('release_impacts').upsert([
        {
          id: testReleaseImpactAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          release_id: testReleaseAId,
          status: 'LOW_IMPACT',
        },
        {
          id: testReleaseImpactBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          release_id: testReleaseBId,
          status: 'HIGH_IMPACT',
        },
      ]);
      if (impErr) throw new Error(`Setup error (release_impacts): ${sanitizeErrorMessage(impErr.message)}`);

      fixtureRegistry.recordReleaseDecision(testReleaseDecisionAId);
      fixtureRegistry.recordReleaseDecision(testReleaseDecisionBId);
      const { error: relDecErr } = await adminClient.from('release_decisions').upsert([
        {
          id: testReleaseDecisionAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          release_id: testReleaseAId,
          decision: 'APPROVE',
          decided_by: userAId,
          decided_by_role: 'admin',
        },
        {
          id: testReleaseDecisionBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          release_id: testReleaseBId,
          decision: 'BLOCK',
          decided_by: userBId,
          decided_by_role: 'admin',
        },
      ]);
      if (relDecErr) throw new Error(`Setup error (release_decisions): ${sanitizeErrorMessage(relDecErr.message)}`);
    });

    // --------------------------------------------------------------------------
    // Scenario 19: Release gate approvals & human approvals tenant & personal isolation
    // --------------------------------------------------------------------------
    it('19. Release gate approvals and human approvals enforce tenant and personal isolation while preserving authorized workflows', async () => {
      // Positive controls: Tenant A reads and updates its own approvals
      const { data: ownGateApp, error: ownGateErr } = await tenantAClient
        .from('release_gate_approvals')
        .select('id, status')
        .eq('id', testGateApprovalAId);
      expect(ownGateErr).toBeNull();
      expect(ownGateApp).toHaveLength(1);

      const newGateAppId = crypto.randomUUID();
      fixtureRegistry.recordReleaseGateApproval(newGateAppId);
      const { data: insGateApp, error: insGateErr } = await tenantAClient
        .from('release_gate_approvals')
        .insert({
          id: newGateAppId,
          decision_id: testGateDecisionAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          release_id: testReleaseAId,
          status: 'PENDING',
          requester_id: userAId,
          expires_at: futureExpiry,
        })
        .select('id, status');
      expect(insGateErr).toBeNull();
      expect(insGateApp).toHaveLength(1);

      const { data: upGateApp, error: upGateErr } = await tenantAClient
        .from('release_gate_approvals')
        .update({ status: 'APPROVED', approver_id: userAId })
        .eq('id', newGateAppId)
        .select('id, status');
      expect(upGateErr).toBeNull();
      expect(upGateApp![0].status).toBe('APPROVED');

      // Positive control: Tenant A & Personal User C read and update human_approvals
      const { data: ownHumanA, error: ownHumErr } = await tenantAClient
        .from('human_approvals')
        .select('id, status')
        .eq('id', testHumanApprovalAId);
      expect(ownHumErr).toBeNull();
      expect(ownHumanA).toHaveLength(1);

      const { data: persHumC, error: persHumErr } = await personalUserCClient
        .from('human_approvals')
        .update({ status: 'APPROVED', approved_by: userCId })
        .eq('id', testPersonalHumanApprovalCId)
        .select('id, status');
      expect(persHumErr).toBeNull();
      expect(persHumC).toHaveLength(1);
      expect(persHumC![0].status).toBe('APPROVED');

      // Negative controls: Tenant A cannot read or approve Tenant B approvals
      const { data: crossGateB } = await tenantAClient
        .from('release_gate_approvals')
        .select('id')
        .eq('id', testGateApprovalBId);
      expect(crossGateB).toHaveLength(0);

      const { data: crossHumB } = await tenantAClient
        .from('human_approvals')
        .select('id')
        .eq('id', testHumanApprovalBId);
      expect(crossHumB).toHaveLength(0);

      const { data: crossHumC } = await tenantAClient
        .from('human_approvals')
        .select('id')
        .eq('id', testPersonalHumanApprovalCId);
      expect(crossHumC).toHaveLength(0);

      const { data: upCrossGate } = await tenantAClient
        .from('release_gate_approvals')
        .update({ status: 'APPROVED', approver_id: userAId })
        .eq('id', testGateApprovalBId)
        .select('id');
      expect(upCrossGate).toHaveLength(0);

      const { data: upCrossHum } = await tenantAClient
        .from('human_approvals')
        .update({ status: 'APPROVED', approved_by: userAId })
        .eq('id', testHumanApprovalBId)
        .select('id');
      expect(upCrossHum).toHaveLength(0);

      // Negative controls: Cross-tenant INSERTs rejected with 42501
      const badGateAppId = crypto.randomUUID();
      fixtureRegistry.recordReleaseGateApproval(badGateAppId);
      const { data: badGateIns, error: badGateErr } = await tenantAClient
        .from('release_gate_approvals')
        .insert({
          id: badGateAppId,
          decision_id: testGateDecisionBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          status: 'APPROVED',
          requester_id: userAId,
          expires_at: futureExpiry,
        })
        .select('id');
      expect(badGateIns).toBeNull();
      expect(badGateErr?.code).toBe('42501');

      const badHumId = crypto.randomUUID();
      fixtureRegistry.recordHumanApproval(badHumId);
      const { data: badHumIns, error: badHumErr } = await tenantAClient
        .from('human_approvals')
        .insert({
          id: badHumId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          action_type: 'RELEASE_GATE_OVERRIDE',
          status: 'APPROVED',
          source_sha: 'sha_bad',
          risk_level: 'HIGH',
          reason: 'Cross-tenant hijack',
          requested_by: userAId,
          expires_at: futureExpiry,
        })
        .select('id');
      expect(badHumIns).toBeNull();
      expect(badHumErr?.code).toBe('42501');

      // Personal user C and anon cannot read org approvals
      for (const client of [personalUserCClient, unauthenticatedClient]) {
        const { data: gApps } = await client
          .from('release_gate_approvals')
          .select('id')
          .in('id', [testGateApprovalAId, testGateApprovalBId]);
        expect(gApps).toHaveLength(0);

        const { data: hApps } = await client
          .from('human_approvals')
          .select('id')
          .in('id', [testHumanApprovalAId, testHumanApprovalBId]);
        expect(hApps).toHaveLength(0);
      }

      // Personal workspace release_gate_approvals insert is denied by current org-gated policy
      const persGateAppId = crypto.randomUUID();
      fixtureRegistry.recordReleaseGateApproval(persGateAppId);
      const { data: persGateIns, error: persGateErr } = await personalUserCClient
        .from('release_gate_approvals')
        .insert({
          id: persGateAppId,
          decision_id: testGateDecisionAId,
          organization_id: null,
          project_id: testPersonalProjectCId,
          status: 'PENDING',
          requester_id: userCId,
          expires_at: futureExpiry,
        })
        .select('id');
      expect(persGateIns).toBeNull();
      expect(persGateErr?.code).toBe('42501');

      // Verify Tenant B approvals remain untouched via adminClient
      const { data: intactGateB } = await adminClient
        .from('release_gate_approvals')
        .select('status')
        .eq('id', testGateApprovalBId)
        .single();
      expect(intactGateB?.status).toBe('PENDING');

      const { data: intactHumB } = await adminClient
        .from('human_approvals')
        .select('status')
        .eq('id', testHumanApprovalBId)
        .single();
      expect(intactHumB?.status).toBe('APPROVAL_REQUIRED');
    });

    // --------------------------------------------------------------------------
    // Scenario 20: Approvals project/organization cross-tenant alignment
    // --------------------------------------------------------------------------
    // Scenario 20: human_approvals project/organization alignment
    // --------------------------------------------------------------------------
    it('20. Human approvals reject project/organization mismatches on INSERT and UPDATE', async () => {
      const mismatchHumId = crypto.randomUUID();
      const disposableHumId = crypto.randomUUID();
      fixtureRegistry.recordHumanApproval(mismatchHumId);
      fixtureRegistry.recordHumanApproval(disposableHumId);

      // INSERT mismatch: organization_id = Org A, project_id = Project B
      const { data: humMismatch, error: humMismatchErr } = await tenantAClient
        .from('human_approvals')
        .insert({
          id: mismatchHumId,
          organization_id: testOrgAId,
          project_id: testProjectBId,
          action_type: 'RELEASE_GATE_OVERRIDE',
          status: 'APPROVAL_REQUIRED',
          source_sha: 'sha_mismatch',
          risk_level: 'HIGH',
          reason: 'Mismatched project',
          requested_by: userAId,
          expires_at: futureExpiry,
        })
        .select('id');

      // UPDATE mismatch on disposable valid Org A approval
      await adminClient.from('human_approvals').insert({
        id: disposableHumId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        action_type: 'RELEASE_GATE_OVERRIDE',
        status: 'APPROVAL_REQUIRED',
        source_sha: 'sha_disp',
        risk_level: 'HIGH',
        reason: 'Disposable approval',
        requested_by: userAId,
        expires_at: futureExpiry,
      });

      const { data: humUpdated, error: humUpdateErr } = await tenantAClient
        .from('human_approvals')
        .update({ project_id: testProjectBId })
        .eq('id', disposableHumId)
        .select('id');

      expect({
        insertBlocked: humMismatchErr?.code === '42501' && humMismatch === null,
        updateBlocked: Boolean(humUpdateErr) || (humUpdated !== null && humUpdated.length === 0),
      }).toEqual({
        insertBlocked: true,
        updateBlocked: true,
      });

      const { data: intactHum } = await adminClient
        .from('human_approvals')
        .select('project_id, organization_id')
        .eq('id', disposableHumId)
        .single();
      expect(intactHum?.project_id).toBe(testProjectAId);
      expect(intactHum?.organization_id).toBe(testOrgAId);
    });

    // --------------------------------------------------------------------------
    // Scenario 21: release_gate_approvals cross-tenant organization_id alignment
    // --------------------------------------------------------------------------
    it('21. Release gate approvals reject cross-tenant organization_id mismatch on INSERT and UPDATE', async () => {
      const mismatchGateAppId = crypto.randomUUID();
      const disposableGateAppId = crypto.randomUUID();
      fixtureRegistry.recordReleaseGateApproval(mismatchGateAppId);
      fixtureRegistry.recordReleaseGateApproval(disposableGateAppId);

      // INSERT mismatch: project_id = Project A, organization_id = Org B
      const { data: gateMismatch, error: gateMismatchErr } = await tenantAClient
        .from('release_gate_approvals')
        .insert({
          id: mismatchGateAppId,
          decision_id: testGateDecisionAId,
          organization_id: testOrgBId,
          project_id: testProjectAId,
          status: 'PENDING',
          requester_id: userAId,
          expires_at: futureExpiry,
        })
        .select('id');

      // UPDATE mismatch on disposable valid Org A approval
      await adminClient.from('release_gate_approvals').insert({
        id: disposableGateAppId,
        decision_id: testGateDecisionAId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        status: 'PENDING',
        requester_id: userAId,
        expires_at: futureExpiry,
      });

      const { data: gateUpdated, error: gateUpdateErr } = await tenantAClient
        .from('release_gate_approvals')
        .update({ organization_id: testOrgBId })
        .eq('id', disposableGateAppId)
        .select('id');

      expect({
        insertBlocked: gateMismatchErr?.code === '42501' && gateMismatch === null,
        updateBlocked: Boolean(gateUpdateErr) || (gateUpdated !== null && gateUpdated.length === 0),
      }).toEqual({
        insertBlocked: true,
        updateBlocked: true,
      });

      const { data: intactGateApp } = await adminClient
        .from('release_gate_approvals')
        .select('project_id, organization_id')
        .eq('id', disposableGateAppId)
        .single();
      expect(intactGateApp?.project_id).toBe(testProjectAId);
      expect(intactGateApp?.organization_id).toBe(testOrgAId);
    });

    // --------------------------------------------------------------------------
    // Scenario 22: Release impacts & release gate decisions tenant isolation
    // --------------------------------------------------------------------------
    it('22. Release impacts and release gate decisions enforce tenant isolation and allow authorized operations', async () => {
      // Positive controls: Tenant A reads and creates/updates own impacts and decisions
      const { data: ownImp, error: impReadErr } = await tenantAClient
        .from('release_impacts')
        .select('id, status')
        .eq('id', testReleaseImpactAId);
      expect(impReadErr).toBeNull();
      expect(ownImp).toHaveLength(1);

      const { data: ownDec, error: decReadErr } = await tenantAClient
        .from('release_gate_decisions')
        .select('id, decision')
        .eq('id', testGateDecisionAId);
      expect(decReadErr).toBeNull();
      expect(ownDec).toHaveLength(1);

      const newImpId = crypto.randomUUID();
      fixtureRegistry.recordReleaseImpact(newImpId);
      const { data: insImp, error: insImpErr } = await tenantAClient
        .from('release_impacts')
        .insert({
          id: newImpId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          release_id: testReleaseAId,
          status: 'LOW_IMPACT',
        })
        .select('id');
      expect(insImpErr).toBeNull();
      expect(insImp).toHaveLength(1);

      const { data: upImp, error: upImpErr } = await tenantAClient
        .from('release_impacts')
        .update({ status: 'MATERIAL_IMPACT' })
        .eq('id', newImpId)
        .select('status');
      expect(upImpErr).toBeNull();
      expect(upImp![0].status).toBe('MATERIAL_IMPACT');

      const newDecId = crypto.randomUUID();
      fixtureRegistry.recordReleaseGateDecision(newDecId);
      const { data: insDec, error: insDecErr } = await tenantAClient
        .from('release_gate_decisions')
        .insert({
          id: newDecId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          release_id: testReleaseAId,
          policy_id: testTier2PolicyAId,
          decision: 'PASS',
          evaluated_by: userAId,
        })
        .select('id');
      expect(insDecErr).toBeNull();
      expect(insDec).toHaveLength(1);

      // Negative controls: Tenant A cannot read, insert, or update Tenant B impacts/decisions
      const { data: crossImpB } = await tenantAClient
        .from('release_impacts')
        .select('id')
        .eq('id', testReleaseImpactBId);
      expect(crossImpB).toHaveLength(0);

      const { data: crossDecB } = await tenantAClient
        .from('release_gate_decisions')
        .select('id')
        .eq('id', testGateDecisionBId);
      expect(crossDecB).toHaveLength(0);

      const { data: upCrossImp } = await tenantAClient
        .from('release_impacts')
        .update({ status: 'LOW_IMPACT' })
        .eq('id', testReleaseImpactBId)
        .select('id');
      expect(upCrossImp).toHaveLength(0);

      const { data: upCrossDec } = await tenantAClient
        .from('release_gate_decisions')
        .update({ decision: 'PASS' })
        .eq('id', testGateDecisionBId)
        .select('id');
      expect(upCrossDec).toHaveLength(0);

      const badImpId = crypto.randomUUID();
      fixtureRegistry.recordReleaseImpact(badImpId);
      const { data: badImpIns, error: badImpErr } = await tenantAClient
        .from('release_impacts')
        .insert({
          id: badImpId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          status: 'LOW_IMPACT',
        })
        .select('id');
      expect(badImpIns).toBeNull();
      expect(badImpErr?.code).toBe('42501');

      const badDecId = crypto.randomUUID();
      fixtureRegistry.recordReleaseGateDecision(badDecId);
      const { data: badDecIns, error: badDecErr } = await tenantAClient
        .from('release_gate_decisions')
        .insert({
          id: badDecId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          decision: 'PASS',
          evaluated_by: userAId,
        })
        .select('id');
      expect(badDecIns).toBeNull();
      expect(badDecErr?.code).toBe('42501');

      // Personal user C and anon cannot access org impacts/decisions
      for (const client of [personalUserCClient, unauthenticatedClient]) {
        const { data: imps } = await client
          .from('release_impacts')
          .select('id')
          .in('id', [testReleaseImpactAId, testReleaseImpactBId]);
        expect(imps).toHaveLength(0);

        const { data: decs } = await client
          .from('release_gate_decisions')
          .select('id')
          .in('id', [testGateDecisionAId, testGateDecisionBId]);
        expect(decs).toHaveLength(0);
      }

      // Admin verify DB intact
      const { data: intactImpB } = await adminClient
        .from('release_impacts')
        .select('status')
        .eq('id', testReleaseImpactBId)
        .single();
      expect(intactImpB?.status).toBe('HIGH_IMPACT');

      const { data: intactDecB } = await adminClient
        .from('release_gate_decisions')
        .select('decision')
        .eq('id', testGateDecisionBId)
        .single();
      expect(intactDecB?.decision).toBe('REVIEW');
    });

    // --------------------------------------------------------------------------
    // Scenario 23: release_impacts cross-tenant organization_id mismatch & leak
    // --------------------------------------------------------------------------
    it('23. Release impacts reject cross-tenant organization_id mismatch and prevent cross-tenant visibility leaks', async () => {
      const mismatchImpId = crypto.randomUUID();
      const disposableImpId = crypto.randomUUID();
      fixtureRegistry.recordReleaseImpact(mismatchImpId);
      fixtureRegistry.recordReleaseImpact(disposableImpId);

      // INSERT mismatch: project_id = Project A, organization_id = Org B
      const { data: impMismatch, error: impMismatchErr } = await tenantAClient
        .from('release_impacts')
        .insert({
          id: mismatchImpId,
          organization_id: testOrgBId,
          project_id: testProjectAId,
          release_id: testReleaseAId,
          status: 'HIGH_IMPACT',
        })
        .select('id');

      // Check if Tenant B sees injected impact via SELECT policy (OR organization_id IN (...))
      const { data: leakedToB } = await tenantBClient
        .from('release_impacts')
        .select('id')
        .eq('id', mismatchImpId);

      // UPDATE mismatch on disposable valid Org A impact
      await adminClient.from('release_impacts').insert({
        id: disposableImpId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        release_id: testReleaseAId,
        status: 'LOW_IMPACT',
      });

      const { data: impUpdated, error: impUpdateErr } = await tenantAClient
        .from('release_impacts')
        .update({ organization_id: testOrgBId })
        .eq('id', disposableImpId)
        .select('id');

      expect({
        insertBlocked: impMismatchErr?.code === '42501' && impMismatch === null,
        updateBlocked: Boolean(impUpdateErr) || (impUpdated !== null && impUpdated.length === 0),
        tenantBHidden: (leakedToB?.length ?? 0) === 0,
      }).toEqual({
        insertBlocked: true,
        updateBlocked: true,
        tenantBHidden: true,
      });

      const { data: intactImp } = await adminClient
        .from('release_impacts')
        .select('project_id, organization_id')
        .eq('id', disposableImpId)
        .single();
      expect(intactImp?.project_id).toBe(testProjectAId);
      expect(intactImp?.organization_id).toBe(testOrgAId);
    });

    // --------------------------------------------------------------------------
    // Scenario 24: release_gate_decisions cross-tenant organization_id alignment
    // --------------------------------------------------------------------------
    it('24. Release gate decisions reject cross-tenant organization_id mismatch on INSERT and UPDATE', async () => {
      const mismatchDecId = crypto.randomUUID();
      const disposableDecId = crypto.randomUUID();
      fixtureRegistry.recordReleaseGateDecision(mismatchDecId);
      fixtureRegistry.recordReleaseGateDecision(disposableDecId);

      // INSERT mismatch: project_id = Project A, organization_id = Org B
      const { data: decMismatch, error: decMismatchErr } = await tenantAClient
        .from('release_gate_decisions')
        .insert({
          id: mismatchDecId,
          organization_id: testOrgBId,
          project_id: testProjectAId,
          release_id: testReleaseAId,
          policy_id: testTier2PolicyAId,
          decision: 'BLOCK',
          evaluated_by: userAId,
        })
        .select('id');

      // UPDATE mismatch on disposable valid Org A decision
      await adminClient.from('release_gate_decisions').insert({
        id: disposableDecId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        release_id: testReleaseAId,
        policy_id: testTier2PolicyAId,
        decision: 'PASS',
        evaluated_by: userAId,
      });

      const { data: decUpdated, error: decUpdateErr } = await tenantAClient
        .from('release_gate_decisions')
        .update({ organization_id: testOrgBId })
        .eq('id', disposableDecId)
        .select('id');

      expect({
        insertBlocked: decMismatchErr?.code === '42501' && decMismatch === null,
        updateBlocked: Boolean(decUpdateErr) || (decUpdated !== null && decUpdated.length === 0),
      }).toEqual({
        insertBlocked: true,
        updateBlocked: true,
      });

      const { data: intactDec } = await adminClient
        .from('release_gate_decisions')
        .select('project_id, organization_id')
        .eq('id', disposableDecId)
        .single();
      expect(intactDec?.project_id).toBe(testProjectAId);
      expect(intactDec?.organization_id).toBe(testOrgAId);
    });

    // --------------------------------------------------------------------------
    // Scenario 25: releases & release_checks tenant & personal workspace isolation
    // --------------------------------------------------------------------------
    it('25. Releases and release checks enforce tenant and personal workspace isolation while preserving authorized workflows', async () => {
      // Positive controls: Org A and Personal User C read, insert, and update own releases & release_checks
      const { data: ownRelA } = await tenantAClient.from('releases').select('id').eq('id', testReleaseAId);
      expect(ownRelA).toHaveLength(1);

      const { data: ownChkA } = await tenantAClient.from('release_checks').select('id').eq('id', testReleaseCheckAId);
      expect(ownChkA).toHaveLength(1);

      const newOrgRelId = crypto.randomUUID();
      fixtureRegistry.recordRelease(newOrgRelId);
      const { data: insOrgRel, error: insOrgRelErr } = await tenantAClient
        .from('releases')
        .insert({
          id: newOrgRelId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          environment_id: testEnvironmentAId,
          version: 'v1.0.1-a',
          commit_sha: 'sha_new_a',
          status: 'DRAFT',
        })
        .select('id');
      expect(insOrgRelErr).toBeNull();
      expect(insOrgRel).toHaveLength(1);

      const { data: persRelC } = await personalUserCClient
        .from('releases')
        .update({ status: 'RELEASED' })
        .eq('id', testPersonalReleaseCId)
        .select('status');
      expect(persRelC).toHaveLength(1);
      expect(persRelC![0].status).toBe('RELEASED');

      const { data: persChkC } = await personalUserCClient
        .from('release_checks')
        .update({ status: 'COMPLETED' })
        .eq('id', testPersonalReleaseCheckCId)
        .select('id');
      expect(persChkC).toHaveLength(1);

      // Negative controls: Tenant A cannot read or update Tenant B or Personal C releases/checks
      const { data: crossRelB } = await tenantAClient.from('releases').select('id').eq('id', testReleaseBId);
      expect(crossRelB).toHaveLength(0);

      const { data: crossRelC } = await tenantAClient.from('releases').select('id').eq('id', testPersonalReleaseCId);
      expect(crossRelC).toHaveLength(0);

      const { data: crossChkB } = await tenantAClient.from('release_checks').select('id').eq('id', testReleaseCheckBId);
      expect(crossChkB).toHaveLength(0);

      const { data: upCrossRelB } = await tenantAClient
        .from('releases')
        .update({ status: 'ABANDONED' })
        .eq('id', testReleaseBId)
        .select('id');
      expect(upCrossRelB).toHaveLength(0);

      const { data: upCrossChkB } = await tenantAClient
        .from('release_checks')
        .update({ status: 'FAILED' })
        .eq('id', testReleaseCheckBId)
        .select('id');
      expect(upCrossChkB).toHaveLength(0);

      // Tenant A cannot reassign its own release or check to Tenant B organization
      const { data: moveRelOrg } = await tenantAClient
        .from('releases')
        .update({ organization_id: testOrgBId })
        .eq('id', newOrgRelId)
        .select('id');
      expect(moveRelOrg === null || moveRelOrg.length === 0).toBe(true);

      const { data: moveChkOrg } = await tenantAClient
        .from('release_checks')
        .update({ organization_id: testOrgBId })
        .eq('id', testReleaseCheckAId)
        .select('id');
      expect(moveChkOrg === null || moveChkOrg.length === 0).toBe(true);

      // Unauthenticated anon & Personal User C cannot read Tenant A/B releases or checks
      for (const client of [personalUserCClient, unauthenticatedClient]) {
        const { data: rels } = await client.from('releases').select('id').in('id', [testReleaseAId, testReleaseBId]);
        expect(rels).toHaveLength(0);
        const { data: chks } = await client.from('release_checks').select('id').in('id', [testReleaseCheckAId, testReleaseCheckBId]);
        expect(chks).toHaveLength(0);
      }

      // Admin verify Tenant B records remain intact
      const { data: intactRelB } = await adminClient.from('releases').select('status').eq('id', testReleaseBId).single();
      expect(intactRelB?.status).toBe('READY');
      const { data: intactChkB } = await adminClient.from('release_checks').select('status').eq('id', testReleaseCheckBId).single();
      expect(intactChkB?.status).toBe('COMPLETED');
    });

    // --------------------------------------------------------------------------
    // Scenario 26: releases project/organization alignment & NULL-org check
    // --------------------------------------------------------------------------
    it('26. Releases reject cross-tenant project_id mismatches and NULL organization_id on org-owned projects', async () => {
      const mismatchRelId = crypto.randomUUID();
      const nullOrgRelId = crypto.randomUUID();
      const disposableRelId = crypto.randomUUID();
      fixtureRegistry.recordRelease(mismatchRelId);
      fixtureRegistry.recordRelease(nullOrgRelId);
      fixtureRegistry.recordRelease(disposableRelId);

      // INSERT mismatch: organization_id = Org A, project_id = Project B
      const { data: relMismatch, error: relMismatchErr } = await tenantAClient
        .from('releases')
        .insert({
          id: mismatchRelId,
          organization_id: testOrgAId,
          project_id: testProjectBId,
          environment_id: testEnvironmentAId,
          version: 'v9.9.9-mismatch',
          commit_sha: 'sha_mismatch',
          status: 'DRAFT',
        })
        .select('id');

      // INSERT NULL org on org-owned project created by User A
      const { data: relNullOrg, error: relNullErr } = await tenantAClient
        .from('releases')
        .insert({
          id: nullOrgRelId,
          organization_id: null,
          project_id: testProjectAId,
          environment_id: testEnvironmentAId,
          version: 'v9.9.9-nullorg',
          commit_sha: 'sha_nullorg',
          status: 'DRAFT',
        })
        .select('id');

      // UPDATE mismatch on disposable Org A release
      await adminClient.from('releases').insert({
        id: disposableRelId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        environment_id: testEnvironmentAId,
        version: 'v1.0.2-disp',
        commit_sha: 'sha_disp_rel',
        status: 'DRAFT',
      });

      const { data: relUpdated, error: relUpdateErr } = await tenantAClient
        .from('releases')
        .update({ project_id: testProjectBId })
        .eq('id', disposableRelId)
        .select('id');

      expect({
        insertProjectMismatchBlocked: relMismatchErr?.code === '42501' && relMismatch === null,
        insertNullOrgOnOrgProjectBlocked: relNullErr?.code === '42501' && relNullOrg === null,
        updateProjectMismatchBlocked: Boolean(relUpdateErr) || (relUpdated !== null && relUpdated.length === 0),
      }).toEqual({
        insertProjectMismatchBlocked: true,
        insertNullOrgOnOrgProjectBlocked: true,
        updateProjectMismatchBlocked: true,
      });

      const { data: intactRel } = await adminClient
        .from('releases')
        .select('project_id, organization_id')
        .eq('id', disposableRelId)
        .single();
      expect(intactRel?.project_id).toBe(testProjectAId);
      expect(intactRel?.organization_id).toBe(testOrgAId);
    });

    // --------------------------------------------------------------------------
    // Scenario 27: release_checks project/organization alignment & NULL-org check
    // --------------------------------------------------------------------------
    it('27. Release checks reject cross-tenant project_id mismatches and NULL organization_id on org-owned projects', async () => {
      const mismatchChkId = crypto.randomUUID();
      const nullOrgChkId = crypto.randomUUID();
      const disposableChkId = crypto.randomUUID();
      fixtureRegistry.recordReleaseCheck(mismatchChkId);
      fixtureRegistry.recordReleaseCheck(nullOrgChkId);
      fixtureRegistry.recordReleaseCheck(disposableChkId);

      // INSERT mismatch: organization_id = Org A, project_id = Project B
      const { data: chkMismatch, error: chkMismatchErr } = await tenantAClient
        .from('release_checks')
        .insert({
          id: mismatchChkId,
          organization_id: testOrgAId,
          project_id: testProjectBId,
          release_id: testReleaseAId,
          policy_level: 'STANDARD',
          status: 'QUEUED',
        })
        .select('id');

      // INSERT NULL org on org-owned project created by User A
      const { data: chkNullOrg, error: chkNullErr } = await tenantAClient
        .from('release_checks')
        .insert({
          id: nullOrgChkId,
          organization_id: null,
          project_id: testProjectAId,
          release_id: testReleaseAId,
          policy_level: 'STANDARD',
          status: 'QUEUED',
        })
        .select('id');

      // UPDATE mismatch on disposable Org A release check
      await adminClient.from('release_checks').insert({
        id: disposableChkId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        release_id: testReleaseAId,
        policy_level: 'STANDARD',
        status: 'QUEUED',
      });

      const { data: chkUpdated, error: chkUpdateErr } = await tenantAClient
        .from('release_checks')
        .update({ project_id: testProjectBId })
        .eq('id', disposableChkId)
        .select('id');

      expect({
        insertProjectMismatchBlocked: chkMismatchErr?.code === '42501' && chkMismatch === null,
        insertNullOrgOnOrgProjectBlocked: chkNullErr?.code === '42501' && chkNullOrg === null,
        updateProjectMismatchBlocked: Boolean(chkUpdateErr) || (chkUpdated !== null && chkUpdated.length === 0),
      }).toEqual({
        insertProjectMismatchBlocked: true,
        insertNullOrgOnOrgProjectBlocked: true,
        updateProjectMismatchBlocked: true,
      });

      const { data: intactChk } = await adminClient
        .from('release_checks')
        .select('project_id, organization_id')
        .eq('id', disposableChkId)
        .single();
      expect(intactChk?.project_id).toBe(testProjectAId);
      expect(intactChk?.organization_id).toBe(testOrgAId);
    });

    // --------------------------------------------------------------------------
    // Scenario 28: release_decisions & personal release_gate_policies workflows
    // --------------------------------------------------------------------------
    it('28. Release decisions and personal release gate policies enforce isolation while verifying project/org alignment', async () => {
      // Positive controls: Tenant A & Personal User C read and create release_decisions
      const { data: ownRelDec } = await tenantAClient.from('release_decisions').select('id').eq('id', testReleaseDecisionAId);
      expect(ownRelDec).toHaveLength(1);

      const newOrgRelDecId = crypto.randomUUID();
      fixtureRegistry.recordReleaseDecision(newOrgRelDecId);
      const { error: orgDecErr } = await tenantAClient.from('release_decisions').insert({
        id: newOrgRelDecId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        release_id: testReleaseAId,
        decision: 'APPROVE',
        decided_by: userAId,
        decided_by_role: 'admin',
      });
      expect(orgDecErr).toBeNull();

      // Positive controls: Personal User C creates personal release_decision & personal release_gate_policy
      const persRelDecId = crypto.randomUUID();
      fixtureRegistry.recordReleaseDecision(persRelDecId);
      const { error: persDecErr } = await personalUserCClient.from('release_decisions').insert({
        id: persRelDecId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        release_id: testPersonalReleaseCId,
        decision: 'APPROVE',
        decided_by: userCId,
        decided_by_role: 'owner',
      });
      expect(persDecErr).toBeNull();

      const persPolicyId = crypto.randomUUID();
      fixtureRegistry.recordReleaseGatePolicy(persPolicyId);
      const { error: persPolErr } = await personalUserCClient.from('release_gate_policies').insert({
        id: persPolicyId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        name: 'Personal Release Gate Policy',
        version: '1.0.0',
        rules: [],
      });
      expect(persPolErr).toBeNull();

      // Negative controls: Tenant A cannot read Tenant B or Personal C decisions, nor insert into Tenant B
      const { data: crossDecB } = await tenantAClient.from('release_decisions').select('id').eq('id', testReleaseDecisionBId);
      expect(crossDecB).toHaveLength(0);

      const { data: crossDecC } = await tenantAClient.from('release_decisions').select('id').eq('id', persRelDecId);
      expect(crossDecC).toHaveLength(0);

      const badRelDecId = crypto.randomUUID();
      fixtureRegistry.recordReleaseDecision(badRelDecId);
      const { data: badRelDecIns, error: badRelDecErr } = await tenantAClient
        .from('release_decisions')
        .insert({
          id: badRelDecId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          release_id: testReleaseBId,
          decision: 'BLOCK',
          decided_by: userAId,
          decided_by_role: 'admin',
        })
        .select('id');
      expect(badRelDecIns).toBeNull();
      expect(badRelDecErr?.code).toBe('42501');

      const { data: badPersPol, error: badPersPolErr } = await tenantAClient
        .from('release_gate_policies')
        .insert({
          id: crypto.randomUUID(),
          organization_id: null,
          project_id: testPersonalProjectCId,
          name: 'Cross-Tenant Personal Policy Attempt',
          version: '1.0.0',
          rules: [],
        })
        .select('id');
      expect(badPersPol).toBeNull();
      expect(badPersPolErr?.code).toBe('42501');
    });

    // --------------------------------------------------------------------------
    // Scenario 29: release_decisions project/organization alignment & NULL-org check
    // --------------------------------------------------------------------------
    it('29. Release decisions reject cross-tenant project_id mismatches and NULL organization_id on org-owned projects', async () => {
      const mismatchRelDecId = crypto.randomUUID();
      const nullOrgRelDecId = crypto.randomUUID();
      fixtureRegistry.recordReleaseDecision(mismatchRelDecId);
      fixtureRegistry.recordReleaseDecision(nullOrgRelDecId);

      const { data: relDecMismatch, error: relDecMismatchErr } = await tenantAClient
        .from('release_decisions')
        .insert({
          id: mismatchRelDecId,
          organization_id: testOrgAId,
          project_id: testProjectBId,
          release_id: testReleaseAId,
          decision: 'BLOCK',
          decided_by: userAId,
          decided_by_role: 'admin',
        })
        .select('id');

      const { data: relDecNullOrg, error: relDecNullErr } = await tenantAClient
        .from('release_decisions')
        .insert({
          id: nullOrgRelDecId,
          organization_id: null,
          project_id: testProjectAId,
          release_id: testReleaseAId,
          decision: 'BLOCK',
          decided_by: userAId,
          decided_by_role: 'admin',
        })
        .select('id');

      expect({
        insertProjectMismatchBlocked: relDecMismatchErr?.code === '42501' && relDecMismatch === null,
        insertNullOrgOnOrgProjectBlocked: relDecNullErr?.code === '42501' && relDecNullOrg === null,
      }).toEqual({
        insertProjectMismatchBlocked: true,
        insertNullOrgOnOrgProjectBlocked: true,
      });
    });

    // --------------------------------------------------------------------------
    // Scenario 30: Adjacent A — post_release_verifications isolation & alignment
    // --------------------------------------------------------------------------
    it('30. Post-release verifications enforce tenant isolation and project/organization/campaign alignment', async () => {
      const campAId = crypto.randomUUID();
      const campBId = crypto.randomUUID();
      fixtureRegistry.recordQaCampaign(campAId);
      fixtureRegistry.recordQaCampaign(campBId);
      await adminClient.from('qa_campaigns').insert([
        { id: campAId, project_id: testProjectAId, organization_id: testOrgAId, status: 'QUEUED', objective: 'regression' },
        { id: campBId, project_id: testProjectBId, organization_id: testOrgBId, status: 'QUEUED', objective: 'regression' },
      ]);

      const prvAId = crypto.randomUUID();
      const prvBId = crypto.randomUUID();
      fixtureRegistry.recordPostReleaseVerification(prvAId);
      fixtureRegistry.recordPostReleaseVerification(prvBId);
      await adminClient.from('post_release_verifications').insert([
        {
          id: prvAId,
          project_id: testProjectAId,
          organization_id: testOrgAId,
          deployment_id: 'dep_a_1',
          campaign_id: campAId,
          status: 'QUEUED',
          health_state: 'UNKNOWN',
        },
        {
          id: prvBId,
          project_id: testProjectBId,
          organization_id: testOrgBId,
          deployment_id: 'dep_b_1',
          campaign_id: campBId,
          status: 'QUEUED',
          health_state: 'UNKNOWN',
        },
      ]);

      // Positive control: Tenant A reads, creates, and updates aligned verification
      const { data: ownPrv } = await tenantAClient.from('post_release_verifications').select('id').eq('id', prvAId);
      expect(ownPrv).toHaveLength(1);

      const newPrvId = crypto.randomUUID();
      fixtureRegistry.recordPostReleaseVerification(newPrvId);
      const { error: insOwnErr } = await tenantAClient.from('post_release_verifications').insert({
        id: newPrvId,
        project_id: testProjectAId,
        organization_id: testOrgAId,
        deployment_id: 'dep_a_2',
        campaign_id: campAId,
        status: 'QUEUED',
        health_state: 'HEALTHY',
      });
      expect(insOwnErr).toBeNull();

      const { data: upOwnPrv, error: upOwnErr } = await tenantAClient
        .from('post_release_verifications')
        .update({ status: 'COMPLETED' })
        .eq('id', newPrvId)
        .select('status');
      expect(upOwnErr).toBeNull();
      expect(upOwnPrv![0].status).toBe('COMPLETED');

      // Negative controls: Tenant A cannot read/update Tenant B verification, nor mismatch org/campaign/NULL
      const { data: crossPrvB } = await tenantAClient.from('post_release_verifications').select('id').eq('id', prvBId);
      expect(crossPrvB).toHaveLength(0);

      const { data: upCrossPrvB } = await tenantAClient
        .from('post_release_verifications')
        .update({ status: 'FAILED' })
        .eq('id', prvBId)
        .select('id');
      expect(upCrossPrvB).toHaveLength(0);

      const mismatchOrgPrvId = crypto.randomUUID();
      const nullOrgPrvId = crypto.randomUUID();
      const mismatchCampPrvId = crypto.randomUUID();
      fixtureRegistry.recordPostReleaseVerification(mismatchOrgPrvId);
      fixtureRegistry.recordPostReleaseVerification(nullOrgPrvId);
      fixtureRegistry.recordPostReleaseVerification(mismatchCampPrvId);

      const { data: badOrgIns, error: badOrgErr } = await tenantAClient
        .from('post_release_verifications')
        .insert({
          id: mismatchOrgPrvId,
          project_id: testProjectAId,
          organization_id: testOrgBId,
          deployment_id: 'dep_bad_org',
          status: 'QUEUED',
          health_state: 'UNKNOWN',
        })
        .select('id');
      expect(badOrgIns).toBeNull();
      expect(badOrgErr?.code).toBe('42501');

      const { data: badNullIns, error: badNullErr } = await tenantAClient
        .from('post_release_verifications')
        .insert({
          id: nullOrgPrvId,
          project_id: testProjectAId,
          organization_id: null,
          deployment_id: 'dep_bad_null',
          status: 'QUEUED',
          health_state: 'UNKNOWN',
        })
        .select('id');
      expect(badNullIns).toBeNull();
      expect(badNullErr?.code).toBe('42501');

      const { data: badCampIns, error: badCampErr } = await tenantAClient
        .from('post_release_verifications')
        .insert({
          id: mismatchCampPrvId,
          project_id: testProjectAId,
          organization_id: testOrgAId,
          deployment_id: 'dep_bad_camp',
          campaign_id: campBId,
          status: 'QUEUED',
          health_state: 'UNKNOWN',
        })
        .select('id');
      expect(badCampIns).toBeNull();
      expect(badCampErr?.code).toBe('42501');

      const { data: badUpPrv } = await tenantAClient
        .from('post_release_verifications')
        .update({ organization_id: testOrgBId })
        .eq('id', prvAId)
        .select('id');
      expect(badUpPrv === null || badUpPrv.length === 0).toBe(true);

      const { data: intactPrvA } = await adminClient
        .from('post_release_verifications')
        .select('organization_id, project_id')
        .eq('id', prvAId)
        .single();
      expect(intactPrvA?.organization_id).toBe(testOrgAId);
      expect(intactPrvA?.project_id).toBe(testProjectAId);
    });

    // --------------------------------------------------------------------------
    // Scenario 31: Adjacent B — release_scores alignment & personal isolation
    // --------------------------------------------------------------------------
    it('31. Release scores enforce project/organization alignment and protect personal vs org boundaries', async () => {
      const persRunCId = crypto.randomUUID();
      fixtureRegistry.recordTestRun(persRunCId);
      await adminClient.from('test_runs').insert({
        id: persRunCId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        trigger_type: 'manual',
        status: 'passed',
        created_by: userCId,
      });

      const scoreAId = crypto.randomUUID();
      const scoreBId = crypto.randomUUID();
      const scorePersCId = crypto.randomUUID();
      const scoreNullOnOrgId = crypto.randomUUID();
      const scoreMismatchedId = crypto.randomUUID();
      fixtureRegistry.recordReleaseScore(scoreAId);
      fixtureRegistry.recordReleaseScore(scoreBId);
      fixtureRegistry.recordReleaseScore(scorePersCId);
      fixtureRegistry.recordReleaseScore(scoreNullOnOrgId);
      fixtureRegistry.recordReleaseScore(scoreMismatchedId);

      const baseScoreFields = {
        overall_score: 92,
        functionality_score: 95,
        ui_score: 90,
        responsive_score: 91,
        performance_score: 90,
        accessibility_score: 92,
        security_score: 94,
      };

      const { error: rsSetupErr } = await adminClient.from('release_scores').insert([
        { id: scoreAId, organization_id: testOrgAId, project_id: testProjectAId, test_run_id: testRunAId, ...baseScoreFields },
        { id: scoreBId, organization_id: testOrgBId, project_id: testProjectBId, test_run_id: testRunBId, ...baseScoreFields },
        { id: scorePersCId, organization_id: null, project_id: testPersonalProjectCId, test_run_id: persRunCId, ...baseScoreFields },
        { id: scoreNullOnOrgId, organization_id: null, project_id: testProjectAId, test_run_id: testRunAId, ...baseScoreFields },
        { id: scoreMismatchedId, organization_id: testOrgAId, project_id: testProjectBId, test_run_id: testRunBId, ...baseScoreFields },
      ]);
      expect(rsSetupErr).toBeNull();

      // Positive controls: Tenant A sees scoreAId; Personal User C sees scorePersCId
      const { data: ownScoreA } = await tenantAClient.from('release_scores').select('id').eq('id', scoreAId);
      expect(ownScoreA).toHaveLength(1);

      const { data: ownScoreC } = await personalUserCClient.from('release_scores').select('id').eq('id', scorePersCId);
      expect(ownScoreC).toHaveLength(1);

      // Negative controls: Tenant A cannot see Tenant B, Personal C, NULL-org on org project, or mismatched score
      const { data: forbiddenToA } = await tenantAClient
        .from('release_scores')
        .select('id')
        .in('id', [scoreBId, scorePersCId, scoreNullOnOrgId, scoreMismatchedId]);
      expect(forbiddenToA).toHaveLength(0);

      // Personal User C and anon cannot see org scores
      for (const client of [personalUserCClient, unauthenticatedClient]) {
        const { data: orgScores } = await client
          .from('release_scores')
          .select('id')
          .in('id', [scoreAId, scoreBId]);
        expect(orgScores).toHaveLength(0);
      }
    });

    // --------------------------------------------------------------------------
    // Scenario 32: Inactive membership blocking & cross-tenant linked FK checks
    // --------------------------------------------------------------------------
    it('32. Inactive memberships cannot authorize access and cross-tenant linked references are rejected', async () => {
      // 1. Verify suspended membership cannot access credentials or release gate tables
      if (preflight.config?.isLocal) {
        const suspendedUserId = `user_local_suspended_${crypto.randomUUID().slice(0, 8)}`;
        const localSecret =
          process.env.LOCAL_SUPABASE_JWT_SECRET?.trim() ||
          process.env.SUPABASE_JWT_SECRET?.trim() ||
          DEFAULT_LOCAL_JWT_SECRET;
        const now = Math.floor(Date.now() / 1000);
        const suspendedJwt = signHs256Jwt(
          {
            sub: suspendedUserId,
            org_id: preflight.config.tenantA.orgId,
            role: 'authenticated',
            aud: 'authenticated',
            app_metadata: { provider: 'clerk' },
            exp: now + 86400,
            iat: now,
          },
          localSecret
        );
        const suspendedClient = createClient(preflight.config.url, preflight.config.anonKey, {
          auth: { persistSession: false },
          global: { headers: { Authorization: `Bearer ${suspendedJwt}` } },
        });

        fixtureRegistry.recordMembership(testOrgAId, suspendedUserId);
        const { error: suspMemErr } = await adminClient.from('organization_memberships').upsert([
          { organization_id: testOrgAId, clerk_user_id: suspendedUserId, role: 'admin', status: 'suspended' },
        ]);
        expect(suspMemErr).toBeNull();

        const { data: suspCreds } = await suspendedClient.from('credential_records').select('id').eq('id', testCredentialAId);
        expect(suspCreds).toHaveLength(0);

        const suspCredInsId = crypto.randomUUID();
        fixtureRegistry.recordCredentialRecord(suspCredInsId);
        const { data: suspCredIns, error: suspCredInsErr } = await suspendedClient
          .from('credential_records')
          .insert({
            id: suspCredInsId,
            organization_id: testOrgAId,
            project_id: testProjectAId,
            provider: 'GITHUB',
            credential_type: 'GITHUB_TOKEN',
            display_name: 'Suspended Admin Attempt',
            created_by: suspendedUserId,
          })
          .select('id');
        expect(suspCredIns).toBeNull();
        expect(suspCredInsErr?.code).toBe('42501');

        const { data: suspRots } = await suspendedClient.from('credential_rotations').select('id').eq('id', testCredentialRotationAId);
        expect(suspRots).toHaveLength(0);

        const { data: suspLogs } = await suspendedClient.from('credential_access_logs').select('id').eq('id', testCredentialAccessLogAId);
        expect(suspLogs).toHaveLength(0);

        const { data: suspGateApps } = await suspendedClient.from('release_gate_approvals').select('id').eq('id', testGateApprovalAId);
        expect(suspGateApps).toHaveLength(0);

        const { data: suspImps } = await suspendedClient.from('release_impacts').select('id').eq('id', testReleaseImpactAId);
        expect(suspImps).toHaveLength(0);
      }

      // 2. Verify cross-tenant linked FK rejections even when row organization_id & project_id belong to Tenant A
      const badDecRefAppId = crypto.randomUUID();
      fixtureRegistry.recordReleaseGateApproval(badDecRefAppId);
      const { data: badDecApp, error: badDecAppErr } = await tenantAClient
        .from('release_gate_approvals')
        .insert({
          id: badDecRefAppId,
          decision_id: testGateDecisionBId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          status: 'PENDING',
          requester_id: userAId,
          expires_at: futureExpiry,
        })
        .select('id');
      expect(badDecApp).toBeNull();
      expect(badDecAppErr?.code).toBe('42501');

      const badEnvRefRelId = crypto.randomUUID();
      fixtureRegistry.recordRelease(badEnvRefRelId);
      const { data: badEnvRel, error: badEnvRelErr } = await tenantAClient
        .from('releases')
        .insert({
          id: badEnvRefRelId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          environment_id: testEnvironmentBId,
          version: 'v9.9.9-badenv',
          commit_sha: 'sha_badenv',
          status: 'DRAFT',
        })
        .select('id');
      expect(badEnvRel).toBeNull();
      expect(badEnvRelErr?.code).toBe('42501');

      const badPrevRelId = crypto.randomUUID();
      fixtureRegistry.recordRelease(badPrevRelId);
      const { data: badPrevRel, error: badPrevRelErr } = await tenantAClient
        .from('releases')
        .insert({
          id: badPrevRelId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          environment_id: testEnvironmentAId,
          previous_release_id: testReleaseBId,
          version: 'v9.9.9-badprev',
          commit_sha: 'sha_badprev',
          status: 'DRAFT',
        })
        .select('id');
      expect(badPrevRel).toBeNull();
      expect(badPrevRelErr?.code).toBe('42501');

      const badRelRefChkId = crypto.randomUUID();
      fixtureRegistry.recordReleaseCheck(badRelRefChkId);
      const { data: badRelChk, error: badRelChkErr } = await tenantAClient
        .from('release_checks')
        .insert({
          id: badRelRefChkId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          release_id: testReleaseBId,
          policy_level: 'STANDARD',
          status: 'QUEUED',
        })
        .select('id');
      expect(badRelChk).toBeNull();
      expect(badRelChkErr?.code).toBe('42501');

      const badRelRefDecId = crypto.randomUUID();
      fixtureRegistry.recordReleaseDecision(badRelRefDecId);
      const { data: badRelDec, error: badRelDecErr } = await tenantAClient
        .from('release_decisions')
        .insert({
          id: badRelRefDecId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          release_id: testReleaseBId,
          decision: 'APPROVE',
          decided_by: userAId,
          decided_by_role: 'admin',
        })
        .select('id');
      expect(badRelDec).toBeNull();
      expect(badRelDecErr?.code).toBe('42501');

      // 3. Verify release_decisions remains immutable to client UPDATE
      const { data: upRelDec } = await tenantAClient
        .from('release_decisions')
        .update({ decision: 'BLOCK' })
        .eq('id', testReleaseDecisionAId)
        .select('id');
      expect(upRelDec).toHaveLength(0);

      const { data: intactRelDec } = await adminClient
        .from('release_decisions')
        .select('decision')
        .eq('id', testReleaseDecisionAId)
        .single();
      expect(intactRelDec?.decision).toBe('APPROVE');
    });

    // --------------------------------------------------------------------------
    // Scenario 33: P83A-FIND-01 — Direct RPC exposure blocked & release RLS preserved
    // --------------------------------------------------------------------------
    it('33. Helper release_belongs_to_project_and_org is inaccessible via PostgREST RPC while release previous_release_id RLS works', async () => {
      const { url, anonKey, tenantA, userC } = preflight.config!;

      async function callOldPublicRpc(bearerToken: string, payload: Record<string, unknown>, schemaProfile?: string) {
        const headers: Record<string, string> = {
          apikey: anonKey,
          Authorization: `Bearer ${bearerToken}`,
          'Content-Type': 'application/json',
        };
        if (schemaProfile) {
          headers['Accept-Profile'] = schemaProfile;
          headers['Content-Profile'] = schemaProfile;
        }
        const res = await fetch(`${url}/rest/v1/rpc/release_belongs_to_project_and_org`, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });
        const text = await res.text();
        let body: any = text;
        try {
          body = JSON.parse(text);
        } catch {
          // keep text
        }
        return { status: res.status, body };
      }

      // 1. Direct PostgREST RPC calls in `public` fail identically (404 PGRST202) for anon, Tenant A, and non-member User C
      const anonOnA = await callOldPublicRpc(anonKey, {
        target_release_id: testReleaseAId,
        target_project_id: testProjectAId,
        target_org_id: testOrgAId,
      });
      const anonOnB = await callOldPublicRpc(anonKey, {
        target_release_id: testReleaseBId,
        target_project_id: testProjectBId,
        target_org_id: testOrgBId,
      });
      const tenantAOnA = await callOldPublicRpc(tenantA.jwt, {
        target_release_id: testReleaseAId,
        target_project_id: testProjectAId,
        target_org_id: testOrgAId,
      });
      const tenantAOnB = await callOldPublicRpc(tenantA.jwt, {
        target_release_id: testReleaseBId,
        target_project_id: testProjectBId,
        target_org_id: testOrgBId,
      });
      const userCOnB = await callOldPublicRpc(userC.jwt, {
        target_release_id: testReleaseBId,
        target_project_id: testProjectBId,
        target_org_id: testOrgBId,
      });

      for (const res of [anonOnA, anonOnB, tenantAOnA, tenantAOnB, userCOnB]) {
        expect(res.status).toBe(404);
        expect(res.body?.code).toBe('PGRST202');
      }

      // 2. Attempting to target `private` schema via PostgREST profile header is rejected (PGRST106)
      const privateProfileCall = await callOldPublicRpc(
        tenantA.jwt,
        { target_release_id: testReleaseBId, target_project_id: testProjectBId, target_org_id: testOrgBId },
        'private'
      );
      expect(privateProfileCall.status).toBe(406);
      expect(privateProfileCall.body?.code).toBe('PGRST106');

      if (personalUserDClient && preflight.config?.userD?.jwt) {
        const userDOnC = await callOldPublicRpc(preflight.config.userD.jwt, {
          target_release_id: testPersonalReleaseCId,
          target_project_id: testPersonalProjectCId,
          target_org_id: null,
        });
        expect(userDOnC.status).toBe(404);
        expect(userDOnC.body?.code).toBe('PGRST202');
      }

      // 3. Positive RLS controls: authorized org and personal releases with previous_release_id succeed without 42P17
      const nextOrgRelId = crypto.randomUUID();
      fixtureRegistry.recordRelease(nextOrgRelId);
      const { data: nextOrgRel, error: nextOrgRelErr } = await tenantAClient
        .from('releases')
        .insert({
          id: nextOrgRelId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          environment_id: testEnvironmentAId,
          previous_release_id: testReleaseAId,
          version: 'v1.0.1-a-chain',
          commit_sha: 'commit_rel_a_2',
          status: 'DRAFT',
        })
        .select('id, previous_release_id');
      expect(nextOrgRelErr).toBeNull();
      expect(nextOrgRel?.[0]?.previous_release_id).toBe(testReleaseAId);

      const { data: upOrgRel, error: upOrgRelErr } = await tenantAClient
        .from('releases')
        .update({ status: 'READY', previous_release_id: testReleaseAId })
        .eq('id', nextOrgRelId)
        .select('status');
      expect(upOrgRelErr).toBeNull();
      expect(upOrgRel?.[0]?.status).toBe('READY');

      const nextPersRelId = crypto.randomUUID();
      fixtureRegistry.recordRelease(nextPersRelId);
      const { data: nextPersRel, error: nextPersRelErr } = await personalUserCClient
        .from('releases')
        .insert({
          id: nextPersRelId,
          organization_id: null,
          project_id: testPersonalProjectCId,
          environment_id: testPersonalEnvironmentCId,
          previous_release_id: testPersonalReleaseCId,
          version: 'v1.0.1-c-chain',
          commit_sha: 'commit_rel_c_2',
          status: 'DRAFT',
        })
        .select('id, previous_release_id');
      expect(nextPersRelErr).toBeNull();
      expect(nextPersRel?.[0]?.previous_release_id).toBe(testPersonalReleaseCId);

      // Negative control: User D cannot link User C's personal release or read it
      if (personalUserDClient) {
        const { data: dReadC } = await personalUserDClient
          .from('releases')
          .select('id')
          .eq('id', testPersonalReleaseCId);
        expect(dReadC).toHaveLength(0);

        const dEnvId = crypto.randomUUID();
        fixtureRegistry.recordEnvironment(dEnvId);
        await adminClient.from('project_environments').insert({
          id: dEnvId,
          organization_id: null,
          project_id: testPersonalProjectDId,
          name: 'Env Personal D',
          slug: `env-d-${dEnvId.slice(0, 6)}`,
          type: 'STAGING',
          base_url: 'https://d.example.com',
          status: 'ACTIVE',
          health_status: 'HEALTHY',
        });

        const dRelAttemptId = crypto.randomUUID();
        fixtureRegistry.recordRelease(dRelAttemptId);
        const { data: dBadChain, error: dBadChainErr } = await personalUserDClient
          .from('releases')
          .insert({
            id: dRelAttemptId,
            organization_id: null,
            project_id: testPersonalProjectDId,
            environment_id: dEnvId,
            previous_release_id: testPersonalReleaseCId,
            version: 'v-hijack-prev',
            commit_sha: 'sha_hijack',
            status: 'DRAFT',
          })
          .select('id');
        expect(dBadChain).toBeNull();
        expect(dBadChainErr?.code).toBe('42501');
      }
    });

    // --------------------------------------------------------------------------
    // Scenario 34: P83A-FIND-02 — project_environments & project_sources isolation
    // --------------------------------------------------------------------------
    it('34. Project environments and project sources enforce project/org alignment, personal isolation, and UPDATE WITH CHECK', async () => {
      // Provision legitimate sources for Tenant A, Tenant B, and Personal User C
      const srcAId = crypto.randomUUID();
      const srcBId = crypto.randomUUID();
      const srcCId = crypto.randomUUID();
      fixtureRegistry.recordProjectSource(srcAId);
      fixtureRegistry.recordProjectSource(srcBId);
      fixtureRegistry.recordProjectSource(srcCId);

      // Positive controls: Tenant A and Personal User C create, read, and update project_sources
      const { error: srcAErr } = await tenantAClient.from('project_sources').insert({
        id: srcAId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        source_type: 'website',
        locator: 'https://app.tenant-a.example.com',
      });
      expect(srcAErr).toBeNull();

      await adminClient.from('project_sources').insert({
        id: srcBId,
        organization_id: testOrgBId,
        project_id: testProjectBId,
        source_type: 'website',
        locator: 'https://app.tenant-b.example.com',
      });

      const { error: srcCErr } = await personalUserCClient.from('project_sources').insert({
        id: srcCId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        source_type: 'website',
        locator: 'https://personal-c.example.com',
      });
      expect(srcCErr).toBeNull();

      const { data: readSrcA } = await tenantAClient.from('project_sources').select('id').eq('id', srcAId);
      expect(readSrcA).toHaveLength(1);
      const { data: upSrcA, error: upSrcAErr } = await tenantAClient
        .from('project_sources')
        .update({ locator: 'https://v2.tenant-a.example.com' })
        .eq('id', srcAId)
        .select('locator');
      expect(upSrcAErr).toBeNull();
      expect(upSrcA?.[0]?.locator).toBe('https://v2.tenant-a.example.com');

      // Negative controls for project_sources: cross-tenant INSERT/UPDATE, NULL org on org project, User D isolation
      const badSrcProjId = crypto.randomUUID();
      const badSrcNullId = crypto.randomUUID();
      fixtureRegistry.recordProjectSource(badSrcProjId);
      fixtureRegistry.recordProjectSource(badSrcNullId);

      const { error: badSrcProjErr } = await tenantAClient.from('project_sources').insert({
        id: badSrcProjId,
        organization_id: testOrgAId,
        project_id: testProjectBId,
        source_type: 'website',
        locator: 'https://evil-b.example.com',
      });
      expect(badSrcProjErr?.code).toBe('42501');

      const { error: badSrcNullErr } = await tenantAClient.from('project_sources').insert({
        id: badSrcNullId,
        organization_id: null,
        project_id: testProjectAId,
        source_type: 'website',
        locator: 'https://null-org.example.com',
      });
      expect(badSrcNullErr?.code).toBe('42501');

      const { data: upBadSrcOrg } = await tenantAClient
        .from('project_sources')
        .update({ organization_id: testOrgBId })
        .eq('id', srcAId)
        .select('id');
      expect(upBadSrcOrg === null || upBadSrcOrg.length === 0).toBe(true);

      const { data: upBadSrcNull } = await tenantAClient
        .from('project_sources')
        .update({ organization_id: null })
        .eq('id', srcAId)
        .select('id');
      expect(upBadSrcNull === null || upBadSrcNull.length === 0).toBe(true);

      if (personalUserDClient) {
        const { data: dReadSrcC } = await personalUserDClient.from('project_sources').select('id').eq('id', srcCId);
        expect(dReadSrcC).toHaveLength(0);
        const { data: dDelSrcC } = await personalUserDClient.from('project_sources').delete().eq('id', srcCId).select('id');
        expect(dDelSrcC).toHaveLength(0);
      }

      // Positive controls for project_environments (org with aligned source & credential; personal with aligned source)
      const envA2Id = crypto.randomUUID();
      const envC2Id = crypto.randomUUID();
      fixtureRegistry.recordEnvironment(envA2Id);
      fixtureRegistry.recordEnvironment(envC2Id);

      const { error: envA2Err } = await tenantAClient.from('project_environments').insert({
        id: envA2Id,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        source_id: srcAId,
        credential_id: testCredentialAId,
        name: 'Aligned Env A2',
        slug: `aligned-a2-${envA2Id.slice(0, 6)}`,
        type: 'STAGING',
        base_url: 'https://staging-a2.example.com',
        status: 'ACTIVE',
        health_status: 'HEALTHY',
      });
      expect(envA2Err).toBeNull();

      const { error: envC2Err } = await personalUserCClient.from('project_environments').insert({
        id: envC2Id,
        organization_id: null,
        project_id: testPersonalProjectCId,
        source_id: srcCId,
        name: 'Aligned Pers Env C2',
        slug: `aligned-c2-${envC2Id.slice(0, 6)}`,
        type: 'PREVIEW',
        base_url: 'https://preview-c2.example.com',
        status: 'ACTIVE',
        health_status: 'HEALTHY',
      });
      expect(envC2Err).toBeNull();

      // Negative controls for project_environments
      const badEnvProjId = crypto.randomUUID();
      const badEnvNullId = crypto.randomUUID();
      const badEnvSrcId = crypto.randomUUID();
      const badEnvCredId = crypto.randomUUID();
      fixtureRegistry.recordEnvironment(badEnvProjId);
      fixtureRegistry.recordEnvironment(badEnvNullId);
      fixtureRegistry.recordEnvironment(badEnvSrcId);
      fixtureRegistry.recordEnvironment(badEnvCredId);

      const { error: badEnvProjErr } = await tenantAClient.from('project_environments').insert({
        id: badEnvProjId,
        organization_id: testOrgAId,
        project_id: testProjectBId,
        name: 'Bad Env Proj',
        slug: `bad-env-proj-${badEnvProjId.slice(0, 6)}`,
        type: 'STAGING',
        base_url: 'https://bad.example.com',
        status: 'ACTIVE',
        health_status: 'HEALTHY',
      });
      expect(badEnvProjErr?.code).toBe('42501');

      const { error: badEnvNullErr } = await tenantAClient.from('project_environments').insert({
        id: badEnvNullId,
        organization_id: null,
        project_id: testProjectAId,
        name: 'Bad Env Null',
        slug: `bad-env-null-${badEnvNullId.slice(0, 6)}`,
        type: 'STAGING',
        base_url: 'https://bad-null.example.com',
        status: 'ACTIVE',
        health_status: 'HEALTHY',
      });
      expect(badEnvNullErr?.code).toBe('42501');

      const { error: badEnvSrcErr } = await tenantAClient.from('project_environments').insert({
        id: badEnvSrcId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        source_id: srcBId,
        name: 'Bad Env Foreign Src',
        slug: `bad-env-src-${badEnvSrcId.slice(0, 6)}`,
        type: 'STAGING',
        base_url: 'https://bad-src.example.com',
        status: 'ACTIVE',
        health_status: 'HEALTHY',
      });
      expect(badEnvSrcErr?.code).toBe('42501');

      const { error: badEnvCredErr } = await tenantAClient.from('project_environments').insert({
        id: badEnvCredId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        credential_id: testCredentialBId,
        name: 'Bad Env Foreign Cred',
        slug: `bad-env-cred-${badEnvCredId.slice(0, 6)}`,
        type: 'STAGING',
        base_url: 'https://bad-cred.example.com',
        status: 'ACTIVE',
        health_status: 'HEALTHY',
      });
      expect(badEnvCredErr?.code).toBe('42501');

      const { data: upBadEnvOrg } = await tenantAClient
        .from('project_environments')
        .update({ organization_id: testOrgBId })
        .eq('id', envA2Id)
        .select('id');
      expect(upBadEnvOrg === null || upBadEnvOrg.length === 0).toBe(true);

      if (personalUserDClient) {
        const { data: dReadEnvC } = await personalUserDClient.from('project_environments').select('id').eq('id', envC2Id);
        expect(dReadEnvC).toHaveLength(0);
      }

      // Personal user can delete own personal source/environment, while cross-tenant delete returns 0 rows
      const { data: crossDelEnv } = await tenantBClient.from('project_environments').delete().eq('id', envA2Id).select('id');
      expect(crossDelEnv).toHaveLength(0);
    });

    // --------------------------------------------------------------------------
    // Scenario 35: P83A-FIND-02 — qa_campaigns & fix_remediations isolation
    // --------------------------------------------------------------------------
    it('35. QA campaigns and fix remediations enforce project/org alignment, personal isolation, linked FKs, and UPDATE WITH CHECK', async () => {
      // Provision personal test run & personal issue for User C + Tenant B campaign for FK checks
      const persRunCId = crypto.randomUUID();
      const persIssueCId = crypto.randomUUID();
      const campBId = crypto.randomUUID();
      fixtureRegistry.recordTestRun(persRunCId);
      fixtureRegistry.recordIssue(persIssueCId);
      fixtureRegistry.recordQaCampaign(campBId);

      await adminClient.from('test_runs').insert({
        id: persRunCId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        trigger_type: 'manual',
        status: 'passed',
        created_by: userCId,
      });
      await adminClient.from('issues').insert({
        id: persIssueCId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        test_run_id: persRunCId,
        title: 'Personal Issue C',
        severity: 'medium',
        category: 'functional',
        status: 'open',
      });
      await adminClient.from('qa_campaigns').insert({
        id: campBId,
        project_id: testProjectBId,
        organization_id: testOrgBId,
        test_run_id: testRunBId,
        status: 'QUEUED',
        objective: 'regression',
      });

      // Positive controls: Tenant A and Personal User C create, read, and update qa_campaigns
      const campAId = crypto.randomUUID();
      const campCId = crypto.randomUUID();
      fixtureRegistry.recordQaCampaign(campAId);
      fixtureRegistry.recordQaCampaign(campCId);

      const { error: campAErr } = await tenantAClient.from('qa_campaigns').insert({
        id: campAId,
        project_id: testProjectAId,
        organization_id: testOrgAId,
        test_run_id: testRunAId,
        status: 'QUEUED',
        objective: 'regression',
      });
      expect(campAErr).toBeNull();

      const { error: campCErr } = await personalUserCClient.from('qa_campaigns').insert({
        id: campCId,
        project_id: testPersonalProjectCId,
        organization_id: null,
        test_run_id: persRunCId,
        status: 'QUEUED',
        objective: 'smoke',
      });
      expect(campCErr).toBeNull();

      const { data: upCampA, error: upCampAErr } = await tenantAClient
        .from('qa_campaigns')
        .update({ status: 'PAUSED' })
        .eq('id', campAId)
        .select('status');
      expect(upCampAErr).toBeNull();
      expect(upCampA?.[0]?.status).toBe('PAUSED');

      // Negative controls for qa_campaigns
      const badCampProjId = crypto.randomUUID();
      const badCampNullId = crypto.randomUUID();
      const badCampRunId = crypto.randomUUID();
      fixtureRegistry.recordQaCampaign(badCampProjId);
      fixtureRegistry.recordQaCampaign(badCampNullId);
      fixtureRegistry.recordQaCampaign(badCampRunId);

      const { error: badCampProjErr } = await tenantAClient.from('qa_campaigns').insert({
        id: badCampProjId,
        project_id: testProjectBId,
        organization_id: testOrgAId,
        status: 'QUEUED',
        objective: 'smoke',
      });
      expect(badCampProjErr?.code).toBe('42501');

      const { error: badCampNullErr } = await tenantAClient.from('qa_campaigns').insert({
        id: badCampNullId,
        project_id: testProjectAId,
        organization_id: null,
        status: 'QUEUED',
        objective: 'smoke',
      });
      expect(badCampNullErr?.code).toBe('42501');

      const { error: badCampRunErr } = await tenantAClient.from('qa_campaigns').insert({
        id: badCampRunId,
        project_id: testProjectAId,
        organization_id: testOrgAId,
        test_run_id: testRunBId,
        status: 'QUEUED',
        objective: 'smoke',
      });
      expect(badCampRunErr?.code).toBe('42501');

      const { data: upBadCampOrg } = await tenantAClient
        .from('qa_campaigns')
        .update({ organization_id: testOrgBId })
        .eq('id', campAId)
        .select('id');
      expect(upBadCampOrg === null || upBadCampOrg.length === 0).toBe(true);

      // Positive controls: Tenant A and Personal User C create, read, and update fix_remediations
      const fixAId = crypto.randomUUID();
      const fixCId = crypto.randomUUID();
      fixtureRegistry.recordFixRemediation(fixAId);
      fixtureRegistry.recordFixRemediation(fixCId);

      const { error: fixAErr } = await tenantAClient.from('fix_remediations').insert({
        id: fixAId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        issue_id: testIssueAId,
        test_run_id: testRunAId,
        campaign_id: campAId,
        requester_user_id: userAId,
        source_commit_sha: 'sha_fix_a',
        mode: 'PLAN_ONLY',
        status: 'REQUESTED',
      });
      expect(fixAErr).toBeNull();

      const { error: fixCErr } = await personalUserCClient.from('fix_remediations').insert({
        id: fixCId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        issue_id: persIssueCId,
        test_run_id: persRunCId,
        campaign_id: campCId,
        requester_user_id: userCId,
        source_commit_sha: 'sha_fix_c',
        mode: 'PLAN_ONLY',
        status: 'REQUESTED',
      });
      expect(fixCErr).toBeNull();

      const { data: upFixA, error: upFixAErr } = await tenantAClient
        .from('fix_remediations')
        .update({ status: 'AUTHORIZED' })
        .eq('id', fixAId)
        .select('status');
      expect(upFixAErr).toBeNull();
      expect(upFixA?.[0]?.status).toBe('AUTHORIZED');

      // Negative controls for fix_remediations
      const badFixProjId = crypto.randomUUID();
      const badFixNullId = crypto.randomUUID();
      const badFixIssId = crypto.randomUUID();
      const badFixCampId = crypto.randomUUID();
      fixtureRegistry.recordFixRemediation(badFixProjId);
      fixtureRegistry.recordFixRemediation(badFixNullId);
      fixtureRegistry.recordFixRemediation(badFixIssId);
      fixtureRegistry.recordFixRemediation(badFixCampId);

      const { error: badFixProjErr } = await tenantAClient.from('fix_remediations').insert({
        id: badFixProjId,
        organization_id: testOrgAId,
        project_id: testProjectBId,
        issue_id: testIssueBId,
        requester_user_id: userAId,
        source_commit_sha: 'sha_bad',
        mode: 'PLAN_ONLY',
        status: 'REQUESTED',
      });
      expect(badFixProjErr?.code).toBe('42501');

      const { error: badFixNullErr } = await tenantAClient.from('fix_remediations').insert({
        id: badFixNullId,
        organization_id: null,
        project_id: testProjectAId,
        issue_id: testIssueAId,
        requester_user_id: userAId,
        source_commit_sha: 'sha_bad_null',
        mode: 'PLAN_ONLY',
        status: 'REQUESTED',
      });
      expect(badFixNullErr?.code).toBe('42501');

      const { error: badFixIssErr } = await tenantAClient.from('fix_remediations').insert({
        id: badFixIssId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        issue_id: testIssueBId,
        requester_user_id: userAId,
        source_commit_sha: 'sha_bad_iss',
        mode: 'PLAN_ONLY',
        status: 'REQUESTED',
      });
      expect(badFixIssErr?.code).toBe('42501');

      const { error: badFixCampErr } = await tenantAClient.from('fix_remediations').insert({
        id: badFixCampId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        issue_id: testIssueAId,
        campaign_id: campBId,
        requester_user_id: userAId,
        source_commit_sha: 'sha_bad_camp',
        mode: 'PLAN_ONLY',
        status: 'REQUESTED',
      });
      expect(badFixCampErr?.code).toBe('42501');

      const { data: upBadFixOrg } = await tenantAClient
        .from('fix_remediations')
        .update({ organization_id: testOrgBId })
        .eq('id', fixAId)
        .select('id');
      expect(upBadFixOrg === null || upBadFixOrg.length === 0).toBe(true);

      if (personalUserDClient) {
        const { data: dReadCampC } = await personalUserDClient.from('qa_campaigns').select('id').eq('id', campCId);
        expect(dReadCampC).toHaveLength(0);
        const { data: dReadFixC } = await personalUserDClient.from('fix_remediations').select('id').eq('id', fixCId);
        expect(dReadFixC).toHaveLength(0);
      }
    });

    // --------------------------------------------------------------------------
    // Scenario 36: P83A-FIND-03 — post_release_verifications.deployment_id integrity
    // --------------------------------------------------------------------------
    it('36. Post-release verifications allow aligned and external deployment_id values while blocking cross-tenant deployment UUIDs', async () => {
      const depAId = crypto.randomUUID();
      const depBId = crypto.randomUUID();
      fixtureRegistry.recordDeployment(depAId);
      fixtureRegistry.recordDeployment(depBId);

      await adminClient.from('deployments').insert([
        {
          id: depAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          environment_id: testEnvironmentAId,
          commit_sha: 'sha_prv_dep_a',
          provider: 'GENERIC',
          status: 'SUCCEEDED',
          trigger: 'MANUAL',
        },
        {
          id: depBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          environment_id: testEnvironmentBId,
          commit_sha: 'sha_prv_dep_b',
          provider: 'GENERIC',
          status: 'SUCCEEDED',
          trigger: 'MANUAL',
        },
      ]);

      // Positive 1: aligned Tenant A deployment UUID string
      const prvUuidId = crypto.randomUUID();
      fixtureRegistry.recordPostReleaseVerification(prvUuidId);
      const { error: prvUuidErr } = await tenantAClient.from('post_release_verifications').insert({
        id: prvUuidId,
        project_id: testProjectAId,
        organization_id: testOrgAId,
        deployment_id: depAId,
        status: 'QUEUED',
        health_state: 'UNKNOWN',
      });
      expect(prvUuidErr).toBeNull();

      // Positive 2: non-UUID external deployment string preserved
      const prvExtId = crypto.randomUUID();
      fixtureRegistry.recordPostReleaseVerification(prvExtId);
      const { error: prvExtErr } = await tenantAClient.from('post_release_verifications').insert({
        id: prvExtId,
        project_id: testProjectAId,
        organization_id: testOrgAId,
        deployment_id: 'vercel-dpl-external-84',
        status: 'QUEUED',
        health_state: 'UNKNOWN',
      });
      expect(prvExtErr).toBeNull();

      // Negative 1: cross-tenant Tenant B deployment UUID rejected on INSERT
      const prvBadDepId = crypto.randomUUID();
      fixtureRegistry.recordPostReleaseVerification(prvBadDepId);
      const { data: badDepIns, error: badDepErr } = await tenantAClient
        .from('post_release_verifications')
        .insert({
          id: prvBadDepId,
          project_id: testProjectAId,
          organization_id: testOrgAId,
          deployment_id: depBId,
          status: 'QUEUED',
          health_state: 'UNKNOWN',
        })
        .select('id');
      expect(badDepIns).toBeNull();
      expect(badDepErr?.code).toBe('42501');

      // Negative 2: UPDATE reassigning deployment_id to Tenant B deployment UUID rejected
      const { data: badDepUp, error: badDepUpErr } = await tenantAClient
        .from('post_release_verifications')
        .update({ deployment_id: depBId })
        .eq('id', prvUuidId)
        .select('id');
      expect(badDepUp === null || badDepUp.length === 0).toBe(true);
      expect(badDepUpErr?.code).toBe('42501');

      const { data: intactPrv } = await adminClient
        .from('post_release_verifications')
        .select('deployment_id')
        .eq('id', prvUuidId)
        .single();
      expect(intactPrv?.deployment_id).toBe(depAId);
    });

    // --------------------------------------------------------------------------
    // Scenario 37: P83A-FIND-04 — deployments/test_runs SELECT & release_scores run org alignment
    // --------------------------------------------------------------------------
    it('37. Deployments SELECT, test_runs SELECT, and release_scores SELECT reject project/org mismatches', async () => {
      const alignedDepId = crypto.randomUUID();
      const mismatchedDepId = crypto.randomUUID();
      const nullRunOnOrgId = crypto.randomUUID();
      const mismatchedRunId = crypto.randomUUID();
      const alignedScoreId = crypto.randomUUID();
      const mismatchedRunScoreId = crypto.randomUUID();

      fixtureRegistry.recordDeployment(alignedDepId);
      fixtureRegistry.recordDeployment(mismatchedDepId);
      fixtureRegistry.recordTestRun(nullRunOnOrgId);
      fixtureRegistry.recordTestRun(mismatchedRunId);
      fixtureRegistry.recordReleaseScore(alignedScoreId);
      fixtureRegistry.recordReleaseScore(mismatchedRunScoreId);

      // Admin injects simulated legacy/corrupted rows to validate SELECT RLS enforcement
      await adminClient.from('deployments').insert([
        {
          id: alignedDepId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          environment_id: testEnvironmentAId,
          commit_sha: 'sha_dep_ok',
          provider: 'GENERIC',
          status: 'SUCCEEDED',
          trigger: 'MANUAL',
        },
        {
          id: mismatchedDepId,
          organization_id: testOrgAId,
          project_id: testProjectBId,
          environment_id: testEnvironmentBId,
          commit_sha: 'sha_dep_mismatch',
          provider: 'GENERIC',
          status: 'SUCCEEDED',
          trigger: 'MANUAL',
        },
      ]);

      await adminClient.from('test_runs').insert([
        {
          id: nullRunOnOrgId,
          organization_id: null,
          project_id: testProjectAId,
          trigger_type: 'manual',
          status: 'passed',
          created_by: userAId,
        },
        {
          id: mismatchedRunId,
          organization_id: testOrgBId,
          project_id: testProjectAId,
          trigger_type: 'manual',
          status: 'passed',
          created_by: userBId,
        },
      ]);

      await adminClient.from('release_scores').insert([
        {
          id: alignedScoreId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          test_run_id: testRunAId,
          overall_score: 90,
          functionality_score: 90,
          ui_score: 90,
          responsive_score: 90,
          performance_score: 90,
          accessibility_score: 90,
          security_score: 90,
          recommendation: 'GO',
          risk_level: 'LOW',
          confidence_level: 'HIGH',
          scoring_version: 'v1',
          blockers_count: 0,
          reliability_score: 90,
          coverage_score: 90,
        },
        {
          id: mismatchedRunScoreId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          test_run_id: mismatchedRunId,
          overall_score: 50,
          functionality_score: 50,
          ui_score: 50,
          responsive_score: 50,
          performance_score: 50,
          accessibility_score: 50,
          security_score: 50,
          recommendation: 'NO_GO',
          risk_level: 'HIGH',
          confidence_level: 'LOW',
          scoring_version: 'v1',
          blockers_count: 2,
          reliability_score: 50,
          coverage_score: 50,
        },
      ]);

      // Tenant A sees aligned deployment and score, but mismatched rows are strictly hidden
      const { data: depRes } = await tenantAClient
        .from('deployments')
        .select('id')
        .in('id', [alignedDepId, mismatchedDepId]);
      expect(depRes?.map((r) => r.id)).toEqual([alignedDepId]);

      const { data: runRes } = await tenantAClient
        .from('test_runs')
        .select('id')
        .in('id', [testRunAId, nullRunOnOrgId, mismatchedRunId]);
      expect(runRes?.map((r) => r.id)).toEqual([testRunAId]);

      const { data: scoreRes } = await tenantAClient
        .from('release_scores')
        .select('id')
        .in('id', [alignedScoreId, mismatchedRunScoreId]);
      expect(scoreRes?.map((r) => r.id)).toEqual([alignedScoreId]);
    });

    // --------------------------------------------------------------------------
    // Scenario 38: P83A-FIND-05 & Inactive Membership on Newly Hardened Tables
    // --------------------------------------------------------------------------
    it('38. Least-privilege anon restrictions and suspended membership denial hold across newly hardened tables', async () => {
      // 1. Anon writes on restricted tables fail cleanly (42501), while SELECT on client tables still returns [] without error
      const { error: anonSecInsErr } = await unauthenticatedClient.from('credential_secrets').insert({
        id: crypto.randomUUID(),
        credential_id: testCredentialAId,
        encrypted_data: 'anon_bad',
        iv: 'iv',
        auth_tag: 'tag',
      });
      expect(anonSecInsErr?.code).toBe('42501');

      const { error: anonScoreInsErr } = await unauthenticatedClient.from('release_scores').insert({
        id: crypto.randomUUID(),
        organization_id: testOrgAId,
        project_id: testProjectAId,
        test_run_id: testRunAId,
        overall_score: 100,
        functionality_score: 100,
        ui_score: 100,
        responsive_score: 100,
        performance_score: 100,
        accessibility_score: 100,
        security_score: 100,
        recommendation: 'GO',
        risk_level: 'LOW',
        confidence_level: 'HIGH',
        scoring_version: 'v1',
        blockers_count: 0,
        reliability_score: 100,
        coverage_score: 100,
      });
      expect(anonScoreInsErr?.code).toBe('42501');

      for (const tbl of ['project_environments', 'project_sources', 'fix_remediations', 'qa_campaigns', 'deployments']) {
        const { data, error } = await unauthenticatedClient.from(tbl).select('id').limit(5);
        expect(error).toBeNull();
        expect(data).toHaveLength(0);
      }

      // 2. Suspended Org A member cannot read or write newly hardened tables
      if (preflight.config?.isLocal) {
        const suspUserId = `user_local_suspended_84_${crypto.randomUUID().slice(0, 8)}`;
        fixtureRegistry.recordMembership(testOrgAId, suspUserId);
        await adminClient.from('organization_memberships').insert({
          organization_id: testOrgAId,
          clerk_user_id: suspUserId,
          role: 'admin',
          status: 'suspended',
        });

        const localSecret =
          process.env.LOCAL_SUPABASE_JWT_SECRET?.trim() ||
          process.env.SUPABASE_JWT_SECRET?.trim() ||
          DEFAULT_LOCAL_JWT_SECRET;
        const now = Math.floor(Date.now() / 1000);
        const suspClient = createClient(preflight.config.url, preflight.config.anonKey, {
          auth: { persistSession: false },
          global: {
            headers: {
              Authorization: `Bearer ${signHs256Jwt(
                {
                  sub: suspUserId,
                  org_id: preflight.config.tenantA.orgId,
                  role: 'authenticated',
                  aud: 'authenticated',
                  exp: now + 3600,
                  iat: now,
                },
                localSecret
              )}`,
            },
          },
        });

        const { data: suspEnvs } = await suspClient.from('project_environments').select('id').eq('project_id', testProjectAId);
        expect(suspEnvs).toHaveLength(0);
        const { data: suspSrcs } = await suspClient.from('project_sources').select('id').eq('project_id', testProjectAId);
        expect(suspSrcs).toHaveLength(0);
        const { data: suspCamps } = await suspClient.from('qa_campaigns').select('id').eq('project_id', testProjectAId);
        expect(suspCamps).toHaveLength(0);
        const { data: suspFixes } = await suspClient.from('fix_remediations').select('id').eq('project_id', testProjectAId);
        expect(suspFixes).toHaveLength(0);
        const { data: suspRuns } = await suspClient.from('test_runs').select('id').eq('id', testRunAId);
        expect(suspRuns).toHaveLength(0);

        const { error: suspEnvInsErr } = await suspClient.from('project_environments').insert({
          id: crypto.randomUUID(),
          organization_id: testOrgAId,
          project_id: testProjectAId,
          name: 'Suspended Env Attempt',
          slug: `susp-env-${crypto.randomUUID().slice(0, 6)}`,
          type: 'STAGING',
          base_url: 'https://susp.example.com',
          status: 'ACTIVE',
          health_status: 'HEALTHY',
        });
        expect(suspEnvInsErr?.code).toBe('42501');
      }
    });
  });

  // ============================================================================
  // TIER 4 — PROMPT 86 WORKER RPC LOCKDOWN & REMAINING SURFACE ISOLATION
  // ============================================================================
  describe('Tier 4 — Worker Execution RPC Lockdown, Remaining Tables & Least Privilege', () => {
    const t4DepAId = crypto.randomUUID();
    const t4DepBId = crypto.randomUUID();
    const t4DepCId = crypto.randomUUID();
    const t4RelAId = crypto.randomUUID();
    const t4RelBId = crypto.randomUUID();
    const t4RelCId = crypto.randomUUID();
    const t4CampAId = crypto.randomUUID();
    const t4CampBId = crypto.randomUUID();
    const t4CampCId = crypto.randomUUID();
    const t4SrcAId = crypto.randomUUID();
    const t4SrcBId = crypto.randomUUID();
    const t4SrcCId = crypto.randomUUID();
    const t4FixAId = crypto.randomUUID();
    const t4FixBId = crypto.randomUUID();
    const t4GatePolAId = crypto.randomUUID();
    const t4GatePolBId = crypto.randomUUID();
    const t4GateDecAId = crypto.randomUUID();
    const t4GateDecBId = crypto.randomUUID();
    const t4PersRunCId = crypto.randomUUID();
    const t4PersIssCId = crypto.randomUUID();

    beforeAll(async () => {
      fixtureRegistry.recordProjectSource(t4SrcAId);
      fixtureRegistry.recordProjectSource(t4SrcBId);
      fixtureRegistry.recordProjectSource(t4SrcCId);
      const { error: srcErr } = await adminClient.from('project_sources').insert([
        { id: t4SrcAId, organization_id: testOrgAId, project_id: testProjectAId, source_type: 'website', locator: 'https://t4-a.example.com' },
        { id: t4SrcBId, organization_id: testOrgBId, project_id: testProjectBId, source_type: 'website', locator: 'https://t4-b.example.com' },
        { id: t4SrcCId, organization_id: null, project_id: testPersonalProjectCId, source_type: 'website', locator: 'https://t4-c.example.com' },
      ]);
      if (srcErr) throw new Error(`Tier4 setup (project_sources): ${sanitizeErrorMessage(srcErr.message)}`);

      fixtureRegistry.recordDeployment(t4DepAId);
      fixtureRegistry.recordDeployment(t4DepBId);
      fixtureRegistry.recordDeployment(t4DepCId);
      const { error: depErr } = await adminClient.from('deployments').insert([
        { id: t4DepAId, organization_id: testOrgAId, project_id: testProjectAId, environment_id: testEnvironmentAId, commit_sha: 't4_sha_a', status: 'SUCCEEDED' },
        { id: t4DepBId, organization_id: testOrgBId, project_id: testProjectBId, environment_id: testEnvironmentBId, commit_sha: 't4_sha_b', status: 'SUCCEEDED' },
        { id: t4DepCId, organization_id: null, project_id: testPersonalProjectCId, environment_id: testPersonalEnvironmentCId, commit_sha: 't4_sha_c', status: 'SUCCEEDED' },
      ]);
      if (depErr) throw new Error(`Tier4 setup (deployments): ${sanitizeErrorMessage(depErr.message)}`);

      fixtureRegistry.recordRelease(t4RelAId);
      fixtureRegistry.recordRelease(t4RelBId);
      fixtureRegistry.recordRelease(t4RelCId);
      const { error: relErr } = await adminClient.from('releases').insert([
        { id: t4RelAId, organization_id: testOrgAId, project_id: testProjectAId, environment_id: testEnvironmentAId, version: 't4-v1-a', commit_sha: 't4_rel_a', status: 'READY' },
        { id: t4RelBId, organization_id: testOrgBId, project_id: testProjectBId, environment_id: testEnvironmentBId, version: 't4-v1-b', commit_sha: 't4_rel_b', status: 'READY' },
        { id: t4RelCId, organization_id: null, project_id: testPersonalProjectCId, environment_id: testPersonalEnvironmentCId, version: 't4-v1-c', commit_sha: 't4_rel_c', status: 'READY' },
      ]);
      if (relErr) throw new Error(`Tier4 setup (releases): ${sanitizeErrorMessage(relErr.message)}`);

      fixtureRegistry.recordQaCampaign(t4CampAId);
      fixtureRegistry.recordQaCampaign(t4CampBId);
      fixtureRegistry.recordQaCampaign(t4CampCId);
      const { error: campErr } = await adminClient.from('qa_campaigns').insert([
        { id: t4CampAId, organization_id: testOrgAId, project_id: testProjectAId, status: 'PAUSED', objective: 'regression' },
        { id: t4CampBId, organization_id: testOrgBId, project_id: testProjectBId, status: 'PAUSED', objective: 'regression' },
        { id: t4CampCId, organization_id: null, project_id: testPersonalProjectCId, status: 'PAUSED', objective: 'regression' },
      ]);
      if (campErr) throw new Error(`Tier4 setup (qa_campaigns): ${sanitizeErrorMessage(campErr.message)}`);

      fixtureRegistry.recordFixRemediation(t4FixAId);
      fixtureRegistry.recordFixRemediation(t4FixBId);
      const { error: fixErr } = await adminClient.from('fix_remediations').insert([
        { id: t4FixAId, organization_id: testOrgAId, project_id: testProjectAId, issue_id: testIssueAId, requester_user_id: userAId, source_commit_sha: 'sha_fix_a', mode: 'PLAN_ONLY', status: 'REQUESTED' },
        { id: t4FixBId, organization_id: testOrgBId, project_id: testProjectBId, issue_id: testIssueBId, requester_user_id: userBId, source_commit_sha: 'sha_fix_b', mode: 'PLAN_ONLY', status: 'REQUESTED' },
      ]);
      if (fixErr) throw new Error(`Tier4 setup (fix_remediations): ${sanitizeErrorMessage(fixErr.message)}`);

      fixtureRegistry.recordReleaseGatePolicy(t4GatePolAId);
      fixtureRegistry.recordReleaseGatePolicy(t4GatePolBId);
      const { error: polErr } = await adminClient.from('release_gate_policies').insert([
        { id: t4GatePolAId, organization_id: testOrgAId, project_id: testProjectAId, name: 'Tier4 Pol A', version: '1.0.0', rules: [] },
        { id: t4GatePolBId, organization_id: testOrgBId, project_id: testProjectBId, name: 'Tier4 Pol B', version: '1.0.0', rules: [] },
      ]);
      if (polErr) throw new Error(`Tier4 setup (release_gate_policies): ${sanitizeErrorMessage(polErr.message)}`);

      fixtureRegistry.recordReleaseGateDecision(t4GateDecAId);
      fixtureRegistry.recordReleaseGateDecision(t4GateDecBId);
      const { error: gdecErr } = await adminClient.from('release_gate_decisions').insert([
        { id: t4GateDecAId, organization_id: testOrgAId, project_id: testProjectAId, release_id: t4RelAId, policy_id: t4GatePolAId, decision: 'PASS', evaluated_by: userAId },
        { id: t4GateDecBId, organization_id: testOrgBId, project_id: testProjectBId, release_id: t4RelBId, policy_id: t4GatePolBId, decision: 'BLOCK', evaluated_by: userBId },
      ]);
      if (gdecErr) throw new Error(`Tier4 setup (release_gate_decisions): ${sanitizeErrorMessage(gdecErr.message)}`);

      fixtureRegistry.recordTestRun(t4PersRunCId);
      const { error: persRunErr } = await adminClient.from('test_runs').insert({
        id: t4PersRunCId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        status: 'passed',
        trigger_type: 'manual',
        created_by: userCId,
      });
      if (persRunErr) throw new Error(`Tier4 setup (pers test_run): ${sanitizeErrorMessage(persRunErr.message)}`);

      fixtureRegistry.recordIssue(t4PersIssCId);
      const { error: persIssErr } = await adminClient.from('issues').insert({
        id: t4PersIssCId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        test_run_id: t4PersRunCId,
        title: 'Tier4 Personal Issue C',
        severity: 'high',
        category: 'functional',
        status: 'open',
      });
      if (persIssErr) throw new Error(`Tier4 setup (pers issue): ${sanitizeErrorMessage(persIssErr.message)}`);
    });

    // --------------------------------------------------------------------------
    // Scenario 39: P85-FIND-01 — Worker Execution RPCs Strictly Locked to service_role
    // --------------------------------------------------------------------------
    it('39. Worker execution RPCs reject anon and authenticated callers while service_role acquire, heartbeat, and recovery succeed', async () => {
      const { url, anonKey, tenantA, tenantB, userC } = preflight.config!;

      // Set up disposable queued run & exhausted stale run scoped to Tenant B (plus ensure source_url set)
      await adminClient.from('projects').update({ source_url: 'https://secret-worker-b.internal/app' }).eq('id', testProjectBId);

      const queuedRunBId = crypto.randomUUID();
      const exhaustedRunBId = crypto.randomUUID();
      fixtureRegistry.recordTestRun(queuedRunBId);
      fixtureRegistry.recordTestRun(exhaustedRunBId);

      // Pause Campaign A temporarily so acquire_execution_job TEST_RUN mode tests queuedRunBId cleanly
      const pastIso = new Date(Date.now() - 120_000).toISOString();
      const { error: runInsErr } = await adminClient.from('test_runs').insert([
        {
          id: queuedRunBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          trigger_type: 'manual',
          status: 'queued',
          worker_id: null,
          attempt: 0,
          max_attempts: 3,
          lease_expires_at: null,
          created_by: userBId,
          created_at: '2020-01-01T00:00:00.000Z',
        },
        {
          id: exhaustedRunBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          trigger_type: 'manual',
          status: 'running',
          worker_id: 'stale-worker-b',
          attempt: 3,
          max_attempts: 3,
          lease_expires_at: pastIso,
          created_by: userBId,
          created_at: new Date().toISOString(),
        },
      ]);
      expect(runInsErr).toBeNull();

      async function invokeRpcPostgrest(fnName: string, bearer: string, body: Record<string, unknown>) {
        const res = await fetch(`${url}/rest/v1/rpc/${fnName}`, {
          method: 'POST',
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${bearer}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        const text = await res.text();
        let parsed: any = text;
        try {
          parsed = JSON.parse(text);
        } catch {
          // keep text
        }
        return { ok: res.ok, status: res.status, body: parsed };
      }

      const callers = [
        { label: 'anon', token: anonKey },
        { label: 'tenantA', token: tenantA.jwt },
        { label: 'tenantB', token: tenantB.jwt },
        { label: 'userC', token: userC.jwt },
      ];

      for (const caller of callers) {
        const acqRes = await invokeRpcPostgrest('acquire_execution_job', caller.token, {
          p_worker_id: `attacker-${caller.label}`,
          p_lease_seconds: 120,
          p_supported_types: ['TEST_RUN'],
        });
        const hbRes = await invokeRpcPostgrest('heartbeat_execution_job', caller.token, {
          p_job_id: queuedRunBId,
          p_job_type: 'TEST_RUN',
          p_worker_id: `attacker-${caller.label}`,
          p_lease_seconds: 180,
        });
        const failRes = await invokeRpcPostgrest('fail_exhausted_stale_jobs', caller.token, {});

        for (const r of [acqRes, hbRes, failRes]) {
          expect(r.ok).toBe(false);
          expect([401, 403, 404]).toContain(r.status);
          expect(['42501', 'PGRST202']).toContain(r.body?.code);
        }
      }

      // Verify queued & exhausted Tenant B runs were completely untouched by unauthorized RPC attempts
      const { data: queuedBefore } = await adminClient
        .from('test_runs')
        .select('status, worker_id')
        .eq('id', queuedRunBId)
        .single();
      expect(queuedBefore?.status).toBe('queued');
      expect(queuedBefore?.worker_id).toBeNull();

      // Verify SQL fallback attempt by Tenant A cannot see or mutate Tenant B queued run
      const { data: fallbackSelect } = await tenantAClient.from('test_runs').select('id').eq('id', queuedRunBId);
      expect(fallbackSelect).toHaveLength(0);
      const { data: fallbackUpdate } = await tenantAClient
        .from('test_runs')
        .update({ status: 'running', worker_id: 'attacker-fallback' })
        .eq('id', queuedRunBId)
        .select('id');
      expect(fallbackUpdate).toHaveLength(0);

      // Verify service_role worker execution RPCs remain operational
      const legitWorkerId = `worker-p86-${crypto.randomUUID().slice(0, 6)}`;
      const { data: acquired, error: acqSvcErr } = await adminClient.rpc('acquire_execution_job', {
        p_worker_id: legitWorkerId,
        p_lease_seconds: 120,
        p_supported_types: ['TEST_RUN'],
      });
      expect(acqSvcErr).toBeNull();
      expect(Array.isArray(acquired)).toBe(true);
      expect(acquired?.length).toBeGreaterThanOrEqual(1);
      const claimed = acquired?.find((r: any) => r.job_id === queuedRunBId);
      expect(claimed).toBeDefined();
      expect(claimed?.worker_id).toBe(legitWorkerId);
      expect(claimed?.target_url).toBe('https://secret-worker-b.internal/app');

      const { data: hbRenewed, error: hbSvcErr } = await adminClient.rpc('heartbeat_execution_job', {
        p_job_id: queuedRunBId,
        p_job_type: 'TEST_RUN',
        p_worker_id: legitWorkerId,
        p_lease_seconds: 180,
      });
      expect(hbSvcErr).toBeNull();
      expect(hbRenewed).toBe(true);

      const { data: recoveredCnt, error: recSvcErr } = await adminClient.rpc('fail_exhausted_stale_jobs');
      expect(recSvcErr).toBeNull();
      expect(typeof recoveredCnt).toBe('number');
      expect(recoveredCnt).toBeGreaterThanOrEqual(1);

      const { data: failedRow } = await adminClient
        .from('test_runs')
        .select('status, error_code')
        .eq('id', exhaustedRunBId)
        .single();
      expect(failedRow?.status).toBe('failed');
      expect(failedRow?.error_code).toBe('MAX_ATTEMPTS_EXCEEDED');
    });

    // --------------------------------------------------------------------------
    // Scenario 40: P85-FIND-02 — deployment_events Hardening & return=minimal Probes
    // --------------------------------------------------------------------------
    it('40. Deployment events block anon and cross-tenant minimal-return INSERT bypasses while preserving org, personal, and service-role flows', async () => {
      const { url, anonKey, tenantA } = preflight.config!;

      async function insertDeploymentEventMinimal(bearer: string, row: Record<string, unknown>) {
        const res = await fetch(`${url}/rest/v1/deployment_events`, {
          method: 'POST',
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${bearer}`,
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          },
          body: JSON.stringify(row),
        });
        const text = await res.text();
        let body: any = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = text;
        }
        return { ok: res.ok, status: res.status, body };
      }

      // 1. Negative controls (Prefer: return=minimal so SELECT policy cannot obscure INSERT failure)
      const anonNullOrgB = crypto.randomUUID();
      const tenantANullOrgB = crypto.randomUUID();
      const tenantAOrgBProjA = crypto.randomUUID();
      const tenantAOrgAProjB = crypto.randomUUID();
      const tenantANullProjOrgA = crypto.randomUUID();
      const tenantAForeignDep = crypto.randomUUID();
      const tenantAForeignGate = crypto.randomUUID();
      for (const id of [
        anonNullOrgB,
        tenantANullOrgB,
        tenantAOrgBProjA,
        tenantAOrgAProjB,
        tenantANullProjOrgA,
        tenantAForeignDep,
        tenantAForeignGate,
      ]) {
        fixtureRegistry.recordDeploymentEvent(id);
      }

      const badAttempts = [
        await insertDeploymentEventMinimal(anonKey, {
          id: anonNullOrgB,
          project_id: testProjectBId,
          organization_id: null,
          provider: 'VERCEL',
          deployment_status: 'READY',
        }),
        await insertDeploymentEventMinimal(tenantA.jwt, {
          id: tenantANullOrgB,
          project_id: testProjectBId,
          organization_id: null,
          provider: 'VERCEL',
          deployment_status: 'READY',
        }),
        await insertDeploymentEventMinimal(tenantA.jwt, {
          id: tenantAOrgBProjA,
          project_id: testProjectAId,
          organization_id: testOrgBId,
          provider: 'VERCEL',
          deployment_status: 'READY',
        }),
        await insertDeploymentEventMinimal(tenantA.jwt, {
          id: tenantAOrgAProjB,
          project_id: testProjectBId,
          organization_id: testOrgAId,
          provider: 'VERCEL',
          deployment_status: 'READY',
        }),
        await insertDeploymentEventMinimal(tenantA.jwt, {
          id: tenantANullProjOrgA,
          project_id: null,
          organization_id: testOrgAId,
          provider: 'VERCEL',
          deployment_status: 'READY',
        }),
        await insertDeploymentEventMinimal(tenantA.jwt, {
          id: tenantAForeignDep,
          project_id: testProjectAId,
          organization_id: testOrgAId,
          deployment_id: t4DepBId,
          provider: 'VERCEL',
          deployment_status: 'READY',
        }),
        await insertDeploymentEventMinimal(tenantA.jwt, {
          id: tenantAForeignGate,
          project_id: testProjectAId,
          organization_id: testOrgAId,
          gate_decision_id: t4GateDecBId,
          provider: 'VERCEL',
          deployment_status: 'READY',
        }),
      ];

      for (const res of badAttempts) {
        expect(res.ok).toBe(false);
        expect([401, 403]).toContain(res.status);
        expect(res.body?.code).toBe('42501');
      }

      const { data: persistedBad } = await adminClient
        .from('deployment_events')
        .select('id')
        .in('id', [
          anonNullOrgB,
          tenantANullOrgB,
          tenantAOrgBProjA,
          tenantAOrgAProjB,
          tenantANullProjOrgA,
          tenantAForeignDep,
          tenantAForeignGate,
        ]);
      expect(persistedBad).toHaveLength(0);

      // 2. Positive controls: Tenant A, Personal User C, Tenant B, and service_role unmatched webhook
      const validEvAId = crypto.randomUUID();
      const validEvBId = crypto.randomUUID();
      const validEvCId = crypto.randomUUID();
      const validSvcUnmatchedId = crypto.randomUUID();
      fixtureRegistry.recordDeploymentEvent(validEvAId);
      fixtureRegistry.recordDeploymentEvent(validEvBId);
      fixtureRegistry.recordDeploymentEvent(validEvCId);
      fixtureRegistry.recordDeploymentEvent(validSvcUnmatchedId);

      const { data: insA, error: errA } = await tenantAClient
        .from('deployment_events')
        .insert({
          id: validEvAId,
          project_id: testProjectAId,
          organization_id: testOrgAId,
          deployment_id: t4DepAId,
          environment_id: testEnvironmentAId,
          release_id: t4RelAId,
          campaign_id: t4CampAId,
          gate_decision_id: t4GateDecAId,
          provider: 'VERCEL',
          deployment_status: 'READY',
        })
        .select('id');
      expect(errA).toBeNull();
      expect(insA).toHaveLength(1);

      const { data: insC, error: errC } = await personalUserCClient
        .from('deployment_events')
        .insert({
          id: validEvCId,
          project_id: testPersonalProjectCId,
          organization_id: null,
          deployment_id: t4DepCId,
          provider: 'GITHUB',
          deployment_status: 'READY',
        })
        .select('id');
      expect(errC).toBeNull();
      expect(insC).toHaveLength(1);

      const { error: errB } = await adminClient.from('deployment_events').insert({
        id: validEvBId,
        project_id: testProjectBId,
        organization_id: testOrgBId,
        provider: 'VERCEL',
        deployment_status: 'READY',
      });
      expect(errB).toBeNull();

      const { error: errSvcNull } = await adminClient.from('deployment_events').insert({
        id: validSvcUnmatchedId,
        project_id: null,
        organization_id: null,
        provider: 'GITHUB',
        deployment_status: 'RECEIVED',
      });
      expect(errSvcNull).toBeNull();

      // Tenant B reads only its own valid event
      const { data: bReads } = await tenantBClient
        .from('deployment_events')
        .select('id')
        .in('id', [validEvAId, validEvBId, validEvCId, validSvcUnmatchedId]);
      expect(bReads?.map((r) => r.id)).toEqual([validEvBId]);

      if (personalUserDClient) {
        const { data: dReads } = await personalUserDClient.from('deployment_events').select('id').eq('id', validEvCId);
        expect(dReads).toHaveLength(0);
      }
    });

    // --------------------------------------------------------------------------
    // Scenario 41: P85-FIND-03 — deployment_snapshots Alignment & SELECT Protection
    // --------------------------------------------------------------------------
    it('41. Deployment snapshots prevent organization_id spoofing on INSERT/UPDATE and eliminate cross-tenant SELECT leaks', async () => {
      const snapAId = crypto.randomUUID();
      const snapBadInsId = crypto.randomUUID();
      const snapBadFkId = crypto.randomUUID();
      const snapCId = crypto.randomUUID();
      const snapSeededMismatchId = crypto.randomUUID();
      for (const id of [snapAId, snapBadInsId, snapBadFkId, snapCId, snapSeededMismatchId]) {
        fixtureRegistry.recordDeploymentSnapshot(id);
      }

      // 1. Valid org and personal INSERT + UPDATE + SELECT
      const { data: insA, error: errA } = await tenantAClient
        .from('deployment_snapshots')
        .insert({
          id: snapAId,
          project_id: testProjectAId,
          organization_id: testOrgAId,
          deployment_id: t4DepAId,
          environment_id: testEnvironmentAId,
          release_id: t4RelAId,
          deployment_status: 'READY',
        })
        .select('id');
      expect(errA).toBeNull();
      expect(insA).toHaveLength(1);

      const { data: upA, error: upAErr } = await tenantAClient
        .from('deployment_snapshots')
        .update({ commit_sha: 'updated_sha_a' })
        .eq('id', snapAId)
        .select('commit_sha');
      expect(upAErr).toBeNull();
      expect(upA?.[0]?.commit_sha).toBe('updated_sha_a');

      const { data: insC, error: errC } = await personalUserCClient
        .from('deployment_snapshots')
        .insert({
          id: snapCId,
          project_id: testPersonalProjectCId,
          organization_id: null,
          deployment_id: t4DepCId,
          deployment_status: 'READY',
        })
        .select('id');
      expect(errC).toBeNull();
      expect(insC).toHaveLength(1);

      // 2. Hostile INSERT/UPDATE spoofing organization_id or foreign deployment_id rejected
      const { error: badInsErr } = await tenantAClient.from('deployment_snapshots').insert({
        id: snapBadInsId,
        project_id: testProjectAId,
        organization_id: testOrgBId,
        deployment_status: 'READY',
      });
      expect(badInsErr?.code).toBe('42501');

      const { error: badFkErr } = await tenantAClient.from('deployment_snapshots').insert({
        id: snapBadFkId,
        project_id: testProjectAId,
        organization_id: testOrgAId,
        deployment_id: t4DepBId,
        deployment_status: 'READY',
      });
      expect(badFkErr?.code).toBe('42501');

      const { data: upSpoof, error: upSpoofErr } = await tenantAClient
        .from('deployment_snapshots')
        .update({ organization_id: testOrgBId })
        .eq('id', snapAId)
        .select('id');
      expect(upSpoofErr?.code).toBe('42501');
      expect(upSpoof).toBeNull();

      const { data: intactSnapA } = await adminClient
        .from('deployment_snapshots')
        .select('organization_id')
        .eq('id', snapAId)
        .single();
      expect(intactSnapA?.organization_id).toBe(testOrgAId);

      // 3. Even if mismatched row (projA, orgB) exists, Tenant B SELECT returns 0 rows
      await adminClient.from('deployment_snapshots').insert({
        id: snapSeededMismatchId,
        project_id: testProjectAId,
        organization_id: testOrgBId,
        deployment_status: 'READY',
      });
      const { data: bReads } = await tenantBClient
        .from('deployment_snapshots')
        .select('id')
        .in('id', [snapAId, snapSeededMismatchId, snapCId]);
      expect(bReads).toHaveLength(0);
    });

    // --------------------------------------------------------------------------
    // Scenario 42: P85-FIND-04 — Cross-Tenant Project & Foreign FK Injection Fixed
    // --------------------------------------------------------------------------
    it('42. Remediation analyses, autonomous decisions/events, source snapshots, and notification subscriptions reject cross-tenant project & FK injection', async () => {
      // 1. issue_remediation_analyses
      const iraAId = crypto.randomUUID();
      const iraCId = crypto.randomUUID();
      const iraBadProjId = crypto.randomUUID();
      const iraBadIssId = crypto.randomUUID();
      for (const id of [iraAId, iraCId, iraBadProjId, iraBadIssId]) {
        fixtureRegistry.recordIssueRemediationAnalysis(id);
      }

      const { error: iraAErr } = await tenantAClient.from('issue_remediation_analyses').insert({
        id: iraAId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        issue_id: testIssueAId,
        fingerprint: 'fp-ira-valid-a',
        status: 'ANALYZING',
        confidence: 'MEDIUM',
      });
      expect(iraAErr).toBeNull();

      const { error: iraCErr } = await personalUserCClient.from('issue_remediation_analyses').insert({
        id: iraCId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        issue_id: t4PersIssCId,
        fingerprint: 'fp-ira-valid-c',
        status: 'ANALYZING',
        confidence: 'MEDIUM',
      });
      expect(iraCErr).toBeNull();

      const { error: iraBadProjErr } = await tenantAClient.from('issue_remediation_analyses').insert({
        id: iraBadProjId,
        organization_id: testOrgAId,
        project_id: testProjectBId,
        issue_id: testIssueBId,
        fingerprint: 'fp-ira-bad-p',
        status: 'ANALYZING',
        confidence: 'MEDIUM',
      });
      expect(iraBadProjErr?.code).toBe('42501');

      const { error: iraBadIssErr } = await tenantAClient.from('issue_remediation_analyses').insert({
        id: iraBadIssId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        issue_id: testIssueBId,
        fingerprint: 'fp-ira-bad-i',
        status: 'ANALYZING',
        confidence: 'MEDIUM',
      });
      expect(iraBadIssErr?.code).toBe('42501');

      const { error: iraUpSpoofErr } = await tenantAClient
        .from('issue_remediation_analyses')
        .update({ issue_id: testIssueBId })
        .eq('id', iraAId);
      expect(iraUpSpoofErr?.code).toBe('42501');

      // 2. autonomous_decisions
      const adecAId = crypto.randomUUID();
      const adecCId = crypto.randomUUID();
      const adecBadProjId = crypto.randomUUID();
      const adecBadCampId = crypto.randomUUID();
      for (const id of [adecAId, adecCId, adecBadProjId, adecBadCampId]) {
        fixtureRegistry.recordAutonomousDecision(id);
      }

      const { error: adecAErr } = await tenantAClient.from('autonomous_decisions').insert({
        id: adecAId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        campaign_id: t4CampAId,
        entity_type: 'issue',
        entity_id: testIssueAId,
        decision_type: 'TARGET_SELECTION',
        actor_type: 'HUMAN',
        actor_id: userAId,
        decision: 'SELECT',
        reason: 'valid',
        confidence: 'HIGH',
        source: 'HUMAN',
      });
      expect(adecAErr).toBeNull();

      const { error: adecCErr } = await personalUserCClient.from('autonomous_decisions').insert({
        id: adecCId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        campaign_id: t4CampCId,
        entity_type: 'issue',
        entity_id: t4PersIssCId,
        decision_type: 'TARGET_SELECTION',
        actor_type: 'HUMAN',
        actor_id: userCId,
        decision: 'SELECT',
        reason: 'valid c',
        confidence: 'HIGH',
        source: 'HUMAN',
      });
      expect(adecCErr).toBeNull();

      const { error: adecBadProjErr } = await tenantAClient.from('autonomous_decisions').insert({
        id: adecBadProjId,
        organization_id: testOrgAId,
        project_id: testProjectBId,
        entity_type: 'issue',
        entity_id: testIssueBId,
        decision_type: 'TARGET_SELECTION',
        actor_type: 'HUMAN',
        actor_id: userAId,
        decision: 'SELECT',
        reason: 'bad proj',
        confidence: 'HIGH',
        source: 'HUMAN',
      });
      expect(adecBadProjErr?.code).toBe('42501');

      const { error: adecBadCampErr } = await tenantAClient.from('autonomous_decisions').insert({
        id: adecBadCampId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        campaign_id: t4CampBId,
        entity_type: 'issue',
        entity_id: testIssueAId,
        decision_type: 'TARGET_SELECTION',
        actor_type: 'HUMAN',
        actor_id: userAId,
        decision: 'SELECT',
        reason: 'bad camp',
        confidence: 'HIGH',
        source: 'HUMAN',
      });
      expect(adecBadCampErr?.code).toBe('42501');

      // 3. autonomous_events
      const aevAId = crypto.randomUUID();
      const aevBadProjId = crypto.randomUUID();
      const aevBadFixId = crypto.randomUUID();
      for (const id of [aevAId, aevBadProjId, aevBadFixId]) {
        fixtureRegistry.recordAutonomousEvent(id);
      }

      const { error: aevAErr } = await tenantAClient.from('autonomous_events').insert({
        id: aevAId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        remediation_id: t4FixAId,
        actor_type: 'HUMAN',
        actor_id: userAId,
        event_type: 'PROBE',
        stage: 'PLAN',
        status: 'OK',
        summary: 'valid',
        source: 'HUMAN',
        fact_category: 'OBSERVED_FACT',
      });
      expect(aevAErr).toBeNull();

      const { error: aevBadProjErr } = await tenantAClient.from('autonomous_events').insert({
        id: aevBadProjId,
        organization_id: testOrgAId,
        project_id: testProjectBId,
        actor_type: 'HUMAN',
        actor_id: userAId,
        event_type: 'PROBE',
        stage: 'PLAN',
        status: 'OK',
        summary: 'bad proj',
        source: 'HUMAN',
        fact_category: 'OBSERVED_FACT',
      });
      expect(aevBadProjErr?.code).toBe('42501');

      const { error: aevBadFixErr } = await tenantAClient.from('autonomous_events').insert({
        id: aevBadFixId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        remediation_id: t4FixBId,
        actor_type: 'HUMAN',
        actor_id: userAId,
        event_type: 'PROBE',
        stage: 'PLAN',
        status: 'OK',
        summary: 'bad rem',
        source: 'HUMAN',
        fact_category: 'OBSERVED_FACT',
      });
      expect(aevBadFixErr?.code).toBe('42501');

      // 4. source_snapshots
      const ssnapAId = crypto.randomUUID();
      const ssnapCId = crypto.randomUUID();
      const ssnapBadProjId = crypto.randomUUID();
      const ssnapBadSrcId = crypto.randomUUID();
      for (const id of [ssnapAId, ssnapCId, ssnapBadProjId, ssnapBadSrcId]) {
        fixtureRegistry.recordSourceSnapshot(id);
      }

      const { error: ssnapAErr } = await tenantAClient.from('source_snapshots').insert({
        id: ssnapAId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        project_source_id: t4SrcAId,
        fingerprint: 'fp-ssnap-a',
        status: 'AVAILABLE',
      });
      expect(ssnapAErr).toBeNull();

      const { error: ssnapCErr } = await personalUserCClient.from('source_snapshots').insert({
        id: ssnapCId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        project_source_id: t4SrcCId,
        fingerprint: 'fp-ssnap-c',
        status: 'AVAILABLE',
      });
      expect(ssnapCErr).toBeNull();

      const { error: ssnapBadProjErr } = await tenantAClient.from('source_snapshots').insert({
        id: ssnapBadProjId,
        organization_id: testOrgAId,
        project_id: testProjectBId,
        project_source_id: t4SrcBId,
        fingerprint: 'fp-ssnap-bad-p',
        status: 'AVAILABLE',
      });
      expect(ssnapBadProjErr?.code).toBe('42501');

      const { error: ssnapBadSrcErr } = await tenantAClient.from('source_snapshots').insert({
        id: ssnapBadSrcId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        project_source_id: t4SrcBId,
        fingerprint: 'fp-ssnap-bad-s',
        status: 'AVAILABLE',
      });
      expect(ssnapBadSrcErr?.code).toBe('42501');

      // 5. notification_subscriptions (all 4 valid modes + cross-tenant/FK rejections + UPDATE check)
      const subOrgProjAId = crypto.randomUUID();
      const subOrgOnlyAId = crypto.randomUUID();
      const subUserOnlyAId = crypto.randomUUID();
      const subPersProjCId = crypto.randomUUID();
      const subUserOnlyCId = crypto.randomUUID();
      const subBadOrgBProjBId = crypto.randomUUID();
      const subBadOrgAProjBId = crypto.randomUUID();
      const subBadNullOrgProjBId = crypto.randomUUID();
      const subBadOrgBOnlyId = crypto.randomUUID();
      for (const id of [
        subOrgProjAId,
        subOrgOnlyAId,
        subUserOnlyAId,
        subPersProjCId,
        subUserOnlyCId,
        subBadOrgBProjBId,
        subBadOrgAProjBId,
        subBadNullOrgProjBId,
        subBadOrgBOnlyId,
      ]) {
        fixtureRegistry.recordNotificationSubscription(id);
      }

      expect((await tenantAClient.from('notification_subscriptions').insert({
        id: subOrgProjAId,
        clerk_user_id: userAId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        target_type: 'PROJECT',
        target_id: testProjectAId,
      })).error).toBeNull();

      expect((await tenantAClient.from('notification_subscriptions').insert({
        id: subOrgOnlyAId,
        clerk_user_id: userAId,
        organization_id: testOrgAId,
        project_id: null,
        target_type: 'RELEASE',
        target_id: t4RelAId,
      })).error).toBeNull();

      expect((await tenantAClient.from('notification_subscriptions').insert({
        id: subUserOnlyAId,
        clerk_user_id: userAId,
        organization_id: null,
        project_id: null,
        target_type: 'ISSUE',
        target_id: 'self-digest',
      })).error).toBeNull();

      expect((await personalUserCClient.from('notification_subscriptions').insert({
        id: subPersProjCId,
        clerk_user_id: userCId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        target_type: 'PROJECT',
        target_id: testPersonalProjectCId,
      })).error).toBeNull();

      expect((await personalUserCClient.from('notification_subscriptions').insert({
        id: subUserOnlyCId,
        clerk_user_id: userCId,
        organization_id: null,
        project_id: null,
        target_type: 'ISSUE',
        target_id: 'personal-digest',
      })).error).toBeNull();

      const badSubs = [
        await tenantAClient.from('notification_subscriptions').insert({
          id: subBadOrgBProjBId,
          clerk_user_id: userAId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          target_type: 'PROJECT',
          target_id: testProjectBId,
        }),
        await tenantAClient.from('notification_subscriptions').insert({
          id: subBadOrgAProjBId,
          clerk_user_id: userAId,
          organization_id: testOrgAId,
          project_id: testProjectBId,
          target_type: 'PROJECT',
          target_id: testProjectBId,
        }),
        await tenantAClient.from('notification_subscriptions').insert({
          id: subBadNullOrgProjBId,
          clerk_user_id: userAId,
          organization_id: null,
          project_id: testProjectBId,
          target_type: 'PROJECT',
          target_id: testProjectBId,
        }),
        await tenantAClient.from('notification_subscriptions').insert({
          id: subBadOrgBOnlyId,
          clerk_user_id: userAId,
          organization_id: testOrgBId,
          project_id: null,
          target_type: 'RELEASE',
          target_id: t4RelBId,
        }),
      ];
      for (const r of badSubs) {
        expect(r.error?.code).toBe('42501');
      }

      const { error: subUpHijackErr } = await tenantAClient
        .from('notification_subscriptions')
        .update({ organization_id: testOrgBId, project_id: testProjectBId })
        .eq('id', subOrgProjAId);
      expect(subUpHijackErr?.code).toBe('42501');

      const { data: intactSub } = await adminClient
        .from('notification_subscriptions')
        .select('organization_id, project_id')
        .eq('id', subOrgProjAId)
        .single();
      expect(intactSub?.organization_id).toBe(testOrgAId);
      expect(intactSub?.project_id).toBe(testProjectAId);
    });

    // --------------------------------------------------------------------------
    // Scenario 43: P85-FIND-05 — Metadata Spoofing Fixed on Signals & QA Feedback/Trigger
    // --------------------------------------------------------------------------
    it('43. Production signals, signal correlations, QA feedback memory, and QA trigger decisions reject spoofed organization_id and cross-tenant FKs', async () => {
      const sigAId = crypto.randomUUID();
      const sigBId = crypto.randomUUID();
      const sigCId = crypto.randomUUID();
      const sigBadOrgId = crypto.randomUUID();
      const sigBadEnvId = crypto.randomUUID();
      const sigPersBadOrgId = crypto.randomUUID();
      for (const id of [sigAId, sigBId, sigCId, sigBadOrgId, sigBadEnvId, sigPersBadOrgId]) {
        fixtureRegistry.recordProductionSignal(id);
      }

      expect((await tenantAClient.from('production_signals').insert({
        id: sigAId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        environment_id: testEnvironmentAId,
        provider: 'SENTRY',
        signal_type: 'ERROR',
        severity: 'HIGH',
        title: 'Valid Sig A',
        fingerprint: `fp-sig-a-${crypto.randomUUID().slice(0, 6)}`,
      })).error).toBeNull();

      expect((await adminClient.from('production_signals').insert({
        id: sigBId,
        organization_id: testOrgBId,
        project_id: testProjectBId,
        environment_id: testEnvironmentBId,
        provider: 'SENTRY',
        signal_type: 'ERROR',
        severity: 'HIGH',
        title: 'Valid Sig B',
        fingerprint: `fp-sig-b-${crypto.randomUUID().slice(0, 6)}`,
      })).error).toBeNull();

      expect((await personalUserCClient.from('production_signals').insert({
        id: sigCId,
        organization_id: null,
        project_id: testPersonalProjectCId,
        environment_id: testPersonalEnvironmentCId,
        provider: 'SENTRY',
        signal_type: 'ERROR',
        severity: 'HIGH',
        title: 'Valid Sig C',
        fingerprint: `fp-sig-c-${crypto.randomUUID().slice(0, 6)}`,
      })).error).toBeNull();

      expect((await tenantAClient.from('production_signals').insert({
        id: sigBadOrgId,
        organization_id: testOrgBId,
        project_id: testProjectAId,
        provider: 'SENTRY',
        signal_type: 'ERROR',
        severity: 'CRITICAL',
        title: 'Spoofed Org B',
        fingerprint: 'fp-sig-bad-org',
      })).error?.code).toBe('42501');

      expect((await tenantAClient.from('production_signals').insert({
        id: sigBadEnvId,
        organization_id: testOrgAId,
        project_id: testProjectAId,
        environment_id: testEnvironmentBId,
        provider: 'SENTRY',
        signal_type: 'ERROR',
        severity: 'HIGH',
        title: 'Foreign Env B',
        fingerprint: 'fp-sig-bad-env',
      })).error?.code).toBe('42501');

      expect((await personalUserCClient.from('production_signals').insert({
        id: sigPersBadOrgId,
        organization_id: testOrgAId,
        project_id: testPersonalProjectCId,
        provider: 'SENTRY',
        signal_type: 'ERROR',
        severity: 'HIGH',
        title: 'Personal Org Spoof',
        fingerprint: 'fp-sig-bad-c',
      })).error?.code).toBe('42501');

      expect((await tenantAClient
        .from('production_signals')
        .update({ organization_id: testOrgBId })
        .eq('id', sigAId)).error?.code).toBe('42501');

      // signal_correlations
      const corrAId = crypto.randomUUID();
      const corrBadOrgId = crypto.randomUUID();
      const corrBadSigId = crypto.randomUUID();
      for (const id of [corrAId, corrBadOrgId, corrBadSigId]) {
        fixtureRegistry.recordSignalCorrelation(id);
      }

      expect((await tenantAClient.from('signal_correlations').insert({
        id: corrAId,
        signal_id: sigAId,
        project_id: testProjectAId,
        organization_id: testOrgAId,
        correlation_state: 'EXACT_MATCH',
      })).error).toBeNull();

      expect((await tenantAClient.from('signal_correlations').insert({
        id: corrBadOrgId,
        signal_id: sigAId,
        project_id: testProjectAId,
        organization_id: testOrgBId,
        correlation_state: 'EXACT_MATCH',
      })).error?.code).toBe('42501');

      expect((await tenantAClient.from('signal_correlations').insert({
        id: corrBadSigId,
        signal_id: sigBId,
        project_id: testProjectAId,
        organization_id: testOrgAId,
        correlation_state: 'EXACT_MATCH',
      })).error?.code).toBe('42501');

      // qa_feedback_memory
      const qfmAId = crypto.randomUUID();
      const qfmCId = crypto.randomUUID();
      const qfmBadOrgId = crypto.randomUUID();
      const qfmBadSigId = crypto.randomUUID();
      for (const id of [qfmAId, qfmCId, qfmBadOrgId, qfmBadSigId]) {
        fixtureRegistry.recordQaFeedbackMemory(id);
      }

      expect((await tenantAClient.from('qa_feedback_memory').insert({
        id: qfmAId,
        project_id: testProjectAId,
        organization_id: testOrgAId,
        signal_id: sigAId,
        entity_type: 'workflow',
        entity_id: 'wf-a',
        relationship_type: 'failed_on',
      })).error).toBeNull();

      expect((await personalUserCClient.from('qa_feedback_memory').insert({
        id: qfmCId,
        project_id: testPersonalProjectCId,
        organization_id: null,
        signal_id: sigCId,
        entity_type: 'workflow',
        entity_id: 'wf-c',
        relationship_type: 'failed_on',
      })).error).toBeNull();

      expect((await tenantAClient.from('qa_feedback_memory').insert({
        id: qfmBadOrgId,
        project_id: testProjectAId,
        organization_id: testOrgBId,
        entity_type: 'workflow',
        entity_id: 'wf-spoof',
        relationship_type: 'failed_on',
      })).error?.code).toBe('42501');

      expect((await tenantAClient.from('qa_feedback_memory').insert({
        id: qfmBadSigId,
        project_id: testProjectAId,
        organization_id: testOrgAId,
        signal_id: sigBId,
        entity_type: 'workflow',
        entity_id: 'wf-bad-sig',
        relationship_type: 'failed_on',
      })).error?.code).toBe('42501');

      // qa_trigger_decisions
      const qtdAId = crypto.randomUUID();
      const qtdBadOrgId = crypto.randomUUID();
      const qtdBadDepId = crypto.randomUUID();
      for (const id of [qtdAId, qtdBadOrgId, qtdBadDepId]) {
        fixtureRegistry.recordQaTriggerDecision(id);
      }

      expect((await tenantAClient.from('qa_trigger_decisions').insert({
        id: qtdAId,
        project_id: testProjectAId,
        organization_id: testOrgAId,
        deployment_id: t4DepAId,
        environment_id: testEnvironmentAId,
        campaign_id: t4CampAId,
        decision: 'RUN_FULL',
        campaign_type: 'regression',
      })).error).toBeNull();

      expect((await tenantAClient.from('qa_trigger_decisions').insert({
        id: qtdBadOrgId,
        project_id: testProjectAId,
        organization_id: testOrgBId,
        decision: 'RUN_FULL',
        campaign_type: 'regression',
      })).error?.code).toBe('42501');

      expect((await tenantAClient.from('qa_trigger_decisions').insert({
        id: qtdBadDepId,
        project_id: testProjectAId,
        organization_id: testOrgAId,
        deployment_id: t4DepBId,
        decision: 'RUN_FULL',
        campaign_type: 'regression',
      })).error?.code).toBe('42501');
    });

    // --------------------------------------------------------------------------
    // Scenario 44: P85-FIND-06 — test_evidence Alignment & SELECT Hygiene
    // --------------------------------------------------------------------------
    it('44. Test evidence enforces aligned test_run_id ownership and SELECT hygiene blocks mismatched/orphan personal projections', async () => {
      // 1. test_evidence
      const evAId = crypto.randomUUID();
      const evCId = crypto.randomUUID();
      const evCrossRunId = crypto.randomUUID();
      for (const id of [evAId, evCId, evCrossRunId]) {
        fixtureRegistry.recordTestEvidence(id);
      }

      const { error: evAErr } = await tenantAClient.from('test_evidence').insert({
        id: evAId,
        project_id: testProjectAId,
        test_run_id: testRunAId,
        type: 'screenshot',
        title: 'Valid Evidence A',
      });
      expect(evAErr).toBeNull();

      const { error: evCErr } = await personalUserCClient.from('test_evidence').insert({
        id: evCId,
        project_id: testPersonalProjectCId,
        test_run_id: t4PersRunCId,
        type: 'screenshot',
        title: 'Valid Evidence C',
      });
      expect(evCErr).toBeNull();

      // Cross-tenant test_run_id under Tenant A's own project must fail with 42501
      const { error: evBadRunErr } = await tenantAClient.from('test_evidence').insert({
        id: evCrossRunId,
        project_id: testProjectAId,
        test_run_id: testRunBId,
        type: 'screenshot',
        title: 'Cross-Tenant Run Spoof',
      });
      expect(evBadRunErr?.code).toBe('42501');

      const { data: bReadsEv } = await tenantBClient.from('test_evidence').select('id').in('id', [evAId, evCId]);
      expect(bReadsEv).toHaveLength(0);

      if (personalUserDClient) {
        const { data: dReadsEv } = await personalUserDClient.from('test_evidence').select('id').eq('id', evCId);
        expect(dReadsEv).toHaveLength(0);
      }

      // Tenant A can delete its own valid evidence
      const { data: delEvA, error: delEvAErr } = await tenantAClient
        .from('test_evidence')
        .delete()
        .eq('id', evAId)
        .select('id');
      expect(delEvAErr).toBeNull();
      expect(delEvA).toHaveLength(1);

      // 2. SELECT Hygiene Verification: mismatched (projA, orgB) and orphan (null, projA) rows stay hidden
      const badIncId = crypto.randomUUID();
      const orphanIncId = crypto.randomUUID();
      const badIncEvId = crypto.randomUUID();
      const goodIncEvId = crypto.randomUUID();
      const badAiId = crypto.randomUUID();
      const orphanAiId = crypto.randomUUID();
      const goodAiId = crypto.randomUUID();
      const goodPersAiId = crypto.randomUUID();
      const badTaskId = crypto.randomUUID();
      const goodTaskId = crypto.randomUUID();
      const nullProjWebhookAId = crypto.randomUUID();
      const badWebhookId = crypto.randomUUID();

      fixtureRegistry.recordIncident(badIncId);
      fixtureRegistry.recordIncident(orphanIncId);
      fixtureRegistry.recordNotificationIncidentEvent(badIncEvId);
      fixtureRegistry.recordNotificationIncidentEvent(goodIncEvId);
      fixtureRegistry.recordAiInsight(badAiId);
      fixtureRegistry.recordAiInsight(orphanAiId);
      fixtureRegistry.recordAiInsight(goodAiId);
      fixtureRegistry.recordAiInsight(goodPersAiId);
      fixtureRegistry.recordQaCampaignTask(badTaskId);
      fixtureRegistry.recordQaCampaignTask(goodTaskId);
      fixtureRegistry.recordCicdWebhookEvent(nullProjWebhookAId);
      fixtureRegistry.recordCicdWebhookEvent(badWebhookId);

      const { error: badIncInsErr } = await adminClient.from('notification_incidents').insert([
        { id: badIncId, organization_id: testOrgBId, project_id: testProjectAId, status: 'OPEN', severity: 'HIGH', title: 'Bad Inc', summary: 'Bad', fingerprint: 'fp-bi', primary_entity_type: 'project', primary_entity_id: testProjectAId },
        { id: orphanIncId, organization_id: null, project_id: testProjectAId, status: 'OPEN', severity: 'HIGH', title: 'Orphan Inc', summary: 'Orph', fingerprint: 'fp-oi', primary_entity_type: 'project', primary_entity_id: testProjectAId },
      ]);
      expect(badIncInsErr).toBeNull();

      const nowIso = new Date().toISOString();
      const { error: badIncEvInsErr } = await adminClient.from('notification_incident_events').insert([
        { id: badIncEvId, incident_id: badIncId, event_id: 'ev-bad', event_type: 'INCIDENT_OPENED', occurred_at: nowIso, summary: 'Bad Ev' },
        { id: goodIncEvId, incident_id: testIncidentAId, event_id: 'ev-good', event_type: 'INCIDENT_OPENED', occurred_at: nowIso, summary: 'Good Ev' },
      ]);
      expect(badIncEvInsErr).toBeNull();

      const { error: badAiInsErr } = await adminClient.from('ai_insights').insert([
        { id: badAiId, organization_id: testOrgBId, project_id: testProjectAId, test_run_id: testRunAId, title: 'Bad AI', severity: 'high', category: 'security' },
        { id: orphanAiId, organization_id: null, project_id: testProjectAId, test_run_id: testRunAId, title: 'Orphan AI', severity: 'high', category: 'security' },
        { id: goodAiId, organization_id: testOrgAId, project_id: testProjectAId, test_run_id: testRunAId, title: 'Good AI', severity: 'high', category: 'security' },
        { id: goodPersAiId, organization_id: null, project_id: testPersonalProjectCId, test_run_id: t4PersRunCId, title: 'Good Pers AI', severity: 'low', category: 'ux' },
      ]);
      expect(badAiInsErr).toBeNull();

      const { error: badTaskInsErr } = await adminClient.from('qa_campaign_tasks').insert([
        { id: badTaskId, campaign_id: t4CampAId, project_id: testProjectAId, organization_id: testOrgBId, task_type: 'DISCOVER', target_type: 'page', target_identifier: '/a', status: 'QUEUED', reason: 'bad' },
        { id: goodTaskId, campaign_id: t4CampAId, project_id: testProjectAId, organization_id: testOrgAId, task_type: 'DISCOVER', target_type: 'page', target_identifier: '/a', status: 'QUEUED', reason: 'good' },
      ]);
      expect(badTaskInsErr).toBeNull();

      const { error: badWhInsErr } = await adminClient.from('cicd_webhook_events').insert([
        { id: nullProjWebhookAId, delivery_id: `del-null-${crypto.randomUUID().slice(0, 6)}`, event_type: 'push', repository: 'org/a', organization_id: testOrgAId, project_id: null, status: 'RECEIVED' },
        { id: badWebhookId, delivery_id: `del-bad-${crypto.randomUUID().slice(0, 6)}`, event_type: 'push', repository: 'org/a', organization_id: testOrgBId, project_id: testProjectAId, status: 'RECEIVED' },
      ]);
      expect(badWhInsErr).toBeNull();

      expect((await tenantBClient.from('notification_incidents').select('id').in('id', [badIncId, orphanIncId])).data).toHaveLength(0);
      expect((await tenantAClient.from('notification_incidents').select('id').eq('id', orphanIncId)).data).toHaveLength(0);
      expect((await tenantBClient.from('notification_incident_events').select('id').in('id', [badIncEvId, goodIncEvId])).data).toHaveLength(0);
      expect((await tenantAClient.from('notification_incident_events').select('id').in('id', [badIncEvId, goodIncEvId])).data?.map((r) => r.id)).toEqual([goodIncEvId]);
      expect((await tenantBClient.from('ai_insights').select('id').in('id', [badAiId, orphanAiId, goodAiId])).data).toHaveLength(0);
      expect((await tenantAClient.from('ai_insights').select('id').in('id', [badAiId, orphanAiId, goodAiId, goodPersAiId])).data?.map((r) => r.id)).toEqual([goodAiId]);
      expect((await personalUserCClient.from('ai_insights').select('id').in('id', [orphanAiId, goodPersAiId])).data?.map((r) => r.id)).toEqual([goodPersAiId]);
      expect((await tenantBClient.from('qa_campaign_tasks').select('id').in('id', [badTaskId, goodTaskId])).data).toHaveLength(0);
      expect((await tenantAClient.from('qa_campaign_tasks').select('id').in('id', [badTaskId, goodTaskId])).data?.map((r) => r.id)).toEqual([goodTaskId]);
      expect((await tenantAClient.from('cicd_webhook_events').select('id').in('id', [nullProjWebhookAId, badWebhookId])).data?.map((r) => r.id)).toEqual([nullProjWebhookAId]);
      expect((await tenantBClient.from('cicd_webhook_events').select('id').in('id', [nullProjWebhookAId, badWebhookId])).data).toHaveLength(0);
    });

    // --------------------------------------------------------------------------
    // Scenario 45: P85-FIND-07/08/09 — Catalog Least Privilege, ACLs & Suspended Denial
    // --------------------------------------------------------------------------
    it('45. Newly hardened tables enforce anon write denial, backend/append-only authenticated ACL denial, suspended denial, and clean catalog invariants', async () => {
      // 1. Anon writes fail cleanly (42501) across newly audited tables, while SELECT returns []
      const { error: anonSnapErr } = await unauthenticatedClient.from('deployment_snapshots').insert({
        id: crypto.randomUUID(),
        project_id: testProjectAId,
        organization_id: testOrgAId,
        deployment_status: 'READY',
      });
      expect(anonSnapErr?.code).toBe('42501');

      const { error: anonSigErr } = await unauthenticatedClient.from('production_signals').insert({
        id: crypto.randomUUID(),
        project_id: testProjectAId,
        organization_id: testOrgAId,
        provider: 'SENTRY',
        signal_type: 'ERROR',
        severity: 'HIGH',
        title: 'Anon Sig',
        fingerprint: 'fp-anon-sig',
      });
      expect(anonSigErr?.code).toBe('42501');

      const { error: anonEvidErr } = await unauthenticatedClient.from('test_evidence').insert({
        id: crypto.randomUUID(),
        project_id: testProjectAId,
        test_run_id: testRunAId,
        type: 'screenshot',
        title: 'Anon Evid',
      });
      expect(anonEvidErr?.code).toBe('42501');

      for (const tbl of ['deployment_events', 'deployment_snapshots', 'production_signals', 'test_evidence', 'ai_insights']) {
        const { data, error } = await unauthenticatedClient.from(tbl).select('id').limit(5);
        expect(error).toBeNull();
        expect(data).toHaveLength(0);
      }

      // 2. Authenticated writes denied at SQL GRANT level (42501) on backend-written and append-only tables
      const { error: authAiInsErr } = await tenantAClient.from('ai_insights').insert({
        id: crypto.randomUUID(),
        organization_id: testOrgAId,
        project_id: testProjectAId,
        test_run_id: testRunAId,
        title: 'Forged AI',
        severity: 'high',
        category: 'security',
      });
      expect(authAiInsErr?.code).toBe('42501');

      const { error: authDepEvUpErr } = await tenantAClient
        .from('deployment_events')
        .update({ deployment_status: 'FAILED' })
        .eq('project_id', testProjectAId);
      expect(authDepEvUpErr?.code).toBe('42501');

      // 3. Suspended Org A member denied on newly hardened tables & local catalog audit invariants hold
      if (preflight.config?.isLocal) {
        const suspUserId = `user_local_suspended_86_${crypto.randomUUID().slice(0, 8)}`;
        fixtureRegistry.recordMembership(testOrgAId, suspUserId);
        await adminClient.from('organization_memberships').insert({
          organization_id: testOrgAId,
          clerk_user_id: suspUserId,
          role: 'admin',
          status: 'suspended',
        });

        const localSecret =
          process.env.LOCAL_SUPABASE_JWT_SECRET?.trim() ||
          process.env.SUPABASE_JWT_SECRET?.trim() ||
          DEFAULT_LOCAL_JWT_SECRET;
        const now = Math.floor(Date.now() / 1000);
        const suspClient = createClient(preflight.config.url, preflight.config.anonKey, {
          auth: { persistSession: false },
          global: {
            headers: {
              Authorization: `Bearer ${signHs256Jwt(
                {
                  sub: suspUserId,
                  org_id: preflight.config.tenantA.orgId,
                  role: 'authenticated',
                  aud: 'authenticated',
                  exp: now + 3600,
                  iat: now,
                },
                localSecret
              )}`,
            },
          },
        });

        expect((await suspClient.from('deployment_events').select('id').eq('project_id', testProjectAId)).data).toHaveLength(0);
        expect((await suspClient.from('deployment_snapshots').select('id').eq('project_id', testProjectAId)).data).toHaveLength(0);
        expect((await suspClient.from('production_signals').select('id').eq('project_id', testProjectAId)).data).toHaveLength(0);
        expect((await suspClient.from('test_evidence').select('id').eq('project_id', testProjectAId)).data).toHaveLength(0);
        expect((await suspClient.from('ai_insights').select('id').eq('project_id', testProjectAId)).data).toHaveLength(0);

        const { error: suspInsSnapErr } = await suspClient.from('deployment_snapshots').insert({
          id: crypto.randomUUID(),
          project_id: testProjectAId,
          organization_id: testOrgAId,
          deployment_status: 'READY',
        });
        expect(suspInsSnapErr?.code).toBe('42501');

        const catalogAudit = queryLocalSecurityCatalogAudit();
        expect(catalogAudit).not.toBeNull();
        expect(catalogAudit?.publicTablesCount).toBe(56);
        expect(catalogAudit?.publicPoliciesCount).toBe(142);
        expect(catalogAudit?.publicServiceRolePoliciesCount).toBe(0);
        expect(catalogAudit?.duplicatePoliciesCount).toBe(0);
        expect(catalogAudit?.clientDdlGrantsRemaining).toBe(0);
        expect(catalogAudit?.anonWriteGrantsRemaining).toBe(0);
        expect(catalogAudit?.workerRpcGrants).toEqual([
          { name: 'acquire_execution_job', anonExec: false, authExec: false, srvExec: true },
          { name: 'fail_exhausted_stale_jobs', anonExec: false, authExec: false, srvExec: true },
          { name: 'heartbeat_execution_job', anonExec: false, authExec: false, srvExec: true },
        ]);
      }
    });

    it('Scenario 46 (Prompt 90 Phase 1): resolveAuthContext & requireProjectAccess enforce active DB membership, suspended/removed blocks, and multi-org active session scoping against real PostgreSQL', async () => {
      if (!preflight.config?.isLocal) {
        return;
      }

      const prevSupaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const prevSupaAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      process.env.NEXT_PUBLIC_SUPABASE_URL = preflight.config.url;
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = preflight.config.anonKey;

      try {
        const { resolveAuthContext } = await import('../lib/authz/organization-access');
        const { requireProjectAccess } = await import('../lib/authz/project-access');
        const { OrgAccessDeniedError, ResourceAccessDeniedError } = await import(
          '../lib/authz/authorization-errors'
        );

        const localSecret =
          process.env.LOCAL_SUPABASE_JWT_SECRET?.trim() ||
          process.env.SUPABASE_JWT_SECRET?.trim() ||
          DEFAULT_LOCAL_JWT_SECRET;
        const now = Math.floor(Date.now() / 1000);

        // 1. Active Tenant A Admin can resolve context & access Org A project
        const ctxA = await resolveAuthContext({
          userId: userAId,
          orgId: preflight.config.tenantA.orgId,
          orgRole: 'org:admin',
          clerkToken: preflight.config.tenantA.jwt,
        });
        expect(ctxA.membershipStatus).toBe('ACTIVE');
        expect(ctxA.internalOrgId).toBe(testOrgAId);
        expect(ctxA.role).toBe('ADMIN');

        const verifiedA = await requireProjectAccess(ctxA, testProjectAId);
        expect(verifiedA.project.organization_id).toBe(testOrgAId);
        expect(verifiedA.project.clerk_organization_id).toBe(preflight.config.tenantA.orgId);

        // Cross-org access from Org A fails closed
        await expect(requireProjectAccess(ctxA, testProjectBId)).rejects.toBeInstanceOf(
          ResourceAccessDeniedError
        );

        // 2. Suspended and removed memberships fail closed in resolveAuthContext
        const removedUserId = `user_p90_removed_${crypto.randomUUID().slice(0, 8)}`;
        const suspendedUserId = `user_p90_suspended_${crypto.randomUUID().slice(0, 8)}`;
        fixtureRegistry.recordMembership(testOrgAId, removedUserId);
        fixtureRegistry.recordMembership(testOrgAId, suspendedUserId);

        const { error: badMemErr } = await adminClient.from('organization_memberships').insert([
          { organization_id: testOrgAId, clerk_user_id: removedUserId, role: 'admin', status: 'removed' },
          { organization_id: testOrgAId, clerk_user_id: suspendedUserId, role: 'admin', status: 'suspended' },
        ]);
        expect(badMemErr).toBeNull();

        const signFor = (sub: string, orgId?: string | null) =>
          signHs256Jwt(
            {
              sub,
              ...(orgId ? { org_id: orgId } : {}),
              role: 'authenticated',
              aud: 'authenticated',
              app_metadata: { provider: 'clerk' },
              exp: now + 3600,
              iat: now,
            },
            localSecret
          );

        await expect(
          resolveAuthContext({
            userId: removedUserId,
            orgId: preflight.config.tenantA.orgId,
            orgRole: 'org:admin',
            clerkToken: signFor(removedUserId, preflight.config.tenantA.orgId),
          })
        ).rejects.toBeInstanceOf(OrgAccessDeniedError);

        await expect(
          resolveAuthContext({
            userId: suspendedUserId,
            orgId: preflight.config.tenantA.orgId,
            orgRole: 'org:admin',
            clerkToken: signFor(suspendedUserId, preflight.config.tenantA.orgId),
          })
        ).rejects.toBeInstanceOf(OrgAccessDeniedError);

        // 3. Multi-org user active in Org A is isolated from Org B projects at app authorization layer
        const multiOrgUserId = `user_p90_multi_${crypto.randomUUID().slice(0, 8)}`;
        fixtureRegistry.recordMembership(testOrgAId, multiOrgUserId);
        fixtureRegistry.recordMembership(testOrgBId, multiOrgUserId);
        const { error: multiMemErr } = await adminClient.from('organization_memberships').insert([
          { organization_id: testOrgAId, clerk_user_id: multiOrgUserId, role: 'owner', status: 'active' },
          { organization_id: testOrgBId, clerk_user_id: multiOrgUserId, role: 'owner', status: 'active' },
        ]);
        expect(multiMemErr).toBeNull();

        const ctxMultiOrgA = await resolveAuthContext({
          userId: multiOrgUserId,
          orgId: preflight.config.tenantA.orgId,
          orgRole: 'org:owner',
          clerkToken: signFor(multiOrgUserId, preflight.config.tenantA.orgId),
        });
        expect(ctxMultiOrgA.internalOrgId).toBe(testOrgAId);
        expect((await requireProjectAccess(ctxMultiOrgA, testProjectAId)).project.id).toBe(testProjectAId);
        await expect(requireProjectAccess(ctxMultiOrgA, testProjectBId)).rejects.toBeInstanceOf(
          ResourceAccessDeniedError
        );

        // 4. Personal workspace isolation against real PostgreSQL
        const ctxPersonalC = await resolveAuthContext({
          userId: userCId,
          orgId: null,
          orgRole: null,
          clerkToken: preflight.config.userC.jwt,
        });
        expect((await requireProjectAccess(ctxPersonalC, testPersonalProjectCId)).project.id).toBe(
          testPersonalProjectCId
        );
        await expect(requireProjectAccess(ctxPersonalC, testPersonalProjectDId)).rejects.toBeInstanceOf(
          ResourceAccessDeniedError
        );
        await expect(requireProjectAccess(ctxPersonalC, testProjectAId)).rejects.toBeInstanceOf(
          ResourceAccessDeniedError
        );
      } finally {
        if (prevSupaUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
        else process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupaUrl;
        if (prevSupaAnon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
        else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevSupaAnon;
      }
    });

    it('Scenario 47 (Prompt 90 Phase 2): credential lifecycle persists AES-256-GCM encrypted secrets to PostgreSQL, rotates keys, enforces RLS, and cascades deletion', async () => {
      if (!preflight.config?.isLocal) {
        return;
      }

      const prevSupaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const prevSupaAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      const prevSvcKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const prevKeyV1 = process.env.SCULRA_VAULT_KEY_V1;
      const prevKeyV2 = process.env.SCULRA_VAULT_KEY_V2;
      const prevReq = process.env.SCULRA_REQUIRE_VAULT_KEY;

      process.env.NEXT_PUBLIC_SUPABASE_URL = preflight.config.url;
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = preflight.config.anonKey;
      process.env.SUPABASE_SERVICE_ROLE_KEY = preflight.config.serviceRoleKey;
      process.env.SCULRA_VAULT_KEY_V1 =
        '1111111122222222333333334444444455555555666666667777777788888888';
      process.env.SCULRA_VAULT_KEY_V2 =
        '99999999aaaaaaaabbbbbbbbccccccccddddddddeeeeeeeeffffffff00000000';
      process.env.SCULRA_REQUIRE_VAULT_KEY = 'true';

      let createdCredId: string | null = null;

      try {
        const {
          createCredentialRecord,
          validateCredentialRecord,
          rotateCredentialRecordKey,
          deleteCredentialRecord,
          getCredentialRotations,
        } = await import('../services/db');
        const { decryptCredentialSecret } = await import('../lib/credentials/crypto');

        const syntheticSecret = `ghp_PgLifecycle_${crypto.randomUUID().replace(/-/g, '')}`;

        const created = await createCredentialRecord(preflight.config.tenantA.jwt, {
          organizationId: testOrgAId,
          projectId: testProjectAId,
          provider: 'GITHUB',
          credentialType: 'GITHUB_TOKEN',
          displayName: 'Local PG Vault Lifecycle Test',
          secret: syntheticSecret,
          scope: 'READ_ONLY',
          createdBy: userAId,
        });
        createdCredId = created.id;
        fixtureRegistry.recordCredentialRecord(created.id);

        expect(JSON.stringify(created)).not.toContain(syntheticSecret);

        // Tenant A regular user client CANNOT directly read credential_secrets (RLS service_role only)
        const { data: leakedSecrets } = await tenantAClient
          .from('credential_secrets')
          .select('encrypted_data')
          .eq('credential_id', created.id);
        expect(leakedSecrets ?? []).toHaveLength(0);

        // Tenant B cannot see Tenant A credential_records
        const { data: crossTenantRecs } = await tenantBClient
          .from('credential_records')
          .select('id')
          .eq('id', created.id);
        expect(crossTenantRecs ?? []).toHaveLength(0);

        // Service role reads encrypted envelope from PG and decrypts back to synthetic secret
        const { data: dbSecret, error: dbSecErr } = await adminClient
          .from('credential_secrets')
          .select('*')
          .eq('credential_id', created.id)
          .single();
        expect(dbSecErr).toBeNull();
        expect(dbSecret.encrypted_data).not.toContain(syntheticSecret);
        expect(
          decryptCredentialSecret({
            credentialId: dbSecret.credential_id,
            encryptedData: dbSecret.encrypted_data,
            iv: dbSecret.iv,
            authTag: dbSecret.auth_tag,
            keyVersion: dbSecret.key_version,
            algorithm: dbSecret.algorithm,
          })
        ).toBe(syntheticSecret);

        // Validation decrypts envelope & logs telemetry
        const val = await validateCredentialRecord(preflight.config.tenantA.jwt, created.id);
        expect(val.valid).toBe(true);

        // Key rotation re-encrypts envelope to v2 & records COMPLETED rotation in PG
        const rot = await rotateCredentialRecordKey(
          preflight.config.tenantA.jwt,
          created.id,
          'v2',
          'ADMIN',
          userAId
        );
        expect(rot.status).toBe('COMPLETED');
        expect(rot.newKeyVersion).toBe('v2');

        const rotations = await getCredentialRotations(preflight.config.tenantA.jwt, created.id);
        expect(rotations.some((r) => r.id === rot.id && r.newKeyVersion === 'v2')).toBe(true);

        const { data: dbSecretV2 } = await adminClient
          .from('credential_secrets')
          .select('*')
          .eq('credential_id', created.id)
          .single();
        expect(dbSecretV2.key_version).toBe('v2');
        expect(dbSecretV2.encrypted_data).not.toBe(dbSecret.encrypted_data);
        expect(
          decryptCredentialSecret({
            credentialId: dbSecretV2.credential_id,
            encryptedData: dbSecretV2.encrypted_data,
            iv: dbSecretV2.iv,
            authTag: dbSecretV2.auth_tag,
            keyVersion: dbSecretV2.key_version,
            algorithm: dbSecretV2.algorithm,
          })
        ).toBe(syntheticSecret);

        // Deletion deletes credential_records and PostgreSQL CASCADE deletes credential_secrets
        await deleteCredentialRecord(preflight.config.tenantA.jwt, created.id);
        createdCredId = null;

        const { data: remainingSecret } = await adminClient
          .from('credential_secrets')
          .select('id')
          .eq('credential_id', created.id)
          .maybeSingle();
        expect(remainingSecret).toBeNull();
      } finally {
        if (createdCredId) {
          await adminClient.from('credential_records').delete().eq('id', createdCredId);
        }
        if (prevSupaUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
        else process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupaUrl;
        if (prevSupaAnon === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
        else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevSupaAnon;
        if (prevSvcKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSvcKey;
        if (prevKeyV1 === undefined) delete process.env.SCULRA_VAULT_KEY_V1;
        else process.env.SCULRA_VAULT_KEY_V1 = prevKeyV1;
        if (prevKeyV2 === undefined) delete process.env.SCULRA_VAULT_KEY_V2;
        else process.env.SCULRA_VAULT_KEY_V2 = prevKeyV2;
        if (prevReq === undefined) delete process.env.SCULRA_REQUIRE_VAULT_KEY;
        else process.env.SCULRA_REQUIRE_VAULT_KEY = prevReq;
      }
    });

    it('Scenario 48 (Prompt 90 Phase 5): clerk_webhook_events rejects client access via RLS/grants and production_signals isolates provider_signal_id per project', async () => {
      if (!preflight.config?.isLocal) {
        return;
      }

      // 1. clerk_webhook_events strictly denied for anon & authenticated clients (42501)
      const { error: anonClerkReadErr } = await unauthenticatedClient
        .from('clerk_webhook_events')
        .select('svix_id')
        .limit(1);
      expect(anonClerkReadErr?.code).toBe('42501');

      const { error: authClerkReadErr } = await tenantAClient
        .from('clerk_webhook_events')
        .select('svix_id')
        .limit(1);
      expect(authClerkReadErr?.code).toBe('42501');

      // 2. Same provider_signal_id across Tenant A project and Tenant B project coexists safely without collision
      const sharedSignalId = `sentry_shared_${crypto.randomUUID().slice(0, 8)}`;
      const sigAId = crypto.randomUUID();
      const sigBId = crypto.randomUUID();

      try {
        const { error: insAErr } = await adminClient.from('production_signals').insert({
          id: sigAId,
          organization_id: testOrgAId,
          project_id: testProjectAId,
          provider: 'SENTRY',
          provider_signal_id: sharedSignalId,
          signal_type: 'ERROR',
          severity: 'HIGH',
          status: 'OPEN',
          title: 'Tenant A Crash',
          fingerprint: `fp-a-${sharedSignalId}`,
        });
        expect(insAErr).toBeNull();

        const { error: insBErr } = await adminClient.from('production_signals').insert({
          id: sigBId,
          organization_id: testOrgBId,
          project_id: testProjectBId,
          provider: 'SENTRY',
          provider_signal_id: sharedSignalId,
          signal_type: 'ERROR',
          severity: 'HIGH',
          status: 'OPEN',
          title: 'Tenant B Crash',
          fingerprint: `fp-b-${sharedSignalId}`,
        });
        expect(insBErr).toBeNull();

        // Duplicate within same project STILL rejected by unique index (project_id, provider, provider_signal_id)
        const { error: dupWithinProjectErr } = await adminClient.from('production_signals').insert({
          id: crypto.randomUUID(),
          organization_id: testOrgAId,
          project_id: testProjectAId,
          provider: 'SENTRY',
          provider_signal_id: sharedSignalId,
          signal_type: 'ERROR',
          severity: 'HIGH',
          status: 'OPEN',
          title: 'Tenant A Duplicate Crash',
          fingerprint: `fp-a-dup-${sharedSignalId}`,
        });
        expect(dupWithinProjectErr?.code).toBe('23505');
      } finally {
        await adminClient.from('production_signals').delete().in('id', [sigAId, sigBId]);
      }
    });

    it('Scenario 49 (Prompt 92–94 Migrations #32–#34): test-evidence Storage bucket is private and enforces tenant/project/personal/run RLS', async () => {
      if (!preflight.config?.isLocal) {
        return;
      }

      const { data: bucket, error: bucketErr } = await adminClient.storage.getBucket('test-evidence');
      expect(bucketErr).toBeNull();
      expect(bucket?.public).toBe(false);

      const personalRunCId = crypto.randomUUID();
      const orgKeyA = `org/${testOrgAId}/${testProjectAId}/${testRunAId}/p94_ev_a.png`;
      const orgKeyB = `org/${testOrgBId}/${testProjectBId}/${testRunBId}/p94_ev_b.png`;
      const personalKeyC = `personal/${testPersonalProjectCId}/${personalRunCId}/p94_ev_c.png`;
      const mismatchRunKey = `org/${testOrgAId}/${testProjectAId}/${testRunBId}/p94_run_mismatch.png`;
      const crossTenantProjectKey = `org/${testOrgAId}/${testProjectBId}/${testRunBId}/p94_proj_mismatch.png`;
      const shallowDepthKey = `org/${testOrgAId}/${testProjectAId}/p94_shallow.png`;
      const deepDepthKey = `org/${testOrgAId}/${testProjectAId}/${testRunAId}/nested/p94_deep.png`;
      const nonUuidKey = `org/not-a-uuid/${testProjectAId}/${testRunAId}/p94_bad_uuid.png`;

      const samplePng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      );

      // Provision matching personal test_runs row so Storage RLS run-project alignment succeeds for Personal User C
      const { error: runCErr } = await adminClient.from('test_runs').insert({
        id: personalRunCId,
        project_id: testPersonalProjectCId,
        organization_id: null,
        trigger_type: 'manual',
        status: 'passed',
        created_by: userCId,
      });
      expect(runCErr).toBeNull();

      try {
        for (const key of [
          orgKeyA,
          orgKeyB,
          personalKeyC,
          mismatchRunKey,
          crossTenantProjectKey,
          shallowDepthKey,
          deepDepthKey,
          nonUuidKey,
        ]) {
          const up = await adminClient.storage
            .from('test-evidence')
            .upload(key, samplePng, { contentType: 'image/png', upsert: true });
          expect(up.error).toBeNull();
        }

        // Disallowed MIME type (e.g. image/svg+xml) rejected even for service_role
        const svgUp = await adminClient.storage
          .from('test-evidence')
          .upload(`org/${testOrgAId}/${testProjectAId}/${testRunAId}/p94_xss.svg`, Buffer.from('<svg></svg>'), {
            contentType: 'image/svg+xml',
            upsert: true,
          });
        expect(svgUp.error).toBeTruthy();

        // 1. Organization A member reads valid Org A evidence & can mint signed URL
        const dlA = await tenantAClient.storage.from('test-evidence').download(orgKeyA);
        expect(dlA.error).toBeNull();
        const signA = await tenantAClient.storage.from('test-evidence').createSignedUrl(orgKeyA, 60);
        expect(signA.error).toBeNull();
        expect(signA.data?.signedUrl).toContain('/storage/v1/object/sign/test-evidence/');

        // 2 & 5. Organization B and unrelated org member cannot read Tenant A or unrelated projects
        const dlBCross = await tenantBClient.storage.from('test-evidence').download(orgKeyA);
        expect(dlBCross.error).toBeTruthy();
        if (tenantAMemberClient) {
          const dlMemberCrossB = await tenantAMemberClient.storage.from('test-evidence').download(orgKeyB);
          expect(dlMemberCrossB.error).toBeTruthy();
          const dlMemberCrossPersonal = await tenantAMemberClient.storage
            .from('test-evidence')
            .download(personalKeyC);
          expect(dlMemberCrossPersonal.error).toBeTruthy();
        }

        // 3 & 4. Personal owner C reads own evidence; Personal user D and Tenant B denied
        const dlC = await personalUserCClient.storage.from('test-evidence').download(personalKeyC);
        expect(dlC.error).toBeNull();
        if (personalUserDClient) {
          const dlDCross = await personalUserDClient.storage.from('test-evidence').download(personalKeyC);
          expect(dlDCross.error).toBeTruthy();
        }
        const dlOrgBCrossPersonal = await tenantBClient.storage.from('test-evidence').download(personalKeyC);
        expect(dlOrgBCrossPersonal.error).toBeTruthy();

        // 6. Anonymous denied download & public HTTP URL fails (bucket is private)
        const dlAnon = await unauthenticatedClient.storage.from('test-evidence').download(orgKeyA);
        expect(dlAnon.error).toBeTruthy();
        const pubUrl = adminClient.storage.from('test-evidence').getPublicUrl(orgKeyA).data.publicUrl;
        const pubFetch = await fetch(pubUrl);
        expect(pubFetch.ok).toBe(false);

        // 7 & 8. Authenticated users cannot directly INSERT, UPDATE, or DELETE objects (service_role only)
        const upAnon = await unauthenticatedClient.storage
          .from('test-evidence')
          .upload(`org/${testOrgAId}/${testProjectAId}/${testRunAId}/anon_forbidden.png`, samplePng, {
            contentType: 'image/png',
          });
        expect(upAnon.error).toBeTruthy();
        const upAuthDirect = await tenantAClient.storage
          .from('test-evidence')
          .upload(`org/${testOrgAId}/${testProjectAId}/${testRunAId}/direct_write_denied.png`, samplePng, {
            contentType: 'image/png',
          });
        expect(upAuthDirect.error).toBeTruthy();
        const updAuthDirect = await tenantAClient.storage
          .from('test-evidence')
          .update(orgKeyA, samplePng, { contentType: 'image/png' });
        expect(updAuthDirect.error).toBeTruthy();
        const delAuthDirect = await tenantAClient.storage.from('test-evidence').remove([orgKeyA]);
        expect(delAuthDirect.data?.length ?? 0).toBe(0);

        // Confirm object still exists intact after denied delete attempt
        const verifyIntact = await adminClient.storage.from('test-evidence').download(orgKeyA);
        expect(verifyIntact.error).toBeNull();

        // 10–16. Malformed paths, invalid UUIDs, wrong folder depth, backslash, traversal, cross-tenant path & project/run mismatch denied
        for (const badPath of [
          nonUuidKey,
          shallowDepthKey,
          deepDepthKey,
          crossTenantProjectKey,
          mismatchRunKey,
          `org/${testOrgAId}/../${testOrgBId}/${testRunBId}/p94_ev_b.png`,
          `org/${testOrgAId}%5c${testProjectAId}/${testRunAId}/p94_ev_a.png`,
        ]) {
          const badDl = await tenantAClient.storage.from('test-evidence').download(badPath);
          expect(badDl.error, `Expected download denial for path: ${badPath}`).toBeTruthy();
          const badSign = await tenantAClient.storage.from('test-evidence').createSignedUrl(badPath, 60);
          expect(badSign.error, `Expected createSignedUrl denial for path: ${badPath}`).toBeTruthy();
        }
      } finally {
        await adminClient.storage
          .from('test-evidence')
          .remove([
            orgKeyA,
            orgKeyB,
            personalKeyC,
            mismatchRunKey,
            crossTenantProjectKey,
            shallowDepthKey,
            deepDepthKey,
            nonUuidKey,
          ]);
        await adminClient.from('test_runs').delete().eq('id', personalRunCId);
      }
    });

    it('Scenario 50 (Prompt 92–94 Migrations #32–#33): rate-limit, atomic concurrency reservation races, cleanup & deletion audit enforce service_role and PG atomicity', async () => {
      if (!preflight.config?.isLocal) {
        return;
      }

      const testUserId = `user_p94_rpc_${crypto.randomUUID().slice(0, 8)}`;
      const rlKey = `sculra:rl:p94:${crypto.randomUUID().slice(0, 8)}`;
      const acquiredKeys: string[] = [];
      const tempRunIds: string[] = [];

      // 1. Anon and Authenticated clients strictly denied invoking all internal RPCs (42501)
      const anonRl = await unauthenticatedClient.rpc('consume_rate_limit', {
        p_bucket_key: rlKey,
        p_limit: 5,
        p_window_seconds: 60,
      });
      expect(anonRl.error?.code).toBe('42501');

      const authSlot = await tenantAClient.rpc('acquire_execution_concurrency_slot', {
        p_user_id: testUserId,
        p_scope: 'TEST_RUN_USER',
        p_slot_key: `slot:auth:forbidden:${crypto.randomUUID()}`,
        p_limit: 3,
        p_ttl_seconds: 60,
      });
      expect(authSlot.error?.code).toBe('42501');

      const authAttach = await tenantAClient.rpc('attach_concurrency_slot_resource', {
        p_slot_key: 'slot:auth:forbidden',
        p_resource_id: testRunAId,
      });
      expect(authAttach.error?.code).toBe('42501');

      const authRelease = await tenantAClient.rpc('release_execution_concurrency_slot', {
        p_slot_key: 'slot:auth:forbidden',
      });
      expect(authRelease.error?.code).toBe('42501');

      const authAudit = await tenantAClient.rpc('record_deletion_audit', {
        p_target_type: 'PROJECT',
        p_target_id: testProjectAId,
        p_actor_user_id: userAId,
        p_organization_id: testOrgAId,
        p_status: 'STARTED',
        p_storage_objects_deleted: 0,
        p_metadata: {},
      });
      expect(authAudit.error?.code).toBe('42501');

      // 2. Service_role enforces atomic rate-limit counter and concurrent slot reservation bursts
      try {
        const rlParallel = await Promise.all(
          Array.from({ length: 5 }, () =>
            adminClient.rpc('consume_rate_limit', {
              p_bucket_key: rlKey,
              p_limit: 3,
              p_window_seconds: 60,
            })
          )
        );
        expect(rlParallel.filter((r) => r.data?.[0]?.allowed === true)).toHaveLength(3);
        expect(rlParallel.filter((r) => r.data?.[0]?.allowed === false)).toHaveLength(2);

        // Race A: 8 simultaneous requests competing for limit 3 -> strictly 3 acquire, 5 rejected
        const burstKeys = Array.from({ length: 8 }, (_, i) => `slot:burst:${i}:${crypto.randomUUID()}`);
        const burst = await Promise.all(
          burstKeys.map(async (slotKey) => {
            const res = await adminClient.rpc('acquire_execution_concurrency_slot', {
              p_user_id: testUserId,
              p_scope: 'TEST_RUN_USER',
              p_slot_key: slotKey,
              p_limit: 3,
              p_ttl_seconds: 120,
            });
            if (res.data?.[0]?.acquired) {
              acquiredKeys.push(slotKey);
            }
            return res;
          })
        );
        expect(burst.filter((r) => r.data?.[0]?.acquired === true)).toHaveLength(3);
        expect(burst.filter((r) => r.data?.[0]?.acquired === false)).toHaveLength(5);

        // Race B: 5 requests competing simultaneously for the final 1 open slot (release 1 -> race 5 for slot #3)
        const releasedSlot = acquiredKeys.pop()!;
        const rel1 = await adminClient.rpc('release_execution_concurrency_slot', { p_slot_key: releasedSlot });
        expect(rel1.error).toBeNull();
        // Duplicate release is safe and idempotent
        const relDup = await adminClient.rpc('release_execution_concurrency_slot', { p_slot_key: releasedSlot });
        expect(relDup.error).toBeNull();

        const finalSlotRaceKeys = Array.from({ length: 5 }, (_, i) => `slot:final:${i}:${crypto.randomUUID()}`);
        const finalRace = await Promise.all(
          finalSlotRaceKeys.map(async (slotKey) => {
            const res = await adminClient.rpc('acquire_execution_concurrency_slot', {
              p_user_id: testUserId,
              p_scope: 'TEST_RUN_USER',
              p_slot_key: slotKey,
              p_limit: 3,
              p_ttl_seconds: 120,
            });
            if (res.data?.[0]?.acquired) {
              acquiredKeys.push(slotKey);
            }
            return res;
          })
        );
        expect(finalRace.filter((r) => r.data?.[0]?.acquired === true)).toHaveLength(1);
        expect(finalRace.filter((r) => r.data?.[0]?.acquired === false)).toHaveLength(4);

        // Attach a test run resource to the slot, then complete/cancel the run -> next acquire reaps it automatically
        const tempRunId = crypto.randomUUID();
        tempRunIds.push(tempRunId);
        const { error: runInsErr } = await adminClient.from('test_runs').insert({
          id: tempRunId,
          project_id: testProjectAId,
          organization_id: testOrgAId,
          trigger_type: 'manual',
          status: 'queued',
          created_by: userAId,
        });
        expect(runInsErr).toBeNull();

        const attachedKey = acquiredKeys[acquiredKeys.length - 1];
        const attRes = await adminClient.rpc('attach_concurrency_slot_resource', {
          p_slot_key: attachedKey,
          p_resource_id: tempRunId,
        });
        expect(attRes.error).toBeNull();

        // Mark run cancelled so active count frees up automatically without permanent lock
        await adminClient.from('test_runs').update({ status: 'cancelled' }).eq('id', tempRunId);

        const postCompleteKey = `slot:reaped:${crypto.randomUUID()}`;
        const postComplete = await adminClient.rpc('acquire_execution_concurrency_slot', {
          p_user_id: testUserId,
          p_scope: 'TEST_RUN_USER',
          p_slot_key: postCompleteKey,
          p_limit: 3,
          p_ttl_seconds: 120,
        });
        expect(postComplete.data?.[0]?.acquired).toBe(true);
        acquiredKeys.push(postCompleteKey);
      } finally {
        await Promise.all(
          acquiredKeys.map((k) =>
            adminClient.rpc('release_execution_concurrency_slot', { p_slot_key: k })
          )
        );
        if (tempRunIds.length > 0) {
          await adminClient.from('test_runs').delete().in('id', tempRunIds);
        }
      }
    });

    it('Scenario 51 (Prompt 94 Phase D & F): signed Storage URLs expire/refresh end-to-end and rate limits fail over Redis -> real PG or fail closed in prod', async () => {
      if (!preflight.config?.isLocal) {
        return;
      }

      const { url, serviceRoleKey } = preflight.config;
      const evKey = `org/${testOrgAId}/${testProjectAId}/${testRunAId}/p94_signed_e2e.png`;
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      );

      // 1. Real Signed URL retrieval, expiration, refresh & cross-tenant rejection against local Storage API
      try {
        const up = await adminClient.storage
          .from('test-evidence')
          .upload(evKey, pngBytes, { contentType: 'image/png', upsert: true });
        expect(up.error).toBeNull();

        // Short 1s signed URL works immediately and downloads real PNG bytes
        const shortSigned = await tenantAClient.storage.from('test-evidence').createSignedUrl(evKey, 1);
        expect(shortSigned.error).toBeNull();
        expect(shortSigned.data?.signedUrl).toBeTruthy();

        const liveFetch = await fetch(shortSigned.data!.signedUrl);
        expect(liveFetch.status).toBe(200);
        const fetchedBuf = Buffer.from(await liveFetch.arrayBuffer());
        expect(fetchedBuf.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        // Wait past 1s TTL -> expired signed URL must be rejected cleanly
        await new Promise((r) => setTimeout(r, 1500));
        const expiredFetch = await fetch(shortSigned.data!.signedUrl);
        expect(expiredFetch.ok).toBe(false);

        // Fresh 300s signed URL succeeds again
        const refreshed = await tenantAClient.storage.from('test-evidence').createSignedUrl(evKey, 300);
        expect(refreshed.error).toBeNull();
        const refreshedFetch = await fetch(refreshed.data!.signedUrl);
        expect(refreshedFetch.status).toBe(200);

        // Tenant B cannot mint a signed URL for Tenant A object
        const unauthorizedSign = await tenantBClient.storage.from('test-evidence').createSignedUrl(evKey, 300);
        expect(unauthorizedSign.error).toBeTruthy();
      } finally {
        await adminClient.storage.from('test-evidence').remove([evKey]);
      }

      // 2. Real Redis -> PostgreSQL consume_rate_limit failover & fail-closed production semantics
      const { checkUserRateLimit, setRateLimiterBackendForTests } = await import('@/lib/rate-limit');
      const prevEnv = { ...process.env };
      const realFetch = globalThis.fetch;
      let redisShouldFail = false;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (target.startsWith('https://redis.local.test')) {
          if (redisShouldFail) {
            throw new Error('Redis connection refused');
          }
          return new Response(JSON.stringify([{ result: 1 }, { result: 1 }]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return realFetch(input as any, init);
      }) as any;

      try {
        setRateLimiterBackendForTests(null);
        (process.env as Record<string, string>).NODE_ENV = 'production';
        process.env.UPSTASH_REDIS_REST_URL = 'https://redis.local.test';
        process.env.UPSTASH_REDIS_REST_TOKEN = 'test-redis-tok';
        process.env.NEXT_PUBLIC_SUPABASE_URL = url;
        process.env.SUPABASE_SERVICE_ROLE_KEY = serviceRoleKey;

        const userRlId = `user_p94_rl_${crypto.randomUUID().slice(0, 8)}`;

        // Healthy Redis path
        const redisOk = await checkUserRateLimit(userRlId, 'p94_scope', { limit: 2, windowSeconds: 60 });
        expect(redisOk.allowed).toBe(true);
        expect(redisOk.backend).toBe('upstash-redis');

        // Redis outage fails over cleanly into REAL PostgreSQL consume_rate_limit()
        redisShouldFail = true;
        const pg1 = await checkUserRateLimit(userRlId, 'p94_scope', { limit: 2, windowSeconds: 60 });
        const pg2 = await checkUserRateLimit(userRlId, 'p94_scope', { limit: 2, windowSeconds: 60 });
        const pg3 = await checkUserRateLimit(userRlId, 'p94_scope', { limit: 2, windowSeconds: 60 });
        expect(pg1.backend).toBe('postgres-rpc');
        expect(pg1.allowed).toBe(true);
        expect(pg2.allowed).toBe(true);
        expect(pg3.allowed).toBe(false);
        expect(pg3.remaining).toBe(0);

        // Production with BOTH Redis and Postgres unavailable MUST fail closed even if SCULRA_ALLOW_MEMORY_RATE_LIMIT=true
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        process.env.SCULRA_ALLOW_MEMORY_RATE_LIMIT = 'true';
        await expect(
          checkUserRateLimit(userRlId, 'p94_scope', { limit: 2, windowSeconds: 60 })
        ).rejects.toMatchObject({
          statusCode: 503,
          code: 'DURABLE_RATE_LIMITER_UNAVAILABLE',
        });
      } finally {
        globalThis.fetch = realFetch;
        setRateLimiterBackendForTests(null);
        process.env = prevEnv;
      }
    });
  });
});
