# Prompt 86 — Critical Worker RPC Lockdown, Tenant Isolation Remediation & Database Least-Privilege Hardening

**Date:** 2026-12-02  
**Milestone:** Prompt 86 (Remediating [Prompt 85 Audit Findings](./rls-remaining-coverage-audit-85.md))  
**Target Environment Verified:** Isolated Local Supabase Stack (`http://127.0.0.1:54321`, PostgreSQL `17.6` at `127.0.0.1:54322`, container `supabase_db_sculra`, image `public.ecr.aws/supabase/postgres:17.6.1.165`)  
**Migration Introduced:** `supabase/migrations/20261202000002_critical_worker_rpc_and_tenant_isolation_hardening.sql`

> **Production Safety & Scope Boundary:** All verification, migration testing, catalog auditing, and 45-scenario PostgreSQL integration testing were executed exclusively against the isolated local Supabase stack. Zero connections, queries, or migrations were run against production Supabase (`vycrimzpywqyjhtvvuax.supabase.co`). Remediation of these verified database findings narrows attack surface significantly but does **not** by itself declare Sculra ready for public launch without full production rollout and end-to-end deployment verification.

---

## 1. Executive Summary

Prompt 86 resolves all confirmed findings (`P85-FIND-01` through `P85-FIND-10`) plus additional `SELECT` and child-table policy hygiene identified in Prompt 85 (`docs/security/rls-remaining-coverage-audit-85.md`) using a single forward-only PostgreSQL migration (`20261202000002_critical_worker_rpc_and_tenant_isolation_hardening.sql`), expanded real-PostgreSQL integration tests (Scenarios 39–45), and least-privilege hardening across all 55 `public` tables and schema default privileges.

Key security outcomes verified against PostgreSQL 17.6:
- **Worker execution queue RPC lockdown (`P85-FIND-01`):** `acquire_execution_job`, `heartbeat_execution_job`, and `fail_exhausted_stale_jobs` now reject `PUBLIC`, `anon`, and `authenticated` callers at both privilege ACL (`REVOKE ALL`) and runtime `auth.jwt() ->> 'role'` guard (`ERRCODE = '42501'`) while preserving exact signatures, defaults, return types, `SECURITY DEFINER`, `SET search_path TO 'public', 'pg_temp'`, and `service_role` operation.
- **Anonymous & cross-tenant write bypass closure (`P85-FIND-02`, `P85-FIND-03`, `P85-FIND-04`, `P85-FIND-05`, `P85-FIND-06`):** Eliminated `OR organization_id IS NULL OR project_id IS NULL` write bypasses on `deployment_events`, cross-tenant project/FK injection across `deployment_snapshots`, `issue_remediation_analyses`, `autonomous_decisions`, `autonomous_events`, `source_snapshots`, `notification_subscriptions`, `production_signals`, `signal_correlations`, `qa_feedback_memory`, `qa_trigger_decisions`, and `test_evidence`.
- **Policy scoping & `SELECT` hygiene (`P85-FIND-07` & Section 13):** Restricted all 19 remaining `FOR ALL TO public` service-role policies strictly `TO service_role` (`0` `{public}` service-role policies remaining) and aligned `SELECT`/child policies across `notification_incidents`, `notification_incident_events`, `ai_insights`, `change_analyses`, `cicd_gate_results`, `cicd_webhook_events`, `fix_evidence`, `issue_occurrences`, `qa_campaign_tasks`, `qa_history_signals`, `reports`, and `source_health_observations`.
- **Least-privilege grants & default ACLs (`P85-FIND-08/09/10`):** Revoked `TRUNCATE`, `TRIGGER`, and `REFERENCES` across all 55 `public` tables from `PUBLIC`, `anon`, and `authenticated` (`0` remaining), revoked `INSERT`/`UPDATE`/`DELETE` across all `public` tables from `PUBLIC` and `anon` (`0` remaining), stripped client write privileges on 13 backend-written and 9 append-only tables, and locked down `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public`.

---

