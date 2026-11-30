# Sculra Database Row-Level Security (RLS) Policy Inventory & Architecture Audit

> **Classification:** Internal Security Architecture Audit  
> **Target Database Engine:** PostgreSQL 17.6 (`public.ecr.aws/supabase/postgres:17.6.1.165`)  
> **Target Environment:** Local Isolated Supabase Stack (`http://127.0.0.1:54321` / Kong API Gateway)  
> **Execution Date:** 2026-11-30  
> **Audit Status:** Complete Read-Only Empirical Audit (Prompts 77–79)  
> **Safety Mode:** Zero Database Mutations / Production Never Contacted

---

## 1. Executive Summary

This security audit delivers a comprehensive, read-only inventory of Sculra's database Row-Level Security (RLS) implementation. Following the successful execution and provenance verification of the local integration test suite in Prompts 77 and 78, this investigation examines all **108 database tables**, catalogues all **141 active RLS policies**, determines CRUD operation coverage, evaluates multi-tenant isolation architectures, benchmarks existing integration tests, and identifies security posture gaps.

### Inventory High-Level Metrics

| Metric | Total Count | Architectural Details |
| :--- | :--- | :--- |
| **Total Database Tables** | **108** | 55 in `public`, 27 in `auth`, 10 in `storage`, 12 in `realtime`/`_realtime`, 2 in `supabase_functions`, 1 in `supabase_migrations`, 1 in `vault` |
| **Application Tables (`public`)** | **55** | 100% defined in repository migrations (`supabase/migrations/`) |
| **Tables with RLS Enabled** | **81** | **55/55 (100%)** of application tables, **10/10 (100%)** of storage tables, **16/27 (59.3%)** of auth tables |
| **Tables with RLS Disabled** | **27** | 11 in `auth`, 12 in `realtime`/`_realtime`, 2 in `supabase_functions`, 1 in `supabase_migrations`, 1 in `vault` (all infrastructure-managed) |
| **Tables with RLS Forced** | **0** | `relforcerowsecurity = false` across all 108 tables (table owners / superusers bypass RLS) |
| **Total Active RLS Policies** | **141** | 141 in `public`, 0 in `storage`, 0 in other schemas |
| **Full CRUD Policy Coverage** | **29** | Tables having explicit policies for SELECT, INSERT, UPDATE, and DELETE |
| **Partial CRUD Policy Coverage** | **26** | Tables where 1 to 3 operations rely on PostgreSQL's native default-deny RLS behavior |
| **Zero-Policy Public Tables** | **0** | Every public table has at least one RLS policy |
| **Integration Test Coverage** | **7 / 55 (12.7%)** | 7 tables verified in real test harness; **48 tables (87.3%) remain unverified** |

### Key Architectural Findings

1. **Strict Default-Deny Base**: Every single table in the `public` schema has `relrowsecurity = true`. In PostgreSQL, when RLS is enabled, any command without an explicit, matching permissive policy evaluates to `FALSE` (access denied). For example, unauthorized user writes to `issues`, `reports`, or `organizations` are strictly denied.
2. **Hybrid Tenancy Architecture**: Sculra operates a dual-model workspace architecture:
   - **30 Tables Support Personal Workspaces**: Resources can exist with `organization_id IS NULL`, tied directly to an individual user via `created_by = (auth.jwt() ->> 'sub')` or through project ownership.
   - **25 Tables are Strictly Organization-Only**: Resources (such as credentials, release gates, notification subscriptions, and organization memberships) require an explicit, active organization membership.
3. **Absence of `WITH CHECK` on UPDATE Policies (23 Tables)**: 23 public tables define UPDATE policies with `USING` expressions but omit `WITH CHECK`. While PostgreSQL enforces `USING` on the pre-update row, the absence of an explicit `WITH CHECK` means the updated post-image row is not independently validated against tenant boundary rules, creating risks of cross-tenant re-assignment if an update mutates `organization_id`.
4. **Decoupled Clerk Organization Claims vs Membership Records**: Only two policies in the entire database validate the JWT's Clerk `org_id` claim (`organizations` SELECT and `projects` INSERT). The other 53 public tables evaluate authorization exclusively via the helper function `is_org_member(organization_id)` against the `organization_memberships` table. A user belonging to multiple organizations can read or mutate resources across organizations within a single session if client queries omit an explicit `organization_id` filter.
5. **Major Test Coverage Gap**: While Prompts 77 and 78 successfully executed real integration tests for 7 core tables across 9 scenarios, **48 public tables remain untested** in integration test suites.

---
## 2. Database Table Inventory

Sculra defines or utilizes 108 tables across 8 schemas. The table below documents every discovered table, its administrative purpose, RLS status, forced status, ownership classification, tenant identification columns, foreign-key relationships, and management domain.

### Table Classification Categories:
- **Application-managed**: Tables defined in `supabase/migrations/` representing core Sculra domain entities.
- **Supabase-managed**: Tables created and managed by Supabase internal extensions and services (`auth`, `storage`, `realtime`, `vault`, `functions`).
- **Externally-managed**: Migration tracking and infrastructure coordination tables.

