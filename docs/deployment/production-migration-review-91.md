# Prompt 91 Phase A — Production Supabase Migration Review & Deployment Plan

**Date:** 2026-12-17  
**Baseline Commit:** `4895316668de6022f944b2ae745488d627bf1a8b` (`main`)  
**Target Production Project Ref (Do Not Mutate Unreviewed):** `vycrimzpywqyjhtvvuax`  
**Local Verified Stack:** PostgreSQL `17.6` (`supabase_db_sculra`, container image `public.ecr.aws/supabase/postgres:17.6.1.165`)  
**Audit Boundary:** Zero connections, queries, or migrations were executed against production Supabase. All schema/catalog checks below reflect direct inspection of `supabase/migrations/*.sql` (31 files) and the isolated local PostgreSQL 17.6 catalog.

---

## 1. Executive Summary & Provenance Warning

1. **Migration Count:** The repository contains **31 sequential SQL migrations** from `20260826000000_initial_schema.sql` through `20261216000000_webhook_idempotency_and_signal_dedup_scoping.sql` (`9,276` total SQL lines).
2. **Stale Production Documentation Drift:** Legacy operational docs ([docs/worker-deployment.md](../worker-deployment.md#L294)) record only **21 applied migrations** on `vycrimzpywqyjhtvvuax`. If production is at migration `21` (`20260924000000`), it is missing **10 security, compatibility, schema, and least-privilege hardening migrations** (`22`–`31`), including:
   - `22` (`20260926000000`): `service_role` RLS restriction on `credential_access_logs` / `notifications` and `search_path` hardening on worker RPCs.
   - `23` (`20260927000000`): Clerk `clerk_user_id()` compatibility replacing broken `auth.uid()::text` (`22P02` UUID cast errors).
   - `27`–`30` (`20261130000000`–`20261202000002`): Prompts 81–86 RLS tenant-boundary fixes, `private` schema RPC isolation, worker queue RPC `42501` authorization lockdown, and least-privilege `REVOKE` table/function/default ACL hardening.
   - `31` (`20261216000000`): Durable `public.clerk_webhook_events` idempotency ledger and project-scoped `idx_production_signals_project_provider_id` index required by Prompt 90 application code.
3. **Production Verification Gate:** Because production migration history cannot be assumed to match docs or local state, operators **must execute the read-only discovery queries in Section 5** against `vycrimzpywqyjhtvvuax` before running `supabase db push` or applying any DDL.
4. **Lock & Index Check:** None of the 31 files use `CREATE INDEX CONCURRENTLY`. Several migrations execute `ALTER TABLE`, `CREATE TABLE`, `CREATE INDEX`, `DROP POLICY` / `CREATE POLICY`, and `REVOKE ... ON ALL TABLES IN SCHEMA public`. Running migrations `22`–`31` during a controlled worker-drained maintenance window prevents metadata/table lock contention (`AccessExclusiveLock` / `ShareLock`) with live web requests and background queue polling.

---

## 2. Complete 31-Migration Inventory

> **Schema Totals Locally After All 31 Migrations (`supabase_db_sculra`):** `56` RLS-enabled tables in `public`, `0` unprotected tables in `public`, `142` active RLS policies, `10` functions in `public` + `2` `SECURITY DEFINER` helpers in `private`, `0` rows in `storage.buckets`, `0` Storage RLS policies.

| # | Migration Timestamp & File | Purpose & Key Objects Affected | Reversibility | Dependencies | Data-Loss / Locking Risk | RLS / Privileges / `SECURITY DEFINER` Impact | Tx Safe? |
|---|---|---|---|---|---|---|---|
| 1 | `20260826000000_initial_schema.sql` (`414` lines) | Creates core JWT helpers (`public.org_id()`, `public.clerk_user_id()`), `set_updated_at()` trigger fn, and 11 core tables (`profiles`, `organizations`, `organization_memberships`, `projects`, `test_runs`, `issues`, `reports`, `release_scores`, `ai_insights`, `notifications`, `activity_events`), 13 indexes, 7 update triggers, and baseline RLS policies. | Reversible only via destructive `DROP` (destroys all core data); treat as **forward-only**. | PostgreSQL built-in `gen_random_uuid()` / Supabase JWT `auth.jwt()`. | Low on greenfield DB (`CREATE TABLE IF NOT EXISTS`). | Enables RLS on all 11 tables; early `projects` / `profiles` / `test_runs` policies are later replaced in #2 and #27–#30. | Yes (no explicit `BEGIN/COMMIT`; CLI wraps). |
| 2 | `20260826000001_security_correction.sql` (`184` lines) | Introduces `public.is_org_member(uuid)` (`SECURITY DEFINER`) and replaces overly broad #1 RLS policies on `profiles`, `organization_memberships`, `projects`, `test_runs`, `issues`, `reports`, `release_scores`, `ai_insights`, `activity_events`. | Reversible conceptually by restoring #1 policies (unsafe). **Forward-only.** | Depends on #1 tables & `auth.jwt()`. | Brief `AccessExclusiveLock` on policy drops/creates; zero data mutation. | Adds `SECURITY DEFINER` `is_org_member(uuid)`, revokes from `PUBLIC`, grants to `authenticated`; tightens core table policies. | Yes. |
| 3 | `20260907000000_test_evidence.sql` (`85` lines) | Creates `public.test_evidence`, 3 indexes, RLS policies (`SELECT`, `INSERT`, `DELETE`), and adds `Members can update test runs` UPDATE policy on `test_runs`. | Forward-only (`test_evidence` data table). | Depends on #1 (`projects`, `test_runs`), #2 (`is_org_member`). | Brief DDL lock on `test_runs` policy creation + new table creation. | Enables RLS on `test_evidence`; adds UPDATE policy on `test_runs` (later hardened in #27 and #30). | Yes. |
| 4 | `20260907000001_application_discovery.sql` (`20` lines) | Expands `test_evidence_type_check` constraint on `public.test_evidence` for discovery types. | Forward-only unless verifying no rows use added enum values before shrinking constraint. | Depends on #3 (`test_evidence`). | `ALTER TABLE ... DROP/ADD CONSTRAINT` acquires brief `AccessExclusiveLock` and validates existing rows. | None. | Yes. |
| 5 | `20260907000002_user_journeys.sql` (`24` lines) | Expands `test_evidence_type_check` constraint on `public.test_evidence` for user journey capture types. | Forward-only (same constraint validation caveat as #4). | Depends on #3/#4 (`test_evidence`). | Brief `AccessExclusiveLock` validating `test_evidence_type_check`. | None. | Yes. |
| 6 | `20260907000003_deterministic_issues.sql` (`60` lines) | Alters `public.issues` for deterministic fingerprinting (`idx_issues_project_fingerprint` unique index, `idx_issues_status_last_seen`), creates `public.issue_occurrences` + 4 indexes + RLS (`Occurrences read...`, `Service role full access on occurrences`). | Forward-only (holds issue occurrence history). | Depends on #1 (`issues`, `test_runs`, `projects`), #2 (`is_org_member`). | Unique index `idx_issues_project_fingerprint` will **fail if duplicate `(project_id, fingerprint)` rows exist** on legacy rows; `ShareLock` during index build. | Enables RLS on `issue_occurrences`; creates service-role policy later scoped `TO service_role` in #30. | Yes. |
| 7 | `20260907000004_release_readiness.sql` (`22` lines) | Alters `public.release_scores` (release readiness metadata/verdict columns) and adds 3 indexes. | Forward-only (score metadata columns). | Depends on #1 (`release_scores`). | Brief `AccessExclusiveLock` (`ALTER TABLE`) + `ShareLock` (`CREATE INDEX`). | None. | Yes. |
| 8 | `20260908000000_historical_qa_memory.sql` (`141` lines) | Creates `public.qa_history_signals` + 5 indexes + RLS (`SELECT`, service-role) and widens `test_evidence_type_check`. | Forward-only. | Depends on #1, #2, #3 (`test_evidence`). | Brief `AccessExclusiveLock` on `test_evidence` constraint re-add + `ShareLock` on new indexes. | Enables RLS on `qa_history_signals`; policies hardened in #30. | Yes. |
| 9 | `20260909000000_autonomous_qa_campaigns.sql` (`216` lines) | Creates `public.qa_campaigns` and `public.qa_campaign_tasks`, 7 indexes, RLS policies, and widens `test_evidence_type_check`. | Forward-only. | Depends on #1, #2, #3. | Brief `AccessExclusiveLock` on `test_evidence` constraint. | Enables RLS on both campaign tables; `qa_campaigns` later hardened in #29 and `qa_campaign_tasks` in #30. | Yes. |
| 10 | `20260910000000_execution_reliability.sql` (`318` lines) | Adds lease/attempt/heartbeat/recovery columns & 4 indexes to `test_runs` and `qa_campaigns`; creates 3 `SECURITY DEFINER` RPCs: `acquire_execution_job`, `heartbeat_execution_job`, `fail_exhausted_stale_jobs()`. | Forward-only (worker queue columns + RPCs). | Depends on #1 (`test_runs`) and #9 (`qa_campaigns`). | `ALTER TABLE` on active `test_runs` / `qa_campaigns`; contains runtime `UPDATE`s inside PL/pgSQL function bodies only. | Creates 3 `SECURITY DEFINER` RPCs (originally lacked `search_path` and `service_role` guard; fixed in #22 and #30). | Yes. |
| 11 | `20260911000000_cicd_integration.sql` (`136` lines) | Alters `public.projects` (CI/CD columns + `idx_projects_github_repo`); creates `cicd_webhook_events` and `cicd_gate_results` + 6 indexes + RLS policies. | Forward-only. | Depends on #1 (`projects`), #9 (`qa_campaigns`). | Brief `AccessExclusiveLock` on `projects` `ALTER TABLE`. | Enables RLS on `cicd_webhook_events` & `cicd_gate_results`; hardened in #30. | Yes. |
| 12 | `20260912000000_change_intelligence.sql` (`64` lines) | Creates `public.change_analyses` + 4 indexes + RLS policies. | Forward-only. | Depends on #1, #2, #9. | Minimal (new table). | Enables RLS on `change_analyses`; hardened in #30. | Yes. |
| 13 | `20260913000000_issue_remediation.sql` (`175` lines) | Creates `public.issue_remediation_analyses` + 5 indexes + RLS policies; widens `test_evidence_type_check`. | Forward-only. | Depends on #1, #2, #3, #9. | Brief `AccessExclusiveLock` on `test_evidence`. | Enables RLS on `issue_remediation_analyses`; hardened in #30. | Yes. |
| 14 | `20260914000000_fix_agent.sql` (`207` lines) | Alters `public.projects` (fix agent policy columns); creates `fix_remediations` and `fix_evidence` + 6 indexes + RLS policies. | Forward-only. | Depends on #1, #9, #13. | Brief `AccessExclusiveLock` on `projects` `ALTER TABLE`. | Enables RLS on both fix tables; hardened in #29 (`fix_remediations`) and #30 (`fix_evidence`). | Yes. |
| 15 | `20260915000000_autonomous_observability.sql` (`256` lines) | Creates `autonomous_events`, `autonomous_decisions`, `human_approvals` + 16 indexes + RLS policies. | Forward-only. | Depends on #1, #2, #9, #14. | Minimal (new tables). | Enables RLS on 3 tables; `human_approvals` hardened in #28/#29, others in #30. | Yes. |
| 16 | `20260916000000_multi_source_ingestion.sql` (`190` lines) | Creates `project_sources`, `source_snapshots`, `source_health_observations` + 7 indexes + RLS policies. | Forward-only. | Depends on #1, #2. | Minimal (new tables). | Enables RLS on 3 tables; `project_sources` hardened in #29, others in #30. | Yes. |
| 17 | `20260917000000_enterprise_roles_permissions.sql` (`137` lines) | Updates `organization_memberships` role check to 5 canonical roles (`owner`, `admin`, `qa_lead`, `developer`, `viewer`), migrates legacy `'member'` rows to `'developer'`, adds `status`/`invited_by`/`last_active_at` + 2 indexes; creates/updates `SECURITY DEFINER` helpers `is_org_member`, `get_org_role`, `is_org_owner_or_admin` + `organization_memberships` RLS. | Forward-only (data rewrite `member` -> `developer`). | Depends on #1, #2. | **Data mutation:** `UPDATE organization_memberships SET role='developer' WHERE role='member'`; drops & replaces role `CHECK` constraint (`AccessExclusiveLock`). | Updates 3 `SECURITY DEFINER` helpers with `status = 'active'` + `search_path = public, pg_temp`; grants `authenticated`. | Yes. |
| 18 | `20260920000000_release_orchestration.sql` (`302` lines) | Creates `project_environments`, `deployments`, `releases`, `release_checks`, `release_decisions` + 14 indexes + initial RLS policies (`auth.uid()::text` originally). | Forward-only. | Depends on #1, #2, #9. | Minimal (new tables). | Enables RLS on 5 tables; policies fixed for Clerk in #23 (`20260927000000`) and tenant alignment in #27–#29. | Yes. |
| 19 | `20260923000000_credentials_vault.sql` (`238` lines) | Creates `credential_records`, `credential_secrets`, `credential_access_logs`, `credential_rotations` + 8 indexes + RLS policies. | Forward-only (vault & audit tables). | Depends on #1, #17. | Minimal (new tables). | Enables RLS on 4 vault tables; `credential_secrets` locked to `service_role`; others updated in #22, #23, #28, #29. | Yes. |
| 20 | `20260924000000_enterprise_notifications.sql` (`371` lines) | Extends `notifications` (+5 indexes, UPDATE/INSERT policies); creates `notification_preferences`, `notification_subscriptions`, `notification_incidents`, `notification_incident_events`, `notification_deliveries`, `notification_delivery_attempts`, `notification_suppressions` + 15 indexes + RLS policies. | Forward-only. | Depends on #1, #17. | Brief `AccessExclusiveLock` extending `notifications`. | Enables RLS on 7 new tables; incidents UPDATE fixed in #27; others/service-role policies hardened in #30. | Yes. |
| 21 | `20260926000000_security_and_data_integrity_fixes.sql` (`39` lines) | Restricts `credential_access_logs` & `notifications` service-role INSERT policies strictly `TO service_role` with JWT role check; adds `SET search_path = public, pg_temp` to all 3 worker queue RPCs. | Reversible by recreating prior policies (unsafe) / resetting `search_path`. **Forward-only.** | Depends on #10 (exact 3 RPC signatures), #19, #20. | Minimal (`ALTER FUNCTION`, policy swap). | Hardens 3 `SECURITY DEFINER` RPCs and 2 service-role INSERT policies. | Yes. |
| 22 | `20260927000000_clerk_rls_compatibility.sql` (`299` lines) | Replaces `auth.uid()::text` (which threw PG `22P02` on Clerk `user_*` strings) with `public.clerk_user_id()` across `credential_records`, `credential_access_logs`, `credential_rotations`, `project_environments`, `deployments`, `releases`, `release_checks`, `release_decisions`. | Forward-only for Clerk JWT usage. | Depends on #1 (`clerk_user_id()`), #17, #18, #19. | Brief `AccessExclusiveLock` on 8 policy drops/recreates; zero data rewrite. | Rewrites 21 RLS policies across 8 tables. | Yes. |
| 23 | `20260928000000_deployment_regression_intelligence.sql` (`185` lines) | Creates `deployment_snapshots` and `release_impacts` + 8 indexes + RLS policies. | Forward-only. | Depends on #1, #17, #18. | Minimal (new tables). | Enables RLS on both tables; policies hardened in #28 and #30. | Yes. |
| 24 | `20260928000001_cd_automation_release_gates.sql` (`331` lines) | Creates `deployment_events`, `qa_trigger_decisions`, `release_gate_policies`, `release_gate_decisions`, `release_gate_approvals` + 13 indexes + RLS policies. | Forward-only. | Depends on #1, #9, #17, #18. | Minimal (new tables). | Enables RLS on 5 CD tables; `release_gate_policies` fixed in #27, others in #28 & #30. | Yes. |
| 25 | `20260929000000_cd_automation_hardening.sql` (`37` lines) | Adds `qa_campaigns.idempotency_key` + unique partial index; adds `processing_status`/`campaign_id`/`gate_decision_id` + index to `deployment_events`; adds `idx_deployment_events_provider_unique` and `idx_release_gate_decisions_dep_policy_unique`. | Partially reversible via `DROP INDEX`/`DROP COLUMN`, but loses CD idempotency invariants. **Forward-only.** | Depends on #9, #24. | **Failure Risk if Dirty Data Exists:** `idx_deployment_events_provider_unique` and `idx_release_gate_decisions_dep_policy_unique` fail if duplicate non-null rows exist in prod. | None. | Yes. |
| 26 | `20260930000000_post_release_intelligence.sql` (`326` lines) | Creates `production_signals`, `signal_correlations`, `post_release_verifications`, `qa_feedback_memory` + 17 indexes + RLS policies. | Forward-only. | Depends on #1, #9, #17, #18. | Creates global unique index `idx_production_signals_provider_id` (replaced in #31). | Enables RLS on 4 tables; hardened in #28, #29, #30. | Yes. |
| 27 | `20261130000000_rls_tenant_boundary_remediation.sql` (`394` lines) | **Prompt 81:** Hardens `notification_incidents` UPDATE (WITH CHECK + project/org alignment), `projects` UPDATE + `BEFORE UPDATE` trigger `public.check_project_ownership_transition()` (`SECURITY DEFINER`), `test_runs` INSERT/UPDATE (`created_by` anti-spoof + org/project alignment), `deployments` INSERT/UPDATE, and `release_gate_policies` SELECT/INSERT/UPDATE. | Forward-only security fix. | Depends on #1, #2, #3, #17, #18, #20, #24. | Adds `BEFORE UPDATE` trigger `trg_check_project_ownership_transition` on `projects` (blocks ordinary users from changing `organization_id` unless `service_role` or valid owner). | Adds `SECURITY DEFINER` trigger function; hardens 5 tables' RLS policies. | Yes (no inline `BEGIN/COMMIT`; CLI wraps). |
| 28 | `20261202000000_rls_project_organization_alignment_remediation.sql` (`1,078` lines) | **Prompt 83:** Enforces project/org and linked-FK consistency across `credential_records`, `credential_rotations`, `credential_access_logs`, `human_approvals`, `release_gate_approvals`, `release_impacts`, `release_gate_decisions`, `releases`, `release_checks`, `release_decisions`, `post_release_verifications`, `release_scores`; temporarily creates `public.release_belongs_to_project_and_org()`. | Forward-only security fix. | Depends on #1, #15, #17–#19, #22–#24, #26, #27. | Brief `AccessExclusiveLock` across 12 tables' policy swaps; explicit `BEGIN; ... COMMIT;`. | Creates `SECURITY DEFINER` helper in `public` (subsequently moved to `private` and dropped from `public` in #29). | Yes (`BEGIN/COMMIT` inside file). |
| 29 | `20261202000001_rls_rpc_and_related_table_hardening.sql` (`1,086` lines) | **Prompt 84:** Creates `private` schema; moves `release_belongs_to_project_and_org()` into `private` with internal membership guard & drops `public` copy; adds `private.deployment_matches_project_and_org()`; hardens `project_environments`, `project_sources`, `qa_campaigns`, `fix_remediations`, `deployments` SELECT, `test_runs` SELECT, `release_scores` SELECT, and 3 service-role policies; revokes `TRUNCATE/TRIGGER/REFERENCES` on 19 tables and `EXECUTE` on trigger funcs from `PUBLIC/anon`. | Forward-only security fix. | Depends strictly on #28 (drops `public.release_belongs_to_project_and_org()`), plus #14, #16, #18, #19, #26, #27. | Explicit `BEGIN; ... COMMIT;`; `REVOKE` + policy swaps across 12+ tables. | Creates `private` schema + 2 guarded `SECURITY DEFINER` helpers; scopes `credential_secrets`, `credential_rotations`, `human_approvals` `TO service_role`; revokes dangerous table/trigger privileges. | Yes (`BEGIN/COMMIT` inside file). |
| 30 | `20261202000002_critical_worker_rpc_and_tenant_isolation_hardening.sql` (`2,052` lines) | **Prompt 86:** Locks down 3 worker queue RPCs (`acquire_execution_job`, `heartbeat_execution_job`, `fail_exhausted_stale_jobs`) via `REVOKE` from `PUBLIC/anon/authenticated`, `GRANT TO service_role`, and `42501` runtime check; eliminates `deployment_events` NULL bypasses; enforces project/org/FK alignment on `deployment_snapshots`, `issue_remediation_analyses`, `autonomous_decisions`, `autonomous_events`, `source_snapshots`, `notification_subscriptions`, `production_signals`, `signal_correlations`, `qa_feedback_memory`, `qa_trigger_decisions`, `test_evidence`, plus 12 SELECT policies; restricts 19 service-role policies `TO service_role`; revokes `TRUNCATE/TRIGGER/REFERENCES`, `anon` writes, and unnecessary `authenticated` writes across schema `public`; sets `ALTER DEFAULT PRIVILEGES FOR ROLE postgres`. | Forward-only security fix. | Depends on #1–#29 (references nearly all 55 tables and 3 RPCs). | **Highest lock scope:** Explicit `BEGIN; ... COMMIT;`; touches `ALL TABLES IN SCHEMA public` (`REVOKE`) and ~25 tables' policies. Run with worker drained. | Rewrites 3 `SECURITY DEFINER` queue RPCs (`42501` guard); locks 19 service-role policies; tightens table & default ACLs for `postgres`. | Yes (`BEGIN/COMMIT` inside file). |
| 31 | `20261216000000_webhook_idempotency_and_signal_dedup_scoping.sql` (`38` lines) | **Prompt 90:** Creates `public.clerk_webhook_events` (`ENABLE` + `FORCE ROW LEVEL SECURITY`, strictly `TO service_role`) + `idx_clerk_webhook_events_status_created`; drops global `idx_production_signals_provider_id` and creates project-scoped unique `idx_production_signals_project_provider_id (project_id, provider, provider_signal_id)`. | Partially reversible (`DROP TABLE clerk_webhook_events`), but **must stay forward-only** once webhooks write to it. | Depends on #26 (`production_signals`). | Unique index `idx_production_signals_project_provider_id` will **fail if duplicate `(project_id, provider, provider_signal_id)` rows exist** (less strict than previous global index unless previous was absent). | Enables `FORCE ROW LEVEL SECURITY` on `clerk_webhook_events` (`service_role` only); zero `anon`/`authenticated` grants. | Yes. |

*(Note: Ordering in table above follows chronological timestamp order: note that #21 `20260926000000` precedes #22 `20260927000000`, which precedes #23/#24 `20260928*`, #25 `20260929*`, #26 `20260930*`, then Prompts 81–90 migrations #27–#31.)*

---

## 3. Deep-Dive Review of Critical Security Migrations (#27–#31)

1. **`20261130000000_rls_tenant_boundary_remediation.sql` (#27)**
   - **Effects:** Fixes `notification_incidents` UPDATE (`WITH CHECK`), adds `public.check_project_ownership_transition()` + `BEFORE UPDATE` trigger `trg_check_project_ownership_transition` on `projects`, hardens `test_runs` INSERT/UPDATE (`created_by = auth.jwt() ->> 'sub'`), `deployments` INSERT/UPDATE, and `release_gate_policies` policies.
   - **Conflicts / Assumptions:** Worker `JobRunner` companion run insertion and `WorkerDaemon` rely on `service_role` to bypass `created_by` and ownership-transition constraints; if production worker ever ran with `anon` key instead of `SUPABASE_SERVICE_ROLE_KEY`, worker writes fail immediately.
   - **Transaction & Rollout:** Safe in a transaction. Because `notification_incidents`, `test_runs`, `deployments`, and `release_gate_policies` policies drop and recreate in-place, run during low traffic or brief maintenance window.

2. **`20261202000000_rls_project_organization_alignment_remediation.sql` (#28)**
   - **Effects:** Rewrites RLS across 12 release/credential/approval tables inside `BEGIN; ... COMMIT;` and creates `public.release_belongs_to_project_and_org(uuid, uuid, uuid)`.
   - **Ordering Dependency:** **Must be followed by #29** (`20261202000001`), because #28 briefly exposes `public.release_belongs_to_project_and_org` to `authenticated` as a PostgREST RPC without an internal caller check; #29 moves it into `private` and drops the `public` function. Never stop rollout between #28 and #29.

3. **`20261202000001_rls_rpc_and_related_table_hardening.sql` (#29)**
   - **Effects:** Creates schema `private` (`REVOKE ALL` from `PUBLIC/anon`; `GRANT USAGE` to `authenticated, service_role`), moves `release_belongs_to_project_and_org` and creates `deployment_matches_project_and_org` in `private` with caller verification, hardens `project_environments`, `project_sources`, `qa_campaigns`, `fix_remediations`, and SELECT paths on `deployments`/`test_runs`/`release_scores`, plus revokes `TRUNCATE, TRIGGER, REFERENCES`.
   - **Conflicts / Assumptions:** Supabase hosted PostgREST does **not** expose `private` unless explicitly added to `pgrst.db_schemas`. Ensure `private` stays out of exposed API schemas in Supabase Dashboard -> Settings -> API.

4. **`20261202000002_critical_worker_rpc_and_tenant_isolation_hardening.sql` (#30)**
   - **Effects:** Locks down `acquire_execution_job`, `heartbeat_execution_job`, and `fail_exhausted_stale_jobs()` with `REVOKE ... FROM PUBLIC, anon, authenticated` and `IF COALESCE(auth.jwt() ->> 'role', '') IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION ... USING ERRCODE = '42501';`. Hardens 20+ tables' policies, restricts 19 `service_role` policies `TO service_role`, and runs broad `REVOKE ... ON ALL TABLES IN SCHEMA public` + `ALTER DEFAULT PRIVILEGES FOR ROLE postgres`.
   - **Conflicts / Assumptions:**
     - Railway worker **must** have `SUPABASE_SERVICE_ROLE_KEY` configured before or immediately upon deploying #30, otherwise all RPC queue claims fail with `42501`.
     - `ALTER DEFAULT PRIVILEGES FOR ROLE postgres` requires the migration executor role to have privileges on `postgres` (true for Supabase CLI / `postgres` connection).
   - **Maintenance Window:** Recommended (`5`–`10` minutes with worker paused/drained) because locking `ALL TABLES IN SCHEMA public` and redefining active worker RPCs concurrently with busy poll loops can stall connections.

5. **`20261216000000_webhook_idempotency_and_signal_dedup_scoping.sql` (#31)**
   - **Effects:** Adds `public.clerk_webhook_events` (`FORCE ROW LEVEL SECURITY`, `TO service_role` only) and swaps `idx_production_signals_provider_id` -> `idx_production_signals_project_provider_id`.
   - **Conflicts / Assumptions:** Next.js `POST /api/webhooks/clerk` (`frontend/app/api/webhooks/clerk/route.ts:90-133`) **requires** `clerk_webhook_events` to exist — returning `503 Webhook delivery ledger unavailable` until #31 is applied. Deploy #31 **before or simultaneously with** Prompt 90 frontend release.

---

## 4. Staged Rollout, Maintenance Window & Forward-Recovery Strategy

### Recommended Rollout Order
1. **Take Pre-Migration Backup:** Confirm automatic daily backup + enable/verify Point-in-Time Recovery (PITR) or take a manual logical snapshot (`pg_dump --schema-only` + critical data) in Supabase Dashboard before touching production.
2. **Pause / Drain Background Workers:** Scale Railway worker replicas to `0` (or enable maintenance hold) so no `qa_campaigns` / `test_runs` RPCs or table writes race `20261202000002` metadata locks.
3. **Run Read-Only Pre-Flight Checks (Section 5):** Confirm exact currently applied migration count on `vycrimzpywqyjhtvvuax` (`supabase migration list --linked` / SQL check) and check duplicate-index preconditions (`issues`, `deployment_events`, `release_gate_decisions`, `production_signals`).
4. **Apply Missing Forward Migrations Sequentially:** Review the pending list cleanly, then apply #22–#31 sequentially inside one maintenance window (`npx supabase db push` or audited SQL execution in exact timestamp order, never skipping `#28 -> #29`).
5. **Run Post-Migration Read-Only Verification Queries (Section 5.3):** Confirm `31` rows in `supabase_migrations.schema_migrations`, `56/56` RLS-enabled tables, `private` helpers, `service_role`-only worker RPC ACLs, and `clerk_webhook_events`.
6. **Deploy Prompt 90 App + Worker:** Verify Clerk & Vercel production cutover + Railway worker (`SUPABASE_SERVICE_ROLE_KEY`, `SCULRA_VAULT_ENCRYPTION_KEY`) and run staging E2E validation.

### Rollback & Forward-Recovery Strategy
- **Never** naively run manual `DROP POLICY` / `DROP TABLE` scripts in production if a cutover hits an app compatibility issue — dropping #27–#30 reopens confirmed cross-tenant/RPC vulnerabilities.
- **Primary Rollback Path:** If database corruption or unexpected schema incompatibility blocks service before external traffic lands, restore `vycrimzpywqyjhtvvuax` from the pre-migration PITR timestamp / Supabase backup and roll Vercel + Railway back to the matching previous release.
- **Forward-Recovery Path:** For non-destructive policy mismatches (e.g., an application query failing an unexpected `WITH CHECK`), fix by creating a **new forward-only timestamped migration** tested first on isolated local PostgreSQL `17.6` + all `48+` RLS scenarios, never by editing historical files or disabling RLS.

---

## 5. Pre-Deployment Checklist & Read-Only Validation Queries

> **Safety Warning:** Execute these queries in **read-only mode** (`BEGIN READ ONLY; ... ROLLBACK;`) during an authorized maintenance inspection window only. Do not run ad-hoc mutations against production.

### 5.1 Pre-Deployment Checklist
- [ ] Pre-migration PITR restore point / backup confirmed in Supabase Dashboard for `vycrimzpywqyjhtvvuax`.
- [ ] Clerk Production custom domain (`clerk.sculra.com`) planned/coordinated with Supabase Third-Party Auth config (`supabase/config.toml` vs hosted Dashboard).
- [ ] Railway worker drained (`0` active leases) and `SUPABASE_SERVICE_ROLE_KEY` + `SCULRA_VAULT_ENCRYPTION_KEY` verified present in Railway & Vercel server envs.
- [ ] Duplicate-row pre-checks executed for unique indexes in #6, #25, and #31.

### 5.2 Pre-Migration Read-Only Inspection Queries
```sql
-- 1. Check applied migrations in Supabase CLI history (compare against 31 expected)
SELECT version, name
FROM supabase_migrations.schema_migrations
ORDER BY version ASC;

-- 2. Detect dirty duplicates that would block unique indexes in #6 and #25
SELECT project_id, fingerprint, COUNT(*)
FROM public.issues
WHERE fingerprint IS NOT NULL
GROUP BY 1, 2
HAVING COUNT(*) > 1;

SELECT provider, provider_event_id, COUNT(*)
FROM public.deployment_events
WHERE provider_event_id IS NOT NULL
GROUP BY 1, 2
HAVING COUNT(*) > 1;

SELECT deployment_id, policy_id, policy_version, COUNT(*)
FROM public.release_gate_decisions
WHERE deployment_id IS NOT NULL
GROUP BY 1, 2, 3
HAVING COUNT(*) > 1;
```

### 5.3 Post-Migration Read-Only Verification Queries
```sql
-- 1. Verify all 31 migrations recorded (latest = 20261216000000)
SELECT COUNT(*) AS applied_count, MAX(version) AS latest_version
FROM supabase_migrations.schema_migrations;

-- 2. Verify all 56 public tables exist and have rowsecurity = true (expect 0 rows with rowsecurity = false)
SELECT COUNT(*) AS public_table_count,
       COUNT(*) FILTER (WHERE rowsecurity) AS rls_enabled_count,
       COUNT(*) FILTER (WHERE NOT rowsecurity) AS rls_disabled_count
FROM pg_tables
WHERE schemaname = 'public';

SELECT tablename
FROM pg_tables
WHERE schemaname = 'public' AND NOT rowsecurity;

-- 3. Verify total RLS policies and ensure zero non-service_role policies accidentally allow anon DML
SELECT schemaname, COUNT(*) AS policy_count
FROM pg_policies
WHERE schemaname = 'public'
GROUP BY schemaname;

-- 4. Verify private schema helpers exist and public.release_belongs_to_project_and_org is removed
SELECT n.nspname, p.proname, p.prosecdef, p.proconfig
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE (n.nspname = 'private' AND p.proname IN ('release_belongs_to_project_and_org', 'deployment_matches_project_and_org'))
   OR (n.nspname = 'public' AND p.proname IN ('acquire_execution_job', 'heartbeat_execution_job', 'fail_exhausted_stale_jobs', 'check_project_ownership_transition', 'is_org_member'));

-- 5. Verify worker queue RPCs grant EXECUTE only to service_role (zero PUBLIC/anon/authenticated execute)
SELECT p.proname,
       has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
       has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('acquire_execution_job', 'heartbeat_execution_job', 'fail_exhausted_stale_jobs');

-- 6. Verify clerk_webhook_events LOCKDOWN (FORCE RLS + zero anon/auth privileges) and scoped signal index
SELECT relname, relrowsecurity, relforcerowsecurity
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND relname = 'clerk_webhook_events';

SELECT indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename = 'production_signals'
  AND indexname LIKE 'idx_production_signals%provider_id%';
```