## 2. Worker Execution Compatibility Verification

Before locking down the worker queue RPCs, worker callers in `worker/src/server.ts`, `worker/src/config.ts`, `worker/src/daemon.ts`, `worker/src/executor.ts`, and `worker/src/execution/` were audited:
1. **Production Service-Role Enforcement:** `ProductionWorkerServer` (`worker/src/server.ts`) enforces `SUPABASE_SERVICE_ROLE_KEY` in production via `validateWorkerConfig()` (`worker/src/config.ts`) and rejects `anon` key substitution.
2. **Signature & Return-Type Compatibility:** Preserving exact parameter types, defaults, return structures, `SECURITY DEFINER`, and `SET search_path TO 'public', 'pg_temp'` keeps all PostgREST RPC call sites intact for `service_role`.
3. **Fallback Path Safety & Observations:** When non-`service_role` callers attempt direct fallback SQL queries on `qa_campaigns` or `test_runs`, strict table RLS and revoked `anon` DML block cross-tenant visibility and mutation. *(Audit note: `WorkerDaemon` (`worker/src/daemon.ts`) and `JobExecutor` (`worker/src/executor.ts`) inspect `NEXT_PUBLIC_SUPABASE_URL` / allow `NEXT_PUBLIC_SUPABASE_ANON_KEY` in non-production paths, and `job-recovery.ts` reads `rpcData.recovered_count` while `fail_exhausted_stale_jobs()` returns scalar `integer`—left intentionally untouched in application code as part of this database security remediation milestone).*

---

## 3. Remediated Findings & Architectural Changes

### 3.1 `P85-FIND-01` (Critical) — Worker Execution Queue RPCs
- **Updated Functions (`public`):**
  - `public.acquire_execution_job(p_worker_id text, p_lease_seconds integer DEFAULT 60, p_supported_types text[] DEFAULT ARRAY['CAMPAIGN'::text, 'TEST_RUN'::text])`
  - `public.heartbeat_execution_job(p_job_id uuid, p_job_type text, p_worker_id text, p_lease_seconds integer DEFAULT 60)`
  - `public.fail_exhausted_stale_jobs()`
- **Hardening Applied:**
  - Added mandatory entry check: `IF COALESCE(auth.jwt() ->> 'role', '') IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION ... USING ERRCODE = '42501'; END IF;`.
  - Qualified internal `now()` calls as `pg_catalog.now()` while retaining `SECURITY DEFINER` and `SET search_path TO 'public', 'pg_temp'`.
  - Executed `REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon, authenticated;` and `GRANT EXECUTE ON FUNCTION ... TO service_role;`.
  - Verified live `pg_proc.proacl`: `{postgres=X/postgres,service_role=X/postgres}` (`anon_exec = false`, `auth_exec = false`, `srv_exec = true`).

### 3.2 `P85-FIND-02` (Critical) — `public.deployment_events` Tenant Isolation
- **Replaced Policies:** `"Users can view deployment events for their organization"` (`SELECT`), `"Members can create deployment events"` (`INSERT`).
- **Fixes Applied:** Removed `OR organization_id IS NULL OR project_id IS NULL` from `INSERT` and `OR organization_id IN (...)` from `SELECT`. Required `project_id IS NOT NULL`, active `is_org_member(organization_id)` + project org alignment (or `organization_id IS NULL` + personal project ownership `p.created_by = (auth.jwt() ->> 'sub')`), and aligned FK checks for `deployment_id`, `environment_id`, `release_id`, `campaign_id`, and `gate_decision_id`. Webhook ingestion for unmatched `project_id IS NULL` events remains operational under `service_role`.

### 3.3 `P85-FIND-03` (High) — `public.deployment_snapshots` Alignment & SELECT Leak Fix
- **Replaced Policies:** `"Users can view deployment snapshots for their organization"` (`SELECT`), `"Members can create deployment snapshots"` (`INSERT`), `"Members can update deployment snapshots"` (`UPDATE`).
- **Fixes Applied:** Added strict `EXISTS` project org/personal ownership alignment across `SELECT`, `UPDATE USING`, and `INSERT`/`UPDATE WITH CHECK`, plus aligned FK validation on `deployment_id`, `environment_id`, `previous_deployment_id`, and `release_id`.