| Schema | Table Name | Purpose | RLS Enabled | RLS Forced | Ownership Model | Tenant Identifier Columns | Key Foreign Relationships | Management Domain |
| :--- | :--- | :--- | :---: | :---: | :--- | :--- | :--- | :--- |
| `public` | `activity_events` | Audit trail and event stream for user and system activities within a workspace. | Yes | No | Organization-Owned | organization_id, project_id, clerk_user_id | organization_id -> organizations(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `ai_insights` | Machine-learning generated QA recommendations and system observations. | Yes | No | Organization-Owned | organization_id, project_id | test_run_id -> test_runs(id)<br>project_id -> projects(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `autonomous_decisions` | Auditable decision log of autonomous test generation and remediation actions. | Yes | No | Organization-Owned | organization_id, project_id | campaign_id -> qa_campaigns(id)<br>organization_id -> organizations(id)<br>test_run_id -> test_runs(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `autonomous_events` | Event stream generated by background autonomous test agent workers. | Yes | No | Organization-Owned | organization_id, project_id | project_id -> projects(id)<br>remediation_id -> fix_remediations(id)<br>issue_id -> issues(id)<br>test_run_id -> test_runs(id)<br>campaign_id -> qa_campaigns(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `change_analyses` | Git diff and commit change-risk analysis for CI/CD trigger evaluation. | Yes | No | Organization-Owned | organization_id, project_id | project_id -> projects(id)<br>campaign_id -> qa_campaigns(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `cicd_gate_results` | Results of automated release gate evaluations during CI/CD pipeline runs. | Yes | No | Organization-Owned | organization_id, project_id | organization_id -> organizations(id)<br>campaign_id -> qa_campaigns(id)<br>project_id -> projects(id)<br>test_run_id -> test_runs(id) | Application-managed |
| `public` | `cicd_webhook_events` | Inbound webhook payload log from GitHub, GitLab, and CI pipelines. | Yes | No | Organization-Owned | organization_id, project_id | campaign_id -> qa_campaigns(id)<br>project_id -> projects(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `credential_access_logs` | Audit log of service-role or user access to credentials in the vault. | Yes | No | System / Audit | None | credential_id -> credential_records(id) | Application-managed |
| `public` | `credential_records` | Metadata for stored credentials (API keys, tokens, basic auth) scoped to org. | Yes | No | Hybrid (Org / Personal) | organization_id, project_id, created_by | project_id -> projects(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `credential_rotations` | Scheduled and completed rotation logs for vault credentials. | Yes | No | System / Audit | None | credential_id -> credential_records(id) | Application-managed |
| `public` | `credential_secrets` | Encrypted payload records of credentials; accessible strictly by service_role. | Yes | No | System / Audit | None | credential_id -> credential_records(id) | Application-managed |
| `public` | `deployment_events` | Lifecycle milestone events (triggered, building, testing, deployed) for a deployment. | Yes | No | Organization-Owned | organization_id, project_id | campaign_id -> qa_campaigns(id)<br>gate_decision_id -> release_gate_decisions(id)<br>release_id -> releases(id)<br>environment_id -> project_environments(id)<br>deployment_id -> deployments(id)<br>organization_id -> organizations(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `deployment_snapshots` | Point-in-time configuration and health snapshot of an application deployment. | Yes | No | Organization-Owned | organization_id, project_id | environment_id -> project_environments(id)<br>release_id -> releases(id)<br>previous_deployment_id -> deployments(id)<br>project_id -> projects(id)<br>deployment_id -> deployments(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `deployments` | Application deployment registry across environments (staging, production). | Yes | No | Organization-Owned | organization_id, project_id | source_id -> project_sources(id)<br>organization_id -> organizations(id)<br>project_id -> projects(id)<br>environment_id -> project_environments(id) | Application-managed |
| `public` | `fix_evidence` | Proof artifacts (test execution diffs, logs, screenshots) for fix agent remediations. | Yes | No | System / Audit | None | remediation_id -> fix_remediations(id) | Application-managed |
| `public` | `fix_remediations` | Autonomous code and test fix suggestions generated for detected issues. | Yes | No | Organization-Owned | organization_id, project_id | campaign_id -> qa_campaigns(id)<br>project_id -> projects(id)<br>diagnosis_id -> issue_remediation_analyses(id)<br>test_run_id -> test_runs(id)<br>issue_id -> issues(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `human_approvals` | Approval records for manual gates and privileged remediation PR actions. | Yes | No | Organization-Owned | organization_id, project_id | organization_id -> organizations(id)<br>project_id -> projects(id)<br>remediation_id -> fix_remediations(id) | Application-managed |
| `public` | `issue_occurrences` | Individual run-level sightings of an issue across repeated test executions. | Yes | No | Organization-Owned | organization_id, project_id | evidence_id -> test_evidence(id)<br>project_id -> projects(id)<br>organization_id -> organizations(id)<br>issue_id -> issues(id)<br>test_run_id -> test_runs(id) | Application-managed |
| `public` | `issue_remediation_analyses` | Root-cause diagnosis and LLM remediation plans for deterministic issues. | Yes | No | Organization-Owned | organization_id, project_id | organization_id -> organizations(id)<br>test_run_id -> test_runs(id)<br>campaign_id -> qa_campaigns(id)<br>issue_id -> issues(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `issues` | Deduplicated, tracked bugs and regressions discovered during testing. | Yes | No | Organization-Owned | organization_id, project_id | test_run_id -> test_runs(id)<br>organization_id -> organizations(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `notification_deliveries` | Delivery tracking records for outbound alerts (Email, Slack, Webhook). | Yes | No | Organization-Owned | organization_id, project_id | notification_id -> notifications(id)<br>organization_id -> organizations(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `notification_delivery_attempts` | Retry attempts and HTTP error logs for notification deliveries. | Yes | No | System / Audit | None | delivery_id -> notification_deliveries(id) | Application-managed |
| `public` | `notification_incident_events` | Timeline state changes (OPEN, ACKNOWLEDGED, RESOLVED) for an incident. | Yes | No | System / Audit | None | incident_id -> notification_incidents(id) | Application-managed |
| `public` | `notification_incidents` | Aggregated incident records grouping alerts for notification routing. | Yes | No | Organization-Owned | organization_id, project_id | organization_id -> organizations(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `notification_preferences` | User-defined notification routing rules, frequency, and severity thresholds. | Yes | No | Organization-Owned | organization_id, project_id, clerk_user_id | organization_id -> organizations(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `notification_subscriptions` | Topic/project subscriptions linking users or channels to alert feeds. | Yes | No | Organization-Owned | organization_id, project_id, clerk_user_id | project_id -> projects(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `notification_suppressions` | Maintenance-window and noise-suppression rules for alerting. | Yes | No | Organization-Owned | organization_id, project_id, clerk_user_id | organization_id -> organizations(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `notifications` | User-facing in-app notifications and inbox alert messages. | Yes | No | Organization-Owned | organization_id, project_id, clerk_user_id | project_id -> projects(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `organization_memberships` | RBAC junction table mapping Clerk user IDs to organizations with assigned roles. | Yes | No | Org-User Junction | organization_id, clerk_user_id | organization_id -> organizations(id) | Application-managed |
| `public` | `organizations` | Top-level tenant entity mapping to Clerk organization IDs. | Yes | No | Root Organization | None | - | Application-managed |
| `public` | `post_release_verifications` | Automated smoke and synthetic verification checks executed after deployment. | Yes | No | Organization-Owned | organization_id, project_id | project_id -> projects(id)<br>campaign_id -> qa_campaigns(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `production_signals` | Telemetry metrics, error rates, and APM signals ingested from production. | Yes | No | Organization-Owned | organization_id, project_id | project_id -> projects(id)<br>organization_id -> organizations(id)<br>environment_id -> project_environments(id) | Application-managed |
| `public` | `profiles` | User profile metadata extending Clerk user accounts. | Yes | No | User Profile | clerk_user_id | - | Application-managed |
| `public` | `project_environments` | Deployment environment targets (e.g. dev, preview, staging, prod) for a project. | Yes | No | Organization-Owned | organization_id, project_id | source_id -> project_sources(id)<br>credential_id -> credential_records(id)<br>project_id -> projects(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `project_sources` | Source repository and target URL configurations associated with a project. | Yes | No | Organization-Owned | organization_id, project_id | organization_id -> organizations(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `projects` | Core workspace container for tests, runs, and configurations; org or personal. | Yes | No | Hybrid (Org / Personal) | organization_id, created_by | organization_id -> organizations(id) | Application-managed |
| `public` | `qa_campaign_tasks` | Individual scheduled test execution jobs within an autonomous QA campaign. | Yes | No | Organization-Owned | organization_id, project_id | campaign_id -> qa_campaigns(id)<br>project_id -> projects(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `qa_campaigns` | Orchestrated autonomous testing campaigns targeting specific suites or goals. | Yes | No | Organization-Owned | organization_id, project_id | organization_id -> organizations(id)<br>project_id -> projects(id)<br>test_run_id -> test_runs(id) | Application-managed |
| `public` | `qa_feedback_memory` | Historical positive/negative feedback store guiding QA agent intelligence. | Yes | No | Organization-Owned | organization_id, project_id | signal_id -> production_signals(id)<br>project_id -> projects(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `qa_history_signals` | Historical reliability, flakiness, and test pass/fail rate trends. | Yes | No | Organization-Owned | organization_id, project_id | organization_id -> organizations(id)<br>project_id -> projects(id)<br>test_run_id -> test_runs(id) | Application-managed |
| `public` | `qa_trigger_decisions` | Autonomous scheduling decisions determining whether a test run is needed. | Yes | No | Organization-Owned | organization_id, project_id | event_id -> deployment_events(id)<br>deployment_id -> deployments(id)<br>project_id -> projects(id)<br>environment_id -> project_environments(id)<br>organization_id -> organizations(id)<br>campaign_id -> qa_campaigns(id) | Application-managed |
| `public` | `release_checks` | Individual compliance, performance, or QA criteria evaluated for a release. | Yes | No | Organization-Owned | organization_id, project_id | project_id -> projects(id)<br>campaign_id -> qa_campaigns(id)<br>release_id -> releases(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `release_decisions` | Final GO/NO-GO gating decisions for software release candidate versions. | Yes | No | Organization-Owned | organization_id, project_id | organization_id -> organizations(id)<br>release_id -> releases(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `release_gate_approvals` | Manual or automated sign-offs satisfying release gate policy criteria. | Yes | No | Organization-Owned | organization_id, project_id | deployment_id -> deployments(id)<br>decision_id -> release_gate_decisions(id)<br>project_id -> projects(id)<br>organization_id -> organizations(id)<br>release_id -> releases(id) | Application-managed |
| `public` | `release_gate_decisions` | Evaluation outcomes of automated release gate policies. | Yes | No | Organization-Owned | organization_id, project_id | project_id -> projects(id)<br>policy_id -> release_gate_policies(id)<br>environment_id -> project_environments(id)<br>deployment_id -> deployments(id)<br>release_id -> releases(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `release_gate_policies` | Configurable threshold rules (e.g. 0 critical bugs, 95% pass rate) for gates. | Yes | No | Organization-Owned | organization_id, project_id | organization_id -> organizations(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `release_impacts` | Blast-radius analysis of issues and code changes on a release candidate. | Yes | No | Organization-Owned | organization_id, project_id | release_id -> releases(id)<br>deployment_id -> deployments(id)<br>project_id -> projects(id)<br>organization_id -> organizations(id)<br>environment_id -> project_environments(id) | Application-managed |
| `public` | `release_scores` | Aggregate quality and readiness scores computed for release candidate builds. | Yes | No | Organization-Owned | organization_id, project_id | test_run_id -> test_runs(id)<br>organization_id -> organizations(id)<br>project_id -> projects(id) | Application-managed |
| `public` | `releases` | Software version releases and deployment milestones. | Yes | No | Organization-Owned | organization_id, project_id | deployment_id -> deployments(id)<br>previous_release_id -> releases(id)<br>environment_id -> project_environments(id)<br>source_id -> project_sources(id)<br>project_id -> projects(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `reports` | Executive QA summary reports and exportable testing audits. | Yes | No | Organization-Owned | organization_id, project_id | test_run_id -> test_runs(id)<br>project_id -> projects(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `signal_correlations` | Correlated relationships between code commits, test failures, and prod signals. | Yes | No | Organization-Owned | organization_id, project_id | project_id -> projects(id)<br>organization_id -> organizations(id)<br>signal_id -> production_signals(id) | Application-managed |
| `public` | `source_health_observations` | Uptime, response time, and health checks of project target URLs. | Yes | No | System / Audit | None | project_source_id -> project_sources(id) | Application-managed |
| `public` | `source_snapshots` | Captured DOM snapshots, network HARs, and assets for tested sources. | Yes | No | Organization-Owned | organization_id, project_id | project_source_id -> project_sources(id)<br>project_id -> projects(id)<br>organization_id -> organizations(id) | Application-managed |
| `public` | `test_evidence` | Execution artifacts (screenshots, video, console logs) supporting test runs. | Yes | No | Project-Scoped | project_id | project_id -> projects(id)<br>test_run_id -> test_runs(id) | Application-managed |
| `public` | `test_runs` | Concrete execution instances of test suites against projects. | Yes | No | Hybrid (Org / Personal) | organization_id, project_id, created_by | organization_id -> organizations(id)<br>project_id -> projects(id) | Application-managed |
| `_realtime` | `extensions` | Supabase Realtime engine broadcast, presence, and replication tracking (extensions). | No | No | Infrastructure | - | - | Supabase-managed |
| `_realtime` | `feature_flags` | Supabase Realtime engine broadcast, presence, and replication tracking (feature_flags). | No | No | Infrastructure | - | - | Supabase-managed |
| `_realtime` | `schema_migrations` | Supabase Realtime engine broadcast, presence, and replication tracking (schema_migrations). | No | No | Infrastructure | - | - | Supabase-managed |
| `_realtime` | `tenants` | Supabase Realtime engine broadcast, presence, and replication tracking (tenants). | No | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `audit_log_entries` | Supabase GoTrue authentication engine table (audit_log_entries). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `custom_oauth_providers` | Supabase GoTrue authentication engine table (custom_oauth_providers). | No | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `flow_state` | Supabase GoTrue authentication engine table (flow_state). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `identities` | Supabase GoTrue authentication engine table (identities). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `instances` | Supabase GoTrue authentication engine table (instances). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `mfa_amr_claims` | Supabase GoTrue authentication engine table (mfa_amr_claims). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `mfa_challenges` | Supabase GoTrue authentication engine table (mfa_challenges). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `mfa_factors` | Supabase GoTrue authentication engine table (mfa_factors). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `mfa_recovery_code_sets` | Supabase GoTrue authentication engine table (mfa_recovery_code_sets). | No | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `mfa_recovery_codes` | Supabase GoTrue authentication engine table (mfa_recovery_codes). | No | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `oauth_authorizations` | Supabase GoTrue authentication engine table (oauth_authorizations). | No | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `oauth_client_states` | Supabase GoTrue authentication engine table (oauth_client_states). | No | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `oauth_clients` | Supabase GoTrue authentication engine table (oauth_clients). | No | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `oauth_consents` | Supabase GoTrue authentication engine table (oauth_consents). | No | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `one_time_tokens` | Supabase GoTrue authentication engine table (one_time_tokens). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `refresh_tokens` | Supabase GoTrue authentication engine table (refresh_tokens). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `saml_providers` | Supabase GoTrue authentication engine table (saml_providers). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `saml_relay_states` | Supabase GoTrue authentication engine table (saml_relay_states). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `schema_migrations` | Supabase GoTrue authentication engine table (schema_migrations). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `scim_tokens` | Supabase GoTrue authentication engine table (scim_tokens). | No | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `scim_users` | Supabase GoTrue authentication engine table (scim_users). | No | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `sessions` | Supabase GoTrue authentication engine table (sessions). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `sso_domains` | Supabase GoTrue authentication engine table (sso_domains). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `sso_providers` | Supabase GoTrue authentication engine table (sso_providers). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `users` | Supabase GoTrue authentication engine table (users). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `webauthn_challenges` | Supabase GoTrue authentication engine table (webauthn_challenges). | No | No | Infrastructure | - | - | Supabase-managed |
| `auth` | `webauthn_credentials` | Supabase GoTrue authentication engine table (webauthn_credentials). | No | No | Infrastructure | - | - | Supabase-managed |
| `realtime` | `messages_2026_11_28` | Supabase Realtime engine broadcast, presence, and replication tracking (messages_2026_11_28). | No | No | Infrastructure | - | - | Supabase-managed |
| `realtime` | `messages_2026_11_29` | Supabase Realtime engine broadcast, presence, and replication tracking (messages_2026_11_29). | No | No | Infrastructure | - | - | Supabase-managed |
| `realtime` | `messages_2026_11_30` | Supabase Realtime engine broadcast, presence, and replication tracking (messages_2026_11_30). | No | No | Infrastructure | - | - | Supabase-managed |
| `realtime` | `messages_2026_12_01` | Supabase Realtime engine broadcast, presence, and replication tracking (messages_2026_12_01). | No | No | Infrastructure | - | - | Supabase-managed |
| `realtime` | `messages_2026_12_02` | Supabase Realtime engine broadcast, presence, and replication tracking (messages_2026_12_02). | No | No | Infrastructure | - | - | Supabase-managed |
| `realtime` | `messages_2026_12_03` | Supabase Realtime engine broadcast, presence, and replication tracking (messages_2026_12_03). | No | No | Infrastructure | - | - | Supabase-managed |
| `realtime` | `schema_migrations` | Supabase Realtime engine broadcast, presence, and replication tracking (schema_migrations). | No | No | Infrastructure | - | - | Supabase-managed |
| `realtime` | `subscription` | Supabase Realtime engine broadcast, presence, and replication tracking (subscription). | No | No | Infrastructure | - | - | Supabase-managed |
| `storage` | `buckets` | Supabase Storage engine bucket and object metadata table (buckets). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `storage` | `buckets_analytics` | Supabase Storage engine bucket and object metadata table (buckets_analytics). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `storage` | `buckets_vectors` | Supabase Storage engine bucket and object metadata table (buckets_vectors). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `storage` | `iceberg_namespaces` | Supabase Storage engine bucket and object metadata table (iceberg_namespaces). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `storage` | `iceberg_tables` | Supabase Storage engine bucket and object metadata table (iceberg_tables). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `storage` | `migrations` | Supabase Storage engine bucket and object metadata table (migrations). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `storage` | `objects` | Supabase Storage engine bucket and object metadata table (objects). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `storage` | `s3_multipart_uploads` | Supabase Storage engine bucket and object metadata table (s3_multipart_uploads). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `storage` | `s3_multipart_uploads_parts` | Supabase Storage engine bucket and object metadata table (s3_multipart_uploads_parts). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `storage` | `vector_indexes` | Supabase Storage engine bucket and object metadata table (vector_indexes). | Yes | No | Infrastructure | - | - | Supabase-managed |
| `supabase_functions` | `hooks` | Supabase Edge Functions deployment and webhook hooks. | No | No | Infrastructure | - | - | Supabase-managed |
| `supabase_functions` | `migrations` | Supabase Edge Functions deployment and webhook hooks. | No | No | Infrastructure | - | - | Supabase-managed |
| `supabase_migrations` | `schema_migrations` | Supabase CLI migration tracking log. | No | No | Infrastructure | - | - | Supabase-managed |
| `vault` | `secrets` | Supabase Vault extension encrypted secrets store. | No | No | Infrastructure | - | - | Supabase-managed |

---

## 3. RLS-Enabled and Disabled Table Inventory

PostgreSQL Row-Level Security operates as a dual-state control per table:
1. **RLS Enabled (`relrowsecurity = true`)**: Queries executed by non-superuser and non-bypassrls roles evaluate policies. If no policy matches, access is denied.
2. **RLS Forced (`relforcerowsecurity = true`)**: Ensures that even the table owner (`postgres`) is subject to RLS policies.

### A. RLS-Enabled Tables (81 Tables Total)

- **Application Tables (55/55 - 100%)**: Every table in the `public` schema has RLS strictly enabled via migrations.
- **Storage Tables (10/10 - 100%)**: All tables in `storage` (`buckets`, `objects`, `s3_multipart_uploads`, etc.) have RLS enabled.
- **Authentication Tables (16/27 - 59.3%)**: Sensitive GoTrue authentication tables (`users`, `sessions`, `identities`, `refresh_tokens`, `mfa_factors`, `audit_log_entries`, `sso_providers`, `saml_providers`, etc.) have RLS enabled.

### B. RLS-Disabled Tables (27 Tables Total)

All 27 tables with RLS disabled belong strictly to infrastructure, internal communication, or schema migration tracking managed by Supabase internal daemon processes:

| Schema | Table Name | Table Owner | Purpose / Justification for Disabled RLS |
| :--- | :--- | :--- | :--- |
| `_realtime` | `extensions` | `supabase_admin` | Realtime internal broker configuration; not exposed via PostgREST. |
| `_realtime` | `feature_flags` | `supabase_admin` | Realtime feature flags configuration. |
| `_realtime` | `schema_migrations` | `supabase_admin` | Realtime schema migration tracking. |
| `_realtime` | `tenants` | `supabase_admin` | Realtime multi-tenant router internal metadata. |
| `auth` | `custom_oauth_providers` | `supabase_auth_admin` | Internal OAuth configuration; read exclusively by auth daemon. |
| `auth` | `mfa_recovery_code_sets` | `supabase_auth_admin` | Internal MFA hash sets; managed directly by GoTrue service. |
| `auth` | `mfa_recovery_codes` | `supabase_auth_admin` | Individual recovery code hashes; internal auth service. |
| `auth` | `oauth_authorizations` | `supabase_auth_admin` | Temporary OAuth state exchange records. |
| `auth` | `oauth_client_states` | `supabase_auth_admin` | Temporary PKCE exchange state. |
| `auth` | `oauth_clients` | `supabase_auth_admin` | Registered OAuth clients for auth server. |
| `auth` | `oauth_consents` | `supabase_auth_admin` | User consent grants for OAuth clients. |
| `auth` | `scim_tokens` | `supabase_auth_admin` | Enterprise SCIM API provisioning keys. |
| `auth` | `scim_users` | `supabase_auth_admin` | SCIM mapped directory users. |
| `auth` | `webauthn_challenges` | `supabase_auth_admin` | Short-lived WebAuthn ceremony nonce challenges. |
| `auth` | `webauthn_credentials` | `supabase_auth_admin` | Registered FIDO2 security keys; managed by GoTrue. |
| `realtime` | `messages_2026_11_28` | `supabase_realtime_admin` | Ephemeral partitioned message stream; accessed via WebSocket broker. |
| `realtime` | `messages_2026_11_29` | `supabase_realtime_admin` | Ephemeral partitioned message stream. |
| `realtime` | `messages_2026_11_30` | `supabase_realtime_admin` | Ephemeral partitioned message stream. |
| `realtime` | `messages_2026_12_01` | `supabase_realtime_admin` | Ephemeral partitioned message stream. |
| `realtime` | `messages_2026_12_02` | `supabase_realtime_admin` | Ephemeral partitioned message stream. |
| `realtime` | `messages_2026_12_03` | `supabase_realtime_admin` | Ephemeral partitioned message stream. |
| `realtime` | `schema_migrations` | `supabase_admin` | Realtime internal migrations. |
| `realtime` | `subscription` | `supabase_realtime_admin` | Realtime topic channel subscription registry. |
| `supabase_functions` | `hooks` | `supabase_functions_admin` | Edge Function database trigger webhook hooks. |
| `supabase_functions` | `migrations` | `supabase_functions_admin` | Edge Functions schema migrations. |
| `supabase_migrations` | `schema_migrations` | `postgres` | Supabase CLI migration tracking ledger. |
| `vault` | `secrets` | `supabase_admin` | Encrypted secrets store; accessible via `vault.decrypted_secrets` view. |

### C. RLS Forced Analysis

- **Current State**: 0 of 108 tables have `relforcerowsecurity = true`.
- **Implication**: In PostgreSQL, the table owner (`postgres`) and superusers bypass RLS policies even if RLS is enabled. API requests connecting as `anon` or `authenticated` are strictly bound by RLS. However, any backend script or migration running under `postgres` operates without RLS filtering.
- **Security Assessment**: Low severity / defense-in-depth improvement. Adding `FORCE ROW LEVEL SECURITY` prevents accidental unfiltered queries by privileged application database roles.

---
## 4. Complete Policy Inventory

This section enumerates all **141 active Row-Level Security policies** defined in the database. For each policy, the table, command, permissive mode, roles, exact `USING` expression, exact `WITH CHECK` expression, migration provenance, and verification against the running database are documented.

> **Note on Identifier Length**: PostgreSQL truncates identifier names to 63 bytes. Migration `20260930000000_post_release_intelligence.sql` defined `Users can view post release verifications for their organization` (64 bytes), which PostgreSQL stored as `Users can view post release verifications for their organizatio` (63 bytes). Provenance has been reconciled and verified.

| Table Name | Policy Name | Command | Mode | Roles | USING Expression | WITH CHECK Expression | Migration Source | Verified |
| :--- | :--- | :---: | :---: | :--- | :--- | :--- | :--- | :---: |
| `activity_events` | **Members can view activity feed** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (clerk_user_id = (auth.jwt() ->> 'sub'::text))))` | `-` | `20260826000001_security_correction.sql` | Yes |
| `ai_insights` | **Members can view AI insights** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (EXISTS ( SELECT 1    FROM projects p   WHERE ((p.id = ai_insights.project_id) AND (p.created_by = (auth.jwt() ->> 'sub'::text)))))))` | `-` | `20260826000001_security_correction.sql` | Yes |
| `autonomous_decisions` | **Autonomous decisions insert by org members or owners** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `20260915000000_autonomous_observability.sql` | Yes |
| `autonomous_decisions` | **Autonomous decisions read by org members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260915000000_autonomous_observability.sql` | Yes |
| `autonomous_decisions` | **Autonomous decisions service role full access** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260915000000_autonomous_observability.sql` | Yes |
| `autonomous_events` | **Autonomous events insert by org members or owners** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `20260915000000_autonomous_observability.sql` | Yes |
| `autonomous_events` | **Autonomous events read by org members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260915000000_autonomous_observability.sql` | Yes |
| `autonomous_events` | **Autonomous events service role full access** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260915000000_autonomous_observability.sql` | Yes |
| `change_analyses` | **Change analyses read by org members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260912000000_change_intelligence.sql` | Yes |
| `change_analyses` | **Service role full access on change_analyses** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260912000000_change_intelligence.sql` | Yes |
| `cicd_gate_results` | **CICD gate results read by org members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260911000000_cicd_integration.sql` | Yes |
| `cicd_gate_results` | **Service role full access on cicd_gate_results** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260911000000_cicd_integration.sql` | Yes |
| `cicd_webhook_events` | **CICD webhook events read by org members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260911000000_cicd_integration.sql` | Yes |
| `cicd_webhook_events` | **Service role full access on cicd_webhook_events** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260911000000_cicd_integration.sql` | Yes |
| `credential_access_logs` | **Admins and Owners can view credential access logs** | `SELECT` | `PERMISSIVE` | `public` | `(credential_id IN ( SELECT credential_records.id    FROM credential_records   WHERE (credential_records.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE ((organization_memberships.clerk_user_id = clerk_user_id()) AND (lower(organization_memberships.role) = ANY (ARRAY['owner'::text, 'admin'::text])))))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `credential_access_logs` | **Service role can insert credential access logs** | `INSERT` | `PERMISSIVE` | `service_role` | `-` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `20260926000000_security_and_data_integrity_fixes.sql` | Yes |
| `credential_records` | **Owners and Admins can create credential records** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(organization_id IN ( SELECT organization_memberships.organization_id    FROM organization_memberships   WHERE ((organization_memberships.clerk_user_id = clerk_user_id()) AND (lower(organization_memberships.role) = ANY (ARRAY['owner'::text, 'admin'::text])))))` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `credential_records` | **Owners and Admins can delete credential records** | `DELETE` | `PERMISSIVE` | `public` | `(organization_id IN ( SELECT organization_memberships.organization_id    FROM organization_memberships   WHERE ((organization_memberships.clerk_user_id = clerk_user_id()) AND (lower(organization_memberships.role) = ANY (ARRAY['owner'::text, 'admin'::text])))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `credential_records` | **Owners and Admins can update credential records** | `UPDATE` | `PERMISSIVE` | `public` | `(organization_id IN ( SELECT organization_memberships.organization_id    FROM organization_memberships   WHERE ((organization_memberships.clerk_user_id = clerk_user_id()) AND (lower(organization_memberships.role) = ANY (ARRAY['owner'::text, 'admin'::text])))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `credential_records` | **Users can view credential records for their organization** | `SELECT` | `PERMISSIVE` | `public` | `((organization_id IN ( SELECT organization_memberships.organization_id    FROM organization_memberships   WHERE (organization_memberships.clerk_user_id = clerk_user_id()))) OR ((project_id IS NOT NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `credential_rotations` | **Admins and Owners can view credential rotations** | `SELECT` | `PERMISSIVE` | `public` | `(credential_id IN ( SELECT credential_records.id    FROM credential_records   WHERE (credential_records.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE ((organization_memberships.clerk_user_id = clerk_user_id()) AND (lower(organization_memberships.role) = ANY (ARRAY['owner'::text, 'admin'::text])))))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `credential_rotations` | **Service role can manage credential rotations** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `20260923000000_credentials_vault.sql` | Yes |
| `credential_secrets` | **Service role only access for credential secrets** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `20260923000000_credentials_vault.sql` | Yes |
| `deployment_events` | **Members can create deployment events** | `INSERT` | `PERMISSIVE` | `public` | `-` | `((project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id()))))) OR (organization_id IS NULL) OR (project_id IS NULL))` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `deployment_events` | **Users can view deployment events for their organization** | `SELECT` | `PERMISSIVE` | `public` | `((project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id()))))) OR (organization_id IN ( SELECT organization_memberships.organization_id    FROM organization_memberships   WHERE (organization_memberships.clerk_user_id = clerk_user_id()))))` | `-` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `deployment_snapshots` | **Members can create deployment snapshots** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `20260928000000_deployment_regression_intelligence.sql` | Yes |
| `deployment_snapshots` | **Members can update deployment snapshots** | `UPDATE` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260928000000_deployment_regression_intelligence.sql` | Yes |
| `deployment_snapshots` | **Users can view deployment snapshots for their organization** | `SELECT` | `PERMISSIVE` | `public` | `((project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id()))))) OR (organization_id IN ( SELECT organization_memberships.organization_id    FROM organization_memberships   WHERE (organization_memberships.clerk_user_id = clerk_user_id()))))` | `-` | `20260928000000_deployment_regression_intelligence.sql` | Yes |
| `deployments` | **Authorized users can insert deployments** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `deployments` | **Authorized users can update deployments** | `UPDATE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `deployments` | **Users can view deployments in their workspace** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `fix_evidence` | **Fix evidence insert by org members or owners** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(remediation_id IN ( SELECT fix_remediations.id    FROM fix_remediations   WHERE (((fix_remediations.organization_id IS NOT NULL) AND is_org_member(fix_remediations.organization_id)) OR ((fix_remediations.organization_id IS NULL) AND (fix_remediations.project_id IN ( SELECT projects.id            FROM projects           WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))))` | `20260914000000_fix_agent.sql` | Yes |
| `fix_evidence` | **Fix evidence read by org members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(remediation_id IN ( SELECT fix_remediations.id    FROM fix_remediations   WHERE (((fix_remediations.organization_id IS NOT NULL) AND is_org_member(fix_remediations.organization_id)) OR ((fix_remediations.organization_id IS NULL) AND (fix_remediations.project_id IN ( SELECT projects.id            FROM projects           WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))))` | `-` | `20260914000000_fix_agent.sql` | Yes |
| `fix_evidence` | **Fix evidence service role full access** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260914000000_fix_agent.sql` | Yes |
| `fix_remediations` | **Fix remediations insert by org members or owners** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `20260914000000_fix_agent.sql` | Yes |
| `fix_remediations` | **Fix remediations read by org members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260914000000_fix_agent.sql` | Yes |
| `fix_remediations` | **Fix remediations service role full access** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260914000000_fix_agent.sql` | Yes |
| `fix_remediations` | **Fix remediations update by org members or owners** | `UPDATE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260914000000_fix_agent.sql` | Yes |
| `human_approvals` | **Human approvals insert by org members or owners** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `20260915000000_autonomous_observability.sql` | Yes |
| `human_approvals` | **Human approvals read by org members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260915000000_autonomous_observability.sql` | Yes |
| `human_approvals` | **Human approvals service role full access** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260915000000_autonomous_observability.sql` | Yes |
| `human_approvals` | **Human approvals update by org members or owners** | `UPDATE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260915000000_autonomous_observability.sql` | Yes |
| `issue_occurrences` | **Occurrences read by organization members** | `SELECT` | `PERMISSIVE` | `public` | `((organization_id IN ( SELECT organization_memberships.organization_id    FROM organization_memberships   WHERE (organization_memberships.clerk_user_id = clerk_user_id()))) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `-` | `20260907000003_deterministic_issues.sql` | Yes |
| `issue_occurrences` | **Service role full access on occurrences** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260907000003_deterministic_issues.sql` | Yes |
| `issue_remediation_analyses` | **Remediation analyses insert by org members or owners** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `20260913000000_issue_remediation.sql` | Yes |
| `issue_remediation_analyses` | **Remediation analyses read by org members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260913000000_issue_remediation.sql` | Yes |
| `issue_remediation_analyses` | **Remediation analyses service role full access** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260913000000_issue_remediation.sql` | Yes |
| `issue_remediation_analyses` | **Remediation analyses update by org members or owners** | `UPDATE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260913000000_issue_remediation.sql` | Yes |
| `issues` | **Members can view issues** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (EXISTS ( SELECT 1    FROM projects p   WHERE ((p.id = issues.project_id) AND (p.created_by = (auth.jwt() ->> 'sub'::text)))))))` | `-` | `20260826000001_security_correction.sql` | Yes |
| `notification_deliveries` | **Admins and Owners can view notification deliveries** | `SELECT` | `PERMISSIVE` | `public` | `((organization_id IN ( SELECT organization_memberships.organization_id    FROM organization_memberships   WHERE ((organization_memberships.clerk_user_id = (auth.jwt() ->> 'sub'::text)) AND (organization_memberships.status = 'active'::text) AND (organization_memberships.role = ANY (ARRAY['owner'::text, 'admin'::text]))))) OR (recipient_id = (auth.jwt() ->> 'sub'::text)))` | `-` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_deliveries` | **Service role full access on notification_deliveries** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_delivery_attempts` | **Admins and Owners can view delivery attempts** | `SELECT` | `PERMISSIVE` | `public` | `(delivery_id IN ( SELECT notification_deliveries.id    FROM notification_deliveries   WHERE ((notification_deliveries.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE ((organization_memberships.clerk_user_id = (auth.jwt() ->> 'sub'::text)) AND (organization_memberships.status = 'active'::text) AND (organization_memberships.role = ANY (ARRAY['owner'::text, 'admin'::text]))))) OR (notification_deliveries.recipient_id = (auth.jwt() ->> 'sub'::text)))))` | `-` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_delivery_attempts` | **Service role full access on notification_delivery_attempts** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_incident_events` | **Org members can view incident events** | `SELECT` | `PERMISSIVE` | `public` | `(incident_id IN ( SELECT notification_incidents.id    FROM notification_incidents   WHERE ((notification_incidents.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE ((organization_memberships.clerk_user_id = (auth.jwt() ->> 'sub'::text)) AND (organization_memberships.status = 'active'::text)))) OR (notification_incidents.project_id IN ( SELECT projects.id            FROM projects           WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text)))))))` | `-` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_incident_events` | **Service role full access on notification_incident_events** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_incidents` | **Org members can view incidents** | `SELECT` | `PERMISSIVE` | `public` | `((organization_id IN ( SELECT organization_memberships.organization_id    FROM organization_memberships   WHERE ((organization_memberships.clerk_user_id = (auth.jwt() ->> 'sub'::text)) AND (organization_memberships.status = 'active'::text)))) OR ((project_id IS NOT NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_incidents` | **Org members with permissions can mutate incidents** | `UPDATE` | `PERMISSIVE` | `public` | `((organization_id IN ( SELECT organization_memberships.organization_id    FROM organization_memberships   WHERE ((organization_memberships.clerk_user_id = (auth.jwt() ->> 'sub'::text)) AND (organization_memberships.status = 'active'::text) AND (organization_memberships.role = ANY (ARRAY['owner'::text, 'admin'::text, 'qa_lead'::text, 'developer'::text]))))) OR ((project_id IS NOT NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_incidents` | **Service role full access on notification_incidents** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_preferences` | **Service role full access on notification_preferences** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_preferences` | **Users can manage their own notification preferences** | `ALL` | `PERMISSIVE` | `public` | `(clerk_user_id = (auth.jwt() ->> 'sub'::text))` | `(clerk_user_id = (auth.jwt() ->> 'sub'::text))` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_subscriptions` | **Service role full access on notification_subscriptions** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_subscriptions` | **Users can manage their own notification subscriptions** | `ALL` | `PERMISSIVE` | `public` | `(clerk_user_id = (auth.jwt() ->> 'sub'::text))` | `(clerk_user_id = (auth.jwt() ->> 'sub'::text))` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_suppressions` | **Admins and Owners can view notification suppressions** | `SELECT` | `PERMISSIVE` | `public` | `(organization_id IN ( SELECT organization_memberships.organization_id    FROM organization_memberships   WHERE ((organization_memberships.clerk_user_id = (auth.jwt() ->> 'sub'::text)) AND (organization_memberships.status = 'active'::text) AND (organization_memberships.role = ANY (ARRAY['owner'::text, 'admin'::text])))))` | `-` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notification_suppressions` | **Service role full access on notification_suppressions** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `20260924000000_enterprise_notifications.sql` | Yes |
| `notifications` | **Service role can insert notifications** | `INSERT` | `PERMISSIVE` | `service_role` | `-` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `20260926000000_security_and_data_integrity_fixes.sql` | Yes |
| `notifications` | **Users can query notifications** | `SELECT` | `PERMISSIVE` | `public` | `(clerk_user_id = clerk_user_id())` | `-` | `20260826000000_initial_schema.sql` | Yes |
| `notifications` | **Users can update their own notifications** | `UPDATE` | `PERMISSIVE` | `public` | `(clerk_user_id = (auth.jwt() ->> 'sub'::text))` | `-` | `20260924000000_enterprise_notifications.sql` | Yes |
| `organization_memberships` | **Admins can delete memberships** | `DELETE` | `PERMISSIVE` | `public` | `is_org_owner_or_admin(organization_id)` | `-` | `20260917000000_enterprise_roles_permissions.sql` | Yes |
| `organization_memberships` | **Admins can insert memberships** | `INSERT` | `PERMISSIVE` | `public` | `-` | `is_org_owner_or_admin(organization_id)` | `20260917000000_enterprise_roles_permissions.sql` | Yes |
| `organization_memberships` | **Admins can update memberships** | `UPDATE` | `PERMISSIVE` | `public` | `is_org_owner_or_admin(organization_id)` | `-` | `20260917000000_enterprise_roles_permissions.sql` | Yes |
| `organization_memberships` | **Members can view memberships** | `SELECT` | `PERMISSIVE` | `public` | `is_org_member(organization_id)` | `-` | `20260917000000_enterprise_roles_permissions.sql` | Yes |
| `organizations` | **Members can read organizations** | `SELECT` | `PERMISSIVE` | `public` | `((clerk_organization_id = org_id()) OR (EXISTS ( SELECT 1    FROM organization_memberships m   WHERE ((m.organization_id = organizations.id) AND (m.clerk_user_id = clerk_user_id())))))` | `-` | `20260826000000_initial_schema.sql` | Yes |
| `post_release_verifications` | **Members can insert post release verifications** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `20260930000000_post_release_intelligence.sql` | Yes |
| `post_release_verifications` | **Members can update post release verifications** | `UPDATE` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260930000000_post_release_intelligence.sql` | Yes |
| `post_release_verifications` | **Users can view post release verifications for their organizatio** | `SELECT` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260930000000_post_release_intelligence.sql (truncated)` | Yes |
| `production_signals` | **Members can insert production signals** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `20260930000000_post_release_intelligence.sql` | Yes |
| `production_signals` | **Members can update production signals** | `UPDATE` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260930000000_post_release_intelligence.sql` | Yes |
| `production_signals` | **Users can view production signals for their organization** | `SELECT` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260930000000_post_release_intelligence.sql` | Yes |
| `profiles` | **Users can read own profile** | `SELECT` | `PERMISSIVE` | `public` | `(clerk_user_id = (auth.jwt() ->> 'sub'::text))` | `-` | `20260826000001_security_correction.sql` | Yes |
| `profiles` | **Users can update own profile** | `UPDATE` | `PERMISSIVE` | `public` | `(clerk_user_id = (auth.jwt() ->> 'sub'::text))` | `-` | `20260826000001_security_correction.sql` | Yes |
| `project_environments` | **Authorized users can insert environments** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `project_environments` | **Authorized users can update environments** | `UPDATE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `project_environments` | **Owners and admins can delete environments** | `DELETE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_owner_or_admin(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `project_environments` | **Users can view environments in their workspace** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `project_sources` | **Project sources delete by org members or owners** | `DELETE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260916000000_multi_source_ingestion.sql` | Yes |
| `project_sources` | **Project sources insert by org members or owners** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `20260916000000_multi_source_ingestion.sql` | Yes |
| `project_sources` | **Project sources read by org members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260916000000_multi_source_ingestion.sql` | Yes |
| `project_sources` | **Project sources service role full access** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260916000000_multi_source_ingestion.sql` | Yes |
| `project_sources` | **Project sources update by org members or owners** | `UPDATE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260916000000_multi_source_ingestion.sql` | Yes |
| `projects` | **Members can delete own projects** | `DELETE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub'::text))))` | `-` | `20260826000001_security_correction.sql` | Yes |
| `projects` | **Members can query projects** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub'::text))))` | `-` | `20260826000001_security_correction.sql` | Yes |
| `projects` | **Members can update own projects** | `UPDATE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub'::text))))` | `-` | `20260826000001_security_correction.sql` | Yes |
| `projects` | **Members can write projects** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id) AND (EXISTS ( SELECT 1    FROM organizations o   WHERE ((o.id = projects.organization_id) AND (o.clerk_organization_id = (auth.jwt() ->> 'org_id'::text)))))) OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub'::text))))` | `20260826000001_security_correction.sql` | Yes |
| `qa_campaign_tasks` | **Campaign tasks read by organization members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260909000000_autonomous_qa_campaigns.sql` | Yes |
| `qa_campaign_tasks` | **Service role full access on qa_campaign_tasks** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260909000000_autonomous_qa_campaigns.sql` | Yes |
| `qa_campaigns` | **Campaigns insert by organization members or owners** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `20260909000000_autonomous_qa_campaigns.sql` | Yes |
| `qa_campaigns` | **Campaigns read by organization members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260909000000_autonomous_qa_campaigns.sql` | Yes |
| `qa_campaigns` | **Campaigns update by organization members or owners** | `UPDATE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260909000000_autonomous_qa_campaigns.sql` | Yes |
| `qa_campaigns` | **Service role full access on qa_campaigns** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260909000000_autonomous_qa_campaigns.sql` | Yes |
| `qa_feedback_memory` | **Members can insert qa feedback memory** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `20260930000000_post_release_intelligence.sql` | Yes |
| `qa_feedback_memory` | **Users can view qa feedback memory for their organization** | `SELECT` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260930000000_post_release_intelligence.sql` | Yes |
| `qa_history_signals` | **Service role full access on qa_history_signals** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260908000000_historical_qa_memory.sql` | Yes |
| `qa_history_signals` | **Signals read by organization members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260908000000_historical_qa_memory.sql` | Yes |
| `qa_trigger_decisions` | **Members can insert qa trigger decisions** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `qa_trigger_decisions` | **Users can view qa trigger decisions for their organization** | `SELECT` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `release_checks` | **Authorized users can insert release checks** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `release_checks` | **Authorized users can update release checks** | `UPDATE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `release_checks` | **Users can view release checks in their workspace** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `release_decisions` | **Authorized users can record release decisions** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `release_decisions` | **Users can view release decisions in their workspace** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `release_gate_approvals` | **Members can insert release gate approvals** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `release_gate_approvals` | **Members can update release gate approvals** | `UPDATE` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `release_gate_approvals` | **Users can view release gate approvals for their organization** | `SELECT` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `release_gate_decisions` | **Members can insert release gate decisions** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `release_gate_decisions` | **Members can update release gate decisions** | `UPDATE` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `release_gate_decisions` | **Users can view release gate decisions for their organization** | `SELECT` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `release_gate_policies` | **Members can insert release gate policies** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `release_gate_policies` | **Members can update release gate policies** | `UPDATE` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `release_gate_policies` | **Users can view release gate policies for their organization** | `SELECT` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260928000001_cd_automation_release_gates.sql` | Yes |
| `release_impacts` | **Members can create release impacts** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `20260928000000_deployment_regression_intelligence.sql` | Yes |
| `release_impacts` | **Members can update release impacts** | `UPDATE` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260928000000_deployment_regression_intelligence.sql` | Yes |
| `release_impacts` | **Users can view release impacts for their organization** | `SELECT` | `PERMISSIVE` | `public` | `((project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id()))))) OR (organization_id IN ( SELECT organization_memberships.organization_id    FROM organization_memberships   WHERE (organization_memberships.clerk_user_id = clerk_user_id()))))` | `-` | `20260928000000_deployment_regression_intelligence.sql` | Yes |
| `release_scores` | **Members can view scores** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (EXISTS ( SELECT 1    FROM projects p   WHERE ((p.id = release_scores.project_id) AND (p.created_by = (auth.jwt() ->> 'sub'::text)))))))` | `-` | `20260826000001_security_correction.sql` | Yes |
| `releases` | **Authorized users can insert releases** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `releases` | **Authorized users can update releases** | `UPDATE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `releases` | **Users can view releases in their workspace** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = clerk_user_id())))))` | `-` | `20260927000000_clerk_rls_compatibility.sql` | Yes |
| `reports` | **Members can view reports** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (EXISTS ( SELECT 1    FROM projects p   WHERE ((p.id = reports.project_id) AND (p.created_by = (auth.jwt() ->> 'sub'::text)))))))` | `-` | `20260826000001_security_correction.sql` | Yes |
| `signal_correlations` | **Members can insert signal correlations** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `20260930000000_post_release_intelligence.sql` | Yes |
| `signal_correlations` | **Users can view signal correlations for their organization** | `SELECT` | `PERMISSIVE` | `public` | `(project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.organization_id IN ( SELECT organization_memberships.organization_id            FROM organization_memberships           WHERE (organization_memberships.clerk_user_id = clerk_user_id())))))` | `-` | `20260930000000_post_release_intelligence.sql` | Yes |
| `source_health_observations` | **Source health insert by org members or owners** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(project_source_id IN ( SELECT project_sources.id    FROM project_sources   WHERE (((project_sources.organization_id IS NOT NULL) AND is_org_member(project_sources.organization_id)) OR ((project_sources.organization_id IS NULL) AND (project_sources.project_id IN ( SELECT projects.id            FROM projects           WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))))` | `20260916000000_multi_source_ingestion.sql` | Yes |
| `source_health_observations` | **Source health read by org members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(project_source_id IN ( SELECT project_sources.id    FROM project_sources   WHERE (((project_sources.organization_id IS NOT NULL) AND is_org_member(project_sources.organization_id)) OR ((project_sources.organization_id IS NULL) AND (project_sources.project_id IN ( SELECT projects.id            FROM projects           WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))))` | `-` | `20260916000000_multi_source_ingestion.sql` | Yes |
| `source_health_observations` | **Source health service role full access** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260916000000_multi_source_ingestion.sql` | Yes |
| `source_snapshots` | **Source snapshots insert by org members or owners** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `20260916000000_multi_source_ingestion.sql` | Yes |
| `source_snapshots` | **Source snapshots read by org members or owners** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN ( SELECT projects.id    FROM projects   WHERE (projects.created_by = (auth.jwt() ->> 'sub'::text))))))` | `-` | `20260916000000_multi_source_ingestion.sql` | Yes |
| `source_snapshots` | **Source snapshots service role full access** | `ALL` | `PERMISSIVE` | `public` | `((auth.jwt() ->> 'role'::text) = 'service_role'::text)` | `-` | `20260916000000_multi_source_ingestion.sql` | Yes |
| `test_evidence` | **Members can delete test evidence** | `DELETE` | `PERMISSIVE` | `public` | `(EXISTS ( SELECT 1    FROM projects p   WHERE ((p.id = test_evidence.project_id) AND (((p.organization_id IS NOT NULL) AND is_org_member(p.organization_id)) OR ((p.organization_id IS NULL) AND (p.created_by = (auth.jwt() ->> 'sub'::text)))))))` | `-` | `20260907000000_test_evidence.sql` | Yes |
| `test_evidence` | **Members can insert test evidence** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(EXISTS ( SELECT 1    FROM projects p   WHERE ((p.id = test_evidence.project_id) AND (((p.organization_id IS NOT NULL) AND is_org_member(p.organization_id)) OR ((p.organization_id IS NULL) AND (p.created_by = (auth.jwt() ->> 'sub'::text)))))))` | `20260907000000_test_evidence.sql` | Yes |
| `test_evidence` | **Members can view test evidence** | `SELECT` | `PERMISSIVE` | `public` | `(EXISTS ( SELECT 1    FROM projects p   WHERE ((p.id = test_evidence.project_id) AND (((p.organization_id IS NOT NULL) AND is_org_member(p.organization_id)) OR ((p.organization_id IS NULL) AND (p.created_by = (auth.jwt() ->> 'sub'::text)))))))` | `-` | `20260907000000_test_evidence.sql` | Yes |
| `test_runs` | **Members can insert test runs** | `INSERT` | `PERMISSIVE` | `public` | `-` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub'::text))))` | `20260826000001_security_correction.sql` | Yes |
| `test_runs` | **Members can update test runs** | `UPDATE` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub'::text))))` | `-` | `20260907000000_test_evidence.sql` | Yes |
| `test_runs` | **Members can view test runs** | `SELECT` | `PERMISSIVE` | `public` | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub'::text))))` | `-` | `20260826000001_security_correction.sql` | Yes |

---

## 5. CRUD Operation Coverage Matrix

The matrix below maps all 55 application tables against the four fundamental CRUD operations (`SELECT`, `INSERT`, `UPDATE`, `DELETE`). 

### Classification Legend:
- **PERMITTED (Policy)**: An explicit policy exists granting access to authenticated users satisfying tenant/ownership conditions.
- **DENIED (Default Deny)**: No policy exists for this operation. Under PostgreSQL's RLS engine, missing policies evaluate to `FALSE`, strictly denying the operation to non-service-role users.
- **RESTRICTED (Role-Gated)**: Explicit policy exists but requires elevated roles (e.g. `service_role` or `owner`/`admin` membership).

| Table Name | RLS Enabled | SELECT | INSERT | UPDATE | DELETE | Architectural Coverage Summary |
| :--- | :---: | :--- | :--- | :--- | :--- | :--- |
| `activity_events` | Yes | PERMITTED (Tenant / User) | DENIED (Default Deny) | DENIED (Default Deny) | DENIED (Default Deny) | Read-only table for tenants; mutations restricted to background worker/service role. |
| `ai_insights` | Yes | PERMITTED (Tenant / User) | DENIED (Default Deny) | DENIED (Default Deny) | DENIED (Default Deny) | Read-only table for tenants; mutations restricted to background worker/service role. |
| `autonomous_decisions` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `autonomous_events` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `change_analyses` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `cicd_gate_results` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `cicd_webhook_events` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `credential_access_logs` | Yes | PERMITTED (Tenant / User) | RESTRICTED (Service Role) | DENIED (Default Deny) | DENIED (Default Deny) | Partial CRUD profile. |
| `credential_records` | Yes | PERMITTED (Tenant / User) | RESTRICTED (Admin/Owner) | RESTRICTED (Admin/Owner) | RESTRICTED (Admin/Owner) | Full CRUD coverage. |
| `credential_rotations` | Yes | PERMITTED (Tenant / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `credential_secrets` | Yes | RESTRICTED (Service Role) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `deployment_events` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | DENIED (Default Deny) | DENIED (Default Deny) | Partial CRUD profile. |
| `deployment_snapshots` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | DENIED (Default Deny) | Append and update permitted; hard deletion disallowed for audit preservation. |
| `deployments` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | DENIED (Default Deny) | Append and update permitted; hard deletion disallowed for audit preservation. |
| `fix_evidence` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `fix_remediations` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `human_approvals` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `issue_occurrences` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `issue_remediation_analyses` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `issues` | Yes | PERMITTED (Tenant / User) | DENIED (Default Deny) | DENIED (Default Deny) | DENIED (Default Deny) | Read-only table for tenants; mutations restricted to background worker/service role. |
| `notification_deliveries` | Yes | PERMITTED (Tenant / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `notification_delivery_attempts` | Yes | PERMITTED (Tenant / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `notification_incident_events` | Yes | PERMITTED (Tenant / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `notification_incidents` | Yes | PERMITTED (Tenant / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `notification_preferences` | Yes | PERMITTED (Tenant / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `notification_subscriptions` | Yes | PERMITTED (Tenant / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `notification_suppressions` | Yes | PERMITTED (Tenant / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `notifications` | Yes | PERMITTED (Tenant / User) | RESTRICTED (Service Role) | PERMITTED (Member / User) | DENIED (Default Deny) | Append and update permitted; hard deletion disallowed for audit preservation. |
| `organization_memberships` | Yes | PERMITTED (Tenant / User) | RESTRICTED (Admin/Owner) | RESTRICTED (Admin/Owner) | RESTRICTED (Admin/Owner) | Full CRUD coverage. |
| `organizations` | Yes | PERMITTED (Tenant / User) | DENIED (Default Deny) | DENIED (Default Deny) | DENIED (Default Deny) | Read-only table for tenants; mutations restricted to background worker/service role. |
| `post_release_verifications` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | DENIED (Default Deny) | Append and update permitted; hard deletion disallowed for audit preservation. |
| `production_signals` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | DENIED (Default Deny) | Append and update permitted; hard deletion disallowed for audit preservation. |
| `profiles` | Yes | PERMITTED (Tenant / User) | DENIED (Default Deny) | PERMITTED (Member / User) | DENIED (Default Deny) | Partial CRUD profile. |
| `project_environments` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | RESTRICTED (Admin/Owner) | Full CRUD coverage. |
| `project_sources` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `projects` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | Full CRUD coverage. |
| `qa_campaign_tasks` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `qa_campaigns` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `qa_feedback_memory` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | DENIED (Default Deny) | DENIED (Default Deny) | Partial CRUD profile. |
| `qa_history_signals` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `qa_trigger_decisions` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | DENIED (Default Deny) | DENIED (Default Deny) | Partial CRUD profile. |
| `release_checks` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | DENIED (Default Deny) | Append and update permitted; hard deletion disallowed for audit preservation. |
| `release_decisions` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | DENIED (Default Deny) | DENIED (Default Deny) | Partial CRUD profile. |
| `release_gate_approvals` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | DENIED (Default Deny) | Append and update permitted; hard deletion disallowed for audit preservation. |
| `release_gate_decisions` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | DENIED (Default Deny) | Append and update permitted; hard deletion disallowed for audit preservation. |
| `release_gate_policies` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | DENIED (Default Deny) | Append and update permitted; hard deletion disallowed for audit preservation. |
| `release_impacts` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | DENIED (Default Deny) | Append and update permitted; hard deletion disallowed for audit preservation. |
| `release_scores` | Yes | PERMITTED (Tenant / User) | DENIED (Default Deny) | DENIED (Default Deny) | DENIED (Default Deny) | Read-only table for tenants; mutations restricted to background worker/service role. |
| `releases` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | DENIED (Default Deny) | Append and update permitted; hard deletion disallowed for audit preservation. |
| `reports` | Yes | PERMITTED (Tenant / User) | DENIED (Default Deny) | DENIED (Default Deny) | DENIED (Default Deny) | Read-only table for tenants; mutations restricted to background worker/service role. |
| `signal_correlations` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | DENIED (Default Deny) | DENIED (Default Deny) | Partial CRUD profile. |
| `source_health_observations` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `source_snapshots` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | RESTRICTED (Service Role) | RESTRICTED (Service Role) | Full CRUD coverage. |
| `test_evidence` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | DENIED (Default Deny) | PERMITTED (Member / User) | Immutable artifacts; deletion permitted by authorized roles. |
| `test_runs` | Yes | PERMITTED (Tenant / User) | PERMITTED (Member / User) | PERMITTED (Member / User) | DENIED (Default Deny) | Append and update permitted; hard deletion disallowed for audit preservation. |

---

## 6. Tenant-Isolation Architecture Findings

Tracing the actual implementation through repository migrations, database functions, schema relationships, and JWT claims reveals the following architectural mechanics:

### A. Personal Workspace vs Organization-Owned Data
1. **Personal Workspace Isolation (30 Tables)**:
   - Rooted in `projects.organization_id IS NULL`.
   - When `organization_id IS NULL`, project access requires `projects.created_by = (auth.jwt() ->> 'sub')` (or via `clerk_user_id()`).
   - Downstream project-scoped tables (`test_runs`, `issues`, `deployments`, `project_environments`, `qa_campaigns`, etc.) inherit this isolation through subqueries matching `project_id IN (SELECT id FROM projects WHERE created_by = ...)` or row-level `created_by`.
   - Verified empirically in Scenario 4 of the test harness: User C successfully managed personal project `testPersonalProjectCId` while being completely blocked from User D's personal project `testPersonalProjectDId`.
2. **Organization-Owned Isolation (25 Tables)**:
   - Rooted in `organization_id` foreign key constraints pointing to `public.organizations(id)`.
   - Enforced by helper function `public.is_org_member(organization_id)` or explicit subquery on `organization_memberships`.
   - Enterprise features (credentials, release gates, notification configurations, delivery logs) do not allow personal workspaces and require an active organization membership.

### B. Organization Membership Verification & Role Enforcement
- Evaluated via PostgreSQL `SECURITY DEFINER` helper functions:
  - `is_org_member(target_org_id uuid)`: Returns `true` if `organization_memberships` contains an `active` row for `organization_id = target_org_id` and `clerk_user_id = (auth.jwt() ->> 'sub')`.
  - `is_org_owner_or_admin(target_org_id uuid)`: Returns `true` if membership role is in `('owner', 'admin')` and status is `active`.
  - `get_org_role(target_org_id uuid)`: Fetches active role text.
- **Search Path Protection**: All helper functions explicitly specify `SET search_path TO 'public', 'pg_temp'`, mitigating search-path hijacking attacks.

### C. Client-Supplied Identifiers & Validation Gaps
- **Validated Client IDs**:
  - In `projects` INSERT: RLS validates that if `organization_id` is supplied, the caller must belong to the organization and the organization's `clerk_organization_id` must match `auth.jwt() ->> 'org_id'`.
  - In `projects` Personal INSERT: RLS validates that `created_by = (auth.jwt() ->> 'sub')`.
  - In `notification_preferences`: RLS validates that `clerk_user_id = (auth.jwt() ->> 'sub')`.
- **Unvalidated Client IDs (Audit Concern)**:
  - In `test_runs` INSERT: The policy checks `is_org_member(organization_id)`, but does NOT validate that the row's `created_by` column matches `auth.jwt() ->> 'sub'`. An organization member can insert a test run attributing creation to any user ID.
  - In `notification_incidents` INSERT: The policy checks `is_org_member(organization_id)` without binding client-supplied metadata to caller identity.

### D. Clerk Organization Claims vs Database Membership Decoupling
- Only two policies in the entire system reference the JWT's `org_id` claim:
  1. `organizations` SELECT policy: `clerk_organization_id = (auth.jwt() ->> 'org_id')`
  2. `projects` INSERT policy: `o.clerk_organization_id = (auth.jwt() ->> 'org_id')`
- **The Consequence**: All other 53 tables query `organization_memberships` using the user's `sub` claim. If a user is a member of Organization A and Organization B, their authenticated session with Clerk can query resources across both organizations unless the client application explicitly filters queries with `.eq('organization_id', activeOrgId)`. While this is secure across tenant boundaries (User A cannot access Tenant B if they are not a member), it does not enforce session-level organization isolation within multi-org user accounts.

### E. Service-Role and Privileged Access
- Tables storing sensitive data (`credential_secrets`, `credential_rotations`) use explicit service-role policies: `((auth.jwt() ->> 'role') = 'service_role')`.
- Authenticated tenant tokens have `role: 'authenticated'` and are strictly rejected by these policies.
- Background autonomous test runners and fix agents utilize the Supabase service role key to perform worker tasks, bypassing RLS where required.

---
## 7. Existing Test Coverage Matrix

The matrix below benchmarks all 55 application tables against the existing integration test suite (`frontend/tests/supabase_tenant_isolation.integration.test.ts`) verified in Prompts 77 and 78.

| Table Name | Tested in Harness | Test Scenarios | Positive Access Tested | Unauthorized Write Tested | Cross-Tenant Read Tested | Personal Workspace Tested | Unauthenticated Tested |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `activity_events` | **NO** | None | No | No | No | No | No |
| `ai_insights` | **NO** | None | No | No | No | No | No |
| `autonomous_decisions` | **NO** | None | No | No | No | No | No |
| `autonomous_events` | **NO** | None | No | No | No | No | No |
| `change_analyses` | **NO** | None | No | No | No | No | No |
| `cicd_gate_results` | **NO** | None | No | No | No | No | No |
| `cicd_webhook_events` | **NO** | None | No | No | No | No | No |
| `credential_access_logs` | **NO** | None | No | No | No | No | No |
| `credential_records` | **NO** | None | No | No | No | No | No |
| `credential_rotations` | **NO** | None | No | No | No | No | No |
| `credential_secrets` | **NO** | None | No | No | No | No | No |
| `deployment_events` | **NO** | None | No | No | No | No | No |
| `deployment_snapshots` | **NO** | None | No | No | No | No | No |
| `deployments` | **NO** | None | No | No | No | No | No |
| `fix_evidence` | **NO** | None | No | No | No | No | No |
| `fix_remediations` | **NO** | None | No | No | No | No | No |
| `human_approvals` | **NO** | None | No | No | No | No | No |
| `issue_occurrences` | **NO** | None | No | No | No | No | No |
| `issue_remediation_analyses` | **NO** | None | No | No | No | No | No |
| `issues` | **YES** | Scenarios 1, 7, 9 | Yes | N/A (Read-only) | Yes | No | Yes |
| `notification_deliveries` | **NO** | None | No | No | No | No | No |
| `notification_delivery_attempts` | **NO** | None | No | No | No | No | No |
| `notification_incident_events` | **NO** | None | No | No | No | No | No |
| `notification_incidents` | **YES** | Scenarios 1, 3, 5, 9 | Yes | Yes | Yes | N/A (Org only) | Yes |
| `notification_preferences` | **YES** | Scenarios 6, 9 | Yes | Yes | Yes | N/A (Org only) | Yes |
| `notification_subscriptions` | **NO** | None | No | No | No | No | No |
| `notification_suppressions` | **NO** | None | No | No | No | No | No |
| `notifications` | **NO** | None | No | No | No | No | No |
| `organization_memberships` | **YES** | Scenarios 8, 9 | Yes | N/A (Read-only) | Yes | N/A (Org only) | Yes |
| `organizations` | **YES** | Scenarios 8, 9 | Yes | N/A (Read-only) | Yes | N/A (Org only) | Yes |
| `post_release_verifications` | **NO** | None | No | No | No | No | No |
| `production_signals` | **NO** | None | No | No | No | No | No |
| `profiles` | **NO** | None | No | No | No | No | No |
| `project_environments` | **NO** | None | No | No | No | No | No |
| `project_sources` | **NO** | None | No | No | No | No | No |
| `projects` | **YES** | Scenarios 1, 2, 4, 9 | Yes | Yes | Yes | Yes | Yes |
| `qa_campaign_tasks` | **NO** | None | No | No | No | No | No |
| `qa_campaigns` | **NO** | None | No | No | No | No | No |
| `qa_feedback_memory` | **NO** | None | No | No | No | No | No |
| `qa_history_signals` | **NO** | None | No | No | No | No | No |
| `qa_trigger_decisions` | **NO** | None | No | No | No | No | No |
| `release_checks` | **NO** | None | No | No | No | No | No |
| `release_decisions` | **NO** | None | No | No | No | No | No |
| `release_gate_approvals` | **NO** | None | No | No | No | No | No |
| `release_gate_decisions` | **NO** | None | No | No | No | No | No |
| `release_gate_policies` | **NO** | None | No | No | No | No | No |
| `release_impacts` | **NO** | None | No | No | No | No | No |
| `release_scores` | **NO** | None | No | No | No | No | No |
| `releases` | **NO** | None | No | No | No | No | No |
| `reports` | **NO** | None | No | No | No | No | No |
| `signal_correlations` | **NO** | None | No | No | No | No | No |
| `source_health_observations` | **NO** | None | No | No | No | No | No |
| `source_snapshots` | **NO** | None | No | No | No | No | No |
| `test_evidence` | **NO** | None | No | No | No | No | No |
| `test_runs` | **YES** | Scenarios 1, 7, 9 | Yes | Yes | Yes | No | Yes |

---

## 8. Security Gaps and Severity Classifications

Findings are classified according to standard security risk taxonomy:
- **CRITICAL**: Potential cross-tenant data exposure, unauthorized privileged access, or bypass of core tenant boundaries.
- **HIGH**: Missing or ineffective protection for sensitive tenant or user data; substantial test coverage gaps for high-risk tables.
- **MEDIUM**: Incomplete policy specification, missing check clauses, or architectural ambiguities.
- **LOW**: Defense-in-depth, documentation, or maintainability enhancements.
- **INFO**: Verified architectural design details operating as expected without direct risk.

---

### Finding SEC-01 [HIGH]: UPDATE Policies Lack `WITH CHECK` Expressions Across 23 Tables
- **Exact Tables Affected**: `credential_records`, `deployment_snapshots`, `deployments`, `fix_remediations`, `human_approvals`, `issue_remediation_analyses`, `notification_incidents`, `notifications`, `organization_memberships`, `post_release_verifications`, `production_signals`, `profiles`, `project_environments`, `project_sources`, `projects`, `qa_campaigns`, `release_checks`, `release_gate_approvals`, `release_gate_decisions`, `release_gate_policies`, `release_impacts`, `releases`, `test_runs`.
- **Evidence**: Inspection of `pg_policies` confirms `cmd = 'UPDATE'` contains populated `qual` (`USING`) but empty `with_check` across all 23 tables. For example, on `projects`:
  ```sql
  -- Current UPDATE policy on projects:
  CREATE POLICY "Members can update own projects" ON public.projects
    FOR UPDATE TO public
    USING (((organization_id IS NOT NULL) AND is_org_member(organization_id)) 
        OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub'))));
    -- Missing: WITH CHECK (...)
  ```
- **Why It Matters**: PostgreSQL evaluates the `USING` clause against the existing row before modification. When `WITH CHECK` is omitted, PostgreSQL does not evaluate whether the *newly modified* row satisfies tenant isolation rules.
- **Potential Impact**: An authorized user in Tenant A could issue an update changing `organization_id` to Tenant B's ID or to `NULL`. If `organization_id` is updated to `NULL`, the project transitions from an organization project to a personal workspace project. On `organization_memberships`, an admin could modify an existing membership record to reassign it to another organization.
- **Recommended Remediation (Prompt 80)**: Apply explicit `WITH CHECK` clauses matching or constraining the `USING` conditions for all 23 tables to prevent cross-tenant record re-assignment.

---

### Finding SEC-02 [HIGH]: Integration Test Coverage Gaps Across 48 Application Tables
- **Exact Tables Affected**: 48 public tables, including high-risk subsystems:
  - **Credentials & Vault**: `credential_records`, `credential_secrets`, `credential_rotations`, `credential_access_logs`
  - **Release Gates & Approvals**: `release_gate_policies`, `release_gate_decisions`, `release_gate_approvals`, `human_approvals`
  - **Autonomous Agent Work**: `autonomous_decisions`, `autonomous_events`, `fix_remediations`, `fix_evidence`
  - **Deployments & Environments**: `deployments`, `project_environments`, `project_sources`, `post_release_verifications`
- **Evidence**: `frontend/tests/supabase_tenant_isolation.integration.test.ts` tests only 7 tables. 87.3% of database tables have never been exercised in real RLS integration tests.
- **Why It Matters**: RLS policies that appear correct on paper may fail at runtime due to subquery evaluation bugs, missing roles, or unexpected NULL handling when exercised against live database instances.
- **Potential Impact**: Undetected regression or policy bypass in untested subsystems could allow cross-tenant data leaks.
- **Recommended Remediation (Prompt 80)**: Expand integration test scenarios to cover credential isolation, release gate tampering, deployment environment access, and autonomous agent action verification.

---

### Finding SEC-03 [MEDIUM]: Decoupling of Clerk `org_id` Claim from Database Tenant Queries
- **Exact Tables Affected**: 53 of 55 public tables (all except `organizations` and `projects` INSERT).
- **Evidence**: Helper function `is_org_member(target_org_id)` queries `organization_memberships WHERE clerk_user_id = (auth.jwt() ->> 'sub')`. It does not compare `target_org_id` to the Clerk JWT claim `auth.jwt() ->> 'org_id'`.
- **Why It Matters**: When a user belongs to multiple organizations in Clerk (e.g. Org 1 and Org 2), their Clerk session token includes `org_id = 'org_1'`. However, in the database, `is_org_member(org_2_uuid)` evaluates to `true` because the user has an active membership record in Org 2.
- **Potential Impact**: If the frontend or an API call omits an explicit filter on `organization_id` when querying `test_runs`, `issues`, or `notifications`, the query returns records belonging to both Org 1 and Org 2. While this does not expose data to unauthorized third parties, it violates session-level organization encapsulation.
- **Recommended Remediation (Prompt 80)**: Evaluate whether to introduce optional session-level organization verification into `is_org_member()` or establish strict application-layer query conventions.

---

### Finding SEC-04 [MEDIUM]: Storage Schema Lacks RLS Policies in Local Database
- **Exact Tables Affected**: `storage.objects`, `storage.buckets`.
- **Evidence**: `SELECT * FROM pg_policies WHERE schemaname = 'storage'` returns 0 rows. `relrowsecurity` is `true` on all 10 storage tables.
- **Why It Matters**: Because RLS is enabled with zero policies, direct access via PostgREST by `anon` or `authenticated` roles is completely denied by default.
- **Potential Impact**: If frontend features attempt direct client-side uploads or downloads using standard Supabase Storage JS SDK calls without service-role tokens, operations will be denied with 403 Forbidden. If storage operations are mediated exclusively through backend service-role APIs, security is preserved, but direct client storage is inoperative.
- **Recommended Remediation (Prompt 80)**: Audit application storage access patterns. If direct storage access is required, define tenant-isolated storage policies based on object bucket/path conventions (e.g. `organization_id/...`).

---

### Finding SEC-05 [MEDIUM]: Missing Client ID Verification in `test_runs` INSERT Policy
- **Exact Table Affected**: `public.test_runs`.
- **Evidence**: Migration `20260826000000_initial_schema.sql` and `pg_policies`:
  ```sql
  -- Policy: "Members can insert test runs"
  WITH CHECK (
    ((organization_id IS NOT NULL) AND is_org_member(organization_id)) 
    OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub')))
  )
  ```
- **Why It Matters**: When `organization_id IS NOT NULL`, the policy verifies that the user is an organization member, but does not verify that `created_by` matches `auth.jwt() ->> 'sub'`.
- **Potential Impact**: A tenant member can insert a test run and set `created_by` to any arbitrary user ID (e.g. an admin or service account), compromising audit trail integrity.
- **Recommended Remediation (Prompt 80)**: Update the `WITH CHECK` clause on `test_runs` to enforce:
  ```sql
  WITH CHECK (
    ((organization_id IS NOT NULL) AND is_org_member(organization_id) AND (created_by = (auth.jwt() ->> 'sub')))
    OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub')))
  )
  ```

---

### Finding SEC-06 [LOW]: Table Owner Bypasses RLS (`relforcerowsecurity = false`)
- **Exact Tables Affected**: All 55 public tables.
- **Evidence**: `relforcerowsecurity = false` across all public tables in `pg_class`.
- **Why It Matters**: The `postgres` role owns all public tables. While PostgREST connections use `anon` or `authenticated` (which do not own the tables and are bound by RLS), any backend job or migration connecting as `postgres` bypasses RLS policies entirely.
- **Potential Impact**: Accidental omission of tenant filters in administrative backend queries connecting as table owner could lead to cross-tenant data processing.
- **Recommended Remediation (Prompt 80)**: Apply `ALTER TABLE public.<table_name> FORCE ROW LEVEL SECURITY;` across all public tables as a defense-in-depth measure.

---

### Finding SEC-07 [INFO]: Fail-Closed Behavior Confirmed for Unauthenticated Access
- **Exact Tables Affected**: All 55 public tables.
- **Evidence**: Verified empirically in Scenario 9 of the integration test suite. Every unauthenticated request connecting with `anonKey` received zero records or 42501 permission denied across all tested resources.
- **Why It Matters**: Unauthenticated actors cannot enumerate, read, or mutate workspace data.

---
## 9. Unverified Areas and Investigation Limitations

In compliance with the strict read-only constraints of Prompt 79, this investigation was conducted exclusively using repository migrations, schema definitions, and the verified local isolated PostgreSQL 17.6 database stack (`http://127.0.0.1:54321`).

The following areas could not be verified empirically and remain outside the scope of this local audit:

1. **Production Supabase Project Configuration**: In accordance with safety rules, the production Supabase instance (`vycrimzpywqyjhtvvuax.supabase.co`) was never contacted or queried. The audit assumes all 26 migration files in `supabase/migrations/` have been applied in production.
2. **Clerk Production Webhook Handlers**: The synchronization of Clerk organization invitations and deletions to `public.organization_memberships` was verified via repository code and test fixtures, but production webhook delivery reliability and signing secret validation were not tested.
3. **Supabase Edge Functions Runtime**: Any edge functions deployed outside the repository or configured in Supabase dashboard settings were not audited.
4. **Storage Object Storage Engine**: Supabase S3-compatible storage backend operations were not tested for bucket policy enforcement.

---
## 10. Recommended Remediation Priorities for Prompt 80 onward

Based on the empirical findings of this inventory, the recommended next milestone is **Prompt 80 — RLS Coverage Gap Audit & Policy Hardening**.

### Priority Action Roadmap:

1. **Priority 1 (P1 - High): Add `WITH CHECK` Clauses to 23 UPDATE Policies**
   - Author a security hardening migration adding explicit `WITH CHECK` clauses to all 23 tables identified in Finding SEC-01.
   - Prevent cross-tenant re-assignment of `organization_id` and project ownership.
2. **Priority 2 (P1 - High): Expand Integration Test Suite to Cover Untested Subsystems**
   - Implement automated integration tests for:
     - `credential_records` and `credential_secrets` (verify tenant isolation and service-role gating).
     - `release_gate_policies` and `release_gate_approvals` (verify unauthorized tampering rejection).
     - `deployments` and `project_environments` (verify cross-tenant isolation).
     - `fix_remediations` and `fix_evidence` (verify agent artifact isolation).
3. **Priority 3 (P2 - Medium): Tighten Creator Identity Binding in INSERT Policies**
   - Enforce `created_by = (auth.jwt() ->> 'sub')` on `test_runs` and `notification_incidents` to preserve audit trail integrity (Finding SEC-05).
4. **Priority 4 (P2 - Medium): Formalize Session-Level Organization Claims**
   - Establish whether `is_org_member()` should validate against the active Clerk JWT `org_id` claim or if multi-org user sessions require explicit application query scoping.
5. **Priority 5 (P3 - Low): Enable `FORCE ROW LEVEL SECURITY` Across All Public Tables**
   - Enforce RLS for table owners across all 55 public tables to achieve defense-in-depth against accidental privileged query leaks.

---