### 3.4 `P85-FIND-04` (High) — Cross-Tenant Project & Foreign Key Injection
- **`public.issue_remediation_analyses`:** Replaced `SELECT`, `INSERT`, and `UPDATE` policies (`USING` + `WITH CHECK`) to enforce project org/personal ownership plus aligned `issue_id`, optional `campaign_id`, and optional `test_run_id`.
- **`public.autonomous_decisions`:** Replaced `SELECT` and `INSERT` policies enforcing project org/personal ownership plus optional aligned `campaign_id` and `test_run_id`.
- **`public.autonomous_events`:** Replaced `SELECT` and `INSERT` policies enforcing project org/personal ownership plus optional aligned `campaign_id`, `test_run_id`, `issue_id`, and `remediation_id`.
- **`public.source_snapshots`:** Replaced `SELECT` and `INSERT` policies enforcing project org/personal ownership plus aligned `project_source_id`.
- **`public.notification_subscriptions`:** Replaced `FOR ALL` policy enforcing `clerk_user_id = (auth.jwt() ->> 'sub')` across four explicit mutually-exclusive modes: (1) aligned org+project + active `is_org_member`, (2) personal project owned by `sub`, (3) org-wide projectless subscription (`project_id IS NULL`) + active `is_org_member`, and (4) user-only subscription (`organization_id IS NULL AND project_id IS NULL`).

### 3.5 `P85-FIND-05` (Medium) — Organization Metadata Spoofing
- **`public.production_signals`:** Replaced `SELECT`, `INSERT`, and `UPDATE` policies enforcing project org/personal ownership and aligned optional `environment_id`.
- **`public.signal_correlations`:** Replaced `SELECT` and `INSERT` policies enforcing project org/personal ownership and aligned `signal_id`.
- **`public.qa_feedback_memory`:** Replaced `SELECT` and `INSERT` policies enforcing project org/personal ownership and aligned optional `signal_id`.
- **`public.qa_trigger_decisions`:** Replaced `SELECT` and `INSERT` policies enforcing project org/personal ownership plus aligned optional `deployment_id`, `environment_id`, `event_id`, and `campaign_id`.

### 3.6 `P85-FIND-06` (Medium) & `SELECT`/Child Policy Hygiene
- **`public.test_evidence`:** Replaced `SELECT`, `INSERT`, and `DELETE` policies to join both `public.projects` and `public.test_runs` (`tr.id = test_evidence.test_run_id AND tr.project_id = p.id AND tr.organization_id IS NOT DISTINCT FROM p.organization_id`), requiring `is_org_member(p.organization_id)` for org projects or `p.organization_id IS NULL AND p.created_by = (auth.jwt() ->> 'sub') AND tr.created_by = p.created_by` for personal projects.
- **Additional `SELECT` / Child Policies Hardened:**
  - `notification_incidents` (`SELECT`) and `notification_incident_events` (`SELECT`)
  - `ai_insights` (`SELECT`), `change_analyses` (`SELECT`), `cicd_gate_results` (`SELECT`)
  - `cicd_webhook_events` (`SELECT`, supporting org-scoped webhooks where `project_id IS NULL` while rejecting mismatched `project_id` and orphan `organization_id IS NULL` rows)
  - `fix_evidence` (`SELECT` & `INSERT` via aligned `fix_remediations` + `projects`)
  - `issue_occurrences` (`SELECT`), `qa_campaign_tasks` (`SELECT`), `qa_history_signals` (`SELECT`), `reports` (`SELECT`)
  - `source_health_observations` (`SELECT` & `INSERT` via aligned `project_sources` + `projects`)

### 3.7 `P85-FIND-07` (Medium) — Scope All 19 Service-Role Policies Strictly `TO service_role`
Recreated all 19 remaining `FOR ALL TO public` service-role policies strictly `FOR ALL TO service_role`:
`autonomous_decisions`, `autonomous_events`, `change_analyses`, `cicd_gate_results`, `cicd_webhook_events`, `fix_evidence`, `issue_occurrences`, `issue_remediation_analyses`, `notification_deliveries`, `notification_delivery_attempts`, `notification_incident_events`, `notification_incidents`, `notification_preferences`, `notification_subscriptions`, `notification_suppressions`, `qa_campaign_tasks`, `qa_history_signals`, `source_health_observations`, and `source_snapshots`.

### 3.8 `P85-FIND-08/09/10` (Low) — Active Membership, Least-Privilege Grants & Default ACLs
- **Active membership:** Enforced `public.is_org_member(...)` (active status only) across all updated policies.
- **DDL/bulk/reference revocations:** Revoked `TRUNCATE, TRIGGER, REFERENCES` across all `public` tables from `PUBLIC, anon, authenticated`.
- **Anonymous write revocations:** Revoked `INSERT, UPDATE, DELETE` across all `public` tables from `PUBLIC, anon` while leaving `anon SELECT` RLS-gated (returns `[]`).
- **Backend-written (`SELECT`-only for clients) write revocations:** Revoked `INSERT, UPDATE, DELETE` from `PUBLIC, anon, authenticated` on 13 tables: `activity_events`, `ai_insights`, `change_analyses`, `cicd_gate_results`, `cicd_webhook_events`, `issue_occurrences`, `notification_deliveries`, `notification_delivery_attempts`, `notification_incident_events`, `notification_suppressions`, `qa_campaign_tasks`, `qa_history_signals`, and `reports`.
- **Append-only (`INSERT` + `SELECT`) `UPDATE`/`DELETE` revocations:** Revoked `UPDATE, DELETE` from `PUBLIC, anon, authenticated` on 9 newly audited tables: `autonomous_decisions`, `autonomous_events`, `deployment_events`, `fix_evidence`, `qa_feedback_memory`, `qa_trigger_decisions`, `signal_correlations`, `source_health_observations`, and `source_snapshots`.
- **Unused surface revocations:** Revoked unused `INSERT`/`DELETE` on `notifications` and `profiles`, unused `DELETE` on `deployment_snapshots`, `issue_remediation_analyses`, `notification_incidents`, and `production_signals`, unused `INSERT` on `notification_incidents`, and unused `UPDATE` on `test_evidence`.
- **Default ACLs (`postgres` in `public`):** Stripped `ALL ON TABLES` and `ALL ON SEQUENCES` from `PUBLIC, anon`; stripped `TRUNCATE, REFERENCES, TRIGGER ON TABLES` from `authenticated`; stripped `ALL ON FUNCTIONS` from `PUBLIC, anon, authenticated`.

---

## 4. Expanded Integration & Preflight Test Coverage

Added **Tier 4 (Scenarios 39–45)** to `frontend/tests/supabase_tenant_isolation.integration.test.ts` and updated supporting helpers:
- **Scenario 39 (`P85-FIND-01`):** Verifies `anon` and `authenticated` callers (`tenantA`, `tenantB`, `userC`) are denied via PostgREST for `acquire_execution_job`, `heartbeat_execution_job`, and `fail_exhausted_stale_jobs`, direct cross-tenant SQL fallback cannot see/mutate Tenant B runs, and `service_role` acquire, heartbeat, and stale-job recovery continue working end to end.
- **Scenario 40 (`P85-FIND-02`):** Verifies `anon` write denial and cross-tenant `Prefer: return=minimal` `INSERT` rejection across `organization_id IS NULL` and `project_id IS NULL` bypass vectors on `deployment_events`, while preserving org, personal, and `service_role` unmatched webhook events.
- **Scenario 41 (`P85-FIND-03`):** Verifies `deployment_snapshots` organization spoofing denial (`INSERT`/`UPDATE`) and elimination of cross-tenant `SELECT` leaks.
- **Scenario 42 (`P85-FIND-04`):** Verifies cross-tenant project and FK injection rejection across `issue_remediation_analyses`, `autonomous_decisions`, `autonomous_events`, `source_snapshots`, and `notification_subscriptions` (plus valid org-wide, personal, and user-only subscription flows).
- **Scenario 43 (`P85-FIND-05`):** Verifies `organization_id` spoofing and cross-tenant FK rejection on `production_signals`, `signal_correlations`, `qa_feedback_memory`, and `qa_trigger_decisions`.
- **Scenario 44 (`P85-FIND-06` & Section 13):** Verifies `test_evidence` aligned `test_run_id` ownership and personal isolation, plus `SELECT` hygiene against mismatched/orphan projections on `notification_incidents`, `notification_incident_events`, `ai_insights`, `qa_campaign_tasks`, and `cicd_webhook_events`.
- **Scenario 45 (`P85-FIND-07/08/09`):** Verifies `anon` `42501` write denial, backend/append-only `authenticated` ACL denial, suspended membership denial, and live catalog security invariants via `queryLocalSecurityCatalogAudit()`.

Supporting infrastructure changes:
- `frontend/tests/helpers/supabase_rls_preflight.ts`: Added `queryLocalSecurityCatalogAudit()` and 12 additional cleanup/verification categories in `TestFixtureRegistry`.
- `frontend/tests/supabase_rls_preflight.test.ts`: Added unit coverage for all expanded cleanup ordering categories and catalog audit inspection.
- `scripts/run-isolated-supabase-rls.ts`: Updated scenario count banner from 38 to 45 scenarios.

---

## 5. Local Verification Results (Pre-Lint-Fix Commit)

| Gate | Command | Result | Details |
| :--- | :--- | :--- | :--- |
| Migration List | `npx supabase migration list --local` | **Passed** | `30/30` aligned (`20260826000000`–`20261202000002`) |
| Isolated RLS Suite | `pnpm run test:rls:isolated -- --local` | **Passed** | `45 passed (45)` on PostgreSQL `17.6` (`public.ecr.aws/supabase/postgres:17.6.1.165`) |
| Preflight & Safety Unit Tests | `pnpm --filter frontend test tests/supabase_rls_preflight.test.ts tests/isolated_rls_runner.test.ts tests/prompt_52_security_data_integrity.test.ts` | **Passed** | `3 passed (3)` files, `77 passed (77)` tests |
| Catalog & ACL Audit | Live `psql` against `supabase_db_sculra` | **Passed** | `55` tables with RLS (`0` without), `141` policies, `0` `{public}` service-role policies, `0` duplicate policies, `0` DDL grants, `0` anon writes |
| Post-Run Cleanup | Live `psql` table counts | **Passed** | `organizations=0`, `test_runs=0`, `notification_incidents=0`, `ai_insights=0`, `qa_campaigns=0`, `cicd_webhook_events=0`, `test_evidence=0` (`projects=2` pre-existing unrelated rows preserved) |
| Worker Test Suite | `pnpm --filter @sculra/worker test` | **Passed** | `97 passed (97)` files, `827 passed \| 1 skipped (828)` (`openai_provider_live_e2e.test.ts` API-key-gated) |
| Frontend Standard Suite | `pnpm --filter frontend test` | **Passed** | `29 passed \| 1 skipped (30)` files, `347 passed \| 45 skipped (392)` (the 45 skipped integration specs pass `45/45` via `test:rls:isolated`) |
| Typecheck | `pnpm typecheck` | **Passed** | `frontend` & `worker` `tsc --noEmit` clean |
| Production Build | `pnpm build` | **Passed** | `next build` (66 routes) & `worker tsc` clean |
| ESLint Baseline | `pnpm lint` | **5 Pre-Existing Errors** | `worker` passed; `frontend` had `274 problems (5 errors, 269 warnings)` (`react/no-children-prop` in `core_routes_stability.test.tsx` & `dashboard.test.tsx`, fixed in follow-up lint commit) |
