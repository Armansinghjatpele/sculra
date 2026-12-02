# RPC Authorization Fix, Related-Table Tenant Isolation & Migration Provenance Remediation (Prompt 84)

**Document Version:** 1.0.0  
**Date:** December 2, 2026  
**Baseline Code Commit:** `86fb3d6f48166b8720153f3bd5a1fb01a4b14ee3`  
**Baseline Audit Commit:** `587ea53073d4fbc2b32e770fbada9bd0847f3296` (`docs/security/rls-independent-audit-83a.md`)  
**Migration File:** `supabase/migrations/20261202000001_rls_rpc_and_related_table_hardening.sql`  
**Target Environment:** Local Dedicated Supabase Stack (`http://127.0.0.1:54321`)  
**PostgreSQL Server:** `PostgreSQL 17.6 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 15.2.0, 64-bit`  
**Docker Container Image:** `public.ecr.aws/supabase/postgres:17.6.1.165` (`supabase_db_sculra`)

---

## 1. Executive Summary

Prompt 84 remediated every confirmed finding and defense-in-depth item identified during the Prompt 83A independent security audit (`P83A-FIND-01` through `P83A-FIND-05`) and completed a full investigation of the migration-history drift (`P83A-FIND-06`).

- **RPC Exposure Eliminated (`P83A-FIND-01`):** `public.release_belongs_to_project_and_org(uuid, uuid, uuid)` was replaced with `private.release_belongs_to_project_and_org(uuid, uuid, uuid)` in a dedicated non-PostgREST-exposed `private` schema with `PUBLIC`/`anon` privileges explicitly revoked, internal caller authorization checks enforced, and `public.release_belongs_to_project_and_org` dropped. Direct PostgREST RPC probes from `anon`, cross-tenant `authenticated`, and non-member `authenticated` callers now fail uniformly (`404 PGRST202`, and `406 PGRST106` when targeting `private` profile), while legitimate `public.releases` `INSERT`/`UPDATE` `previous_release_id` workflows continue to work without `42P17` recursion.
- **Four Upstream Related Tables Hardened (`P83A-FIND-02`):** `project_environments`, `project_sources`, `fix_remediations`, and `qa_campaigns` now strictly enforce `projects.organization_id` equality, personal `p.organization_id IS NULL` + `p.created_by = (auth.jwt() ->> 'sub')` ownership, symmetric `UPDATE WITH CHECK`, and linked FK tenant alignment (`source_id`, `credential_id`, `issue_id`, `test_run_id`, `campaign_id`, `diagnosis_id`).
- **Connected Integrity & Least-Privilege Hardening (`P83A-FIND-03`, `04`, `05`):** Added backward-compatible `post_release_verifications.deployment_id` cross-tenant UUID protection, aligned `deployments` `SELECT`, `test_runs` `SELECT`, and `release_scores.test_run_id` organization checks, scoped 6 service-role policies `TO service_role`, and revoked unnecessary `TRUNCATE`, `TRIGGER`, `REFERENCES`, and `anon` DML/trigger-function grants.
- **Migration History (`P83A-FIND-06`):** Investigated `20261130000000` and `20261202000000`; confirmed live DB equivalence and left `supabase_migrations.schema_migrations` unmodified with an explicit, reviewable CLI reconciliation runbook in Section 7.
- **Verification:** All **38/38** real PostgreSQL RLS integration scenarios (`0` failed, `0` skipped) and **151/151** supporting unit/domain tests (`9` files, `0` failed, `0` skipped), monorepo typecheck, targeted ESLint, and Next.js production build passed with `0` lingering test fixtures.

Sculra is **not** claimed to be public-launch-ready solely from this milestone; 29 remaining `public` tables outside the 26 integration-tested tables still require audit and hardening in subsequent milestones.

---

## 2. Baseline and Provenance

- **Git Baseline:** Checked out branch `main` at `587ea53073d4fbc2b32e770fbada9bd0847f3296` with a clean working tree.
- **PostgREST Configuration:** Verified `supabase/config.toml` (`schemas = ["public", "graphql_public"]`) and live `supabase_rest_sculra` environment (`PGRST_DB_SCHEMAS=public,graphql_public`).
- **Pre-Remediation DB Verification:** Confirmed `PostgreSQL 17.6` (`supabase_db_sculra`), verified `public.release_belongs_to_project_and_org` still had `anon_exec = t`, verified pre-Prompt-84 policies on `project_environments`, `project_sources`, `fix_remediations`, `qa_campaigns`, `deployments`, `test_runs`, and `release_scores`, and verified `supabase_migrations.schema_migrations` stopped at `20260930000000`.
- **Consumer Inspection:** Verified `post_release_verifications.deployment_id` stores both `deployments.id` UUID strings (`frontend/tests/release_ui.test.ts`) and external non-UUID identifiers (`dep-456`, `dep-ready-no-evidence`, `dep_a_1`), and confirmed `qa_campaigns`, `project_sources`, `project_environments`, and `fix_remediations` all legitimately support both organization-owned projects (`organization_id IS NOT NULL`) and personal projects (`organization_id IS NULL`).

---

## 3. RPC Vulnerability Root Cause (`P83A-FIND-01`)

1. Prompt 83 placed `public.release_belongs_to_project_and_org(uuid, uuid, uuid)` in schema `public` (exposed via PostgREST `PGRST_DB_SCHEMAS=public,graphql_public`) to avoid `42P17` self-recursion on `public.releases`.
2. Because Supabase's `pg_default_acl` for `postgres` in schema `public` automatically grants `EXECUTE` directly to `anon`, `authenticated`, and `service_role` upon function creation, `REVOKE ALL ON FUNCTION ... FROM PUBLIC` did **not** remove `anon`'s direct `EXECUTE` grant.
3. The function was `SECURITY DEFINER` owned by `postgres` (`rolbypassrls = t`) with no internal caller authorization check, creating a direct `/rest/v1/rpc/release_belongs_to_project_and_org` relationship oracle for `anon`, cross-tenant `authenticated` users, and non-members.

---

## 4. Final Function Security Model and Grants

| Helper Function | Schema & PostgREST Exposure | Security & `search_path` | Internal AuthZ | Effective Privileges |
| :--- | :--- | :--- | :--- | :--- |
| `private.release_belongs_to_project_and_org(uuid, uuid, uuid)` | `private` (excluded from `PGRST_DB_SCHEMAS=public,graphql_public`) | `STABLE SECURITY DEFINER`, owner `postgres`, `SET search_path TO 'public', 'pg_temp'`, all refs schema-qualified | Requires `service_role`, active org member of `target_org_id` + matching `public.projects`, or personal `projects.created_by = jwt.sub` | Schema `USAGE` & function `EXECUTE`: **revoked from `PUBLIC` & `anon`** (`anon_schema_usage = f`, `anon_exec = f`); granted to `authenticated`, `service_role` |
| `private.deployment_matches_project_and_org(text, uuid, uuid)` | `private` (excluded from `PGRST_DB_SCHEMAS`) | `STABLE SECURITY DEFINER`, owner `postgres`, `SET search_path TO 'public', 'pg_temp'`, all refs schema-qualified | Requires `service_role` or active org member of `target_org_id` + matching `public.projects` | Schema `USAGE` & function `EXECUTE`: **revoked from `PUBLIC` & `anon`**; granted to `authenticated`, `service_role` |
| `public.release_belongs_to_project_and_org(uuid, uuid, uuid)` | **Dropped** | N/A | N/A | Does not exist (`404 PGRST202` on PostgREST RPC) |

*Note on `authenticated` grant necessity:* PostgreSQL evaluates RLS `WITH CHECK` predicates under the invoking caller role (`authenticated`). Keeping `USAGE` on `private` and `EXECUTE` on `private.*` for `authenticated` + `service_role` preserves legitimate `public.releases` and `public.post_release_verifications` DML while preventing PostgREST RPC exposure and blocking direct cross-tenant oracle behavior inside the function body itself.

---

## 5. Four-Table Policy Remediation Matrix (`P83A-FIND-02`)

| Table | Policies Updated | Org Alignment & Active Membership | Personal Workspace Semantics | Symmetric `UPDATE WITH CHECK` & Linked FKs |
| :--- | :--- | :--- | :--- | :--- |
| `public.project_environments` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` | `organization_id IS NOT NULL AND is_org_member(organization_id)` (or `is_org_owner_or_admin` on `DELETE`) + `projects.organization_id = organization_id` | `organization_id IS NULL AND projects.organization_id IS NULL AND projects.created_by = jwt.sub` | Explicit `WITH CHECK` on `UPDATE`; validates `source_id` (`project_sources`) and `credential_id` (`credential_records`, strictly org-matched) |
| `public.project_sources` | `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `ALL` (`TO service_role`) | `organization_id IS NOT NULL AND is_org_member(organization_id) + projects.organization_id = organization_id` | `organization_id IS NULL AND projects.organization_id IS NULL AND projects.created_by = jwt.sub` | Explicit `WITH CHECK` on `UPDATE`; service-role policy scoped `TO service_role` |
| `public.fix_remediations` | `SELECT`, `INSERT`, `UPDATE`, `ALL` (`TO service_role`) | `organization_id IS NOT NULL AND is_org_member(organization_id) + projects.organization_id = organization_id` | `organization_id IS NULL AND projects.organization_id IS NULL AND projects.created_by = jwt.sub` | Explicit `WITH CHECK` on `UPDATE`; validates `issue_id`, `test_run_id`, `campaign_id`, and `diagnosis_id` alignment |
| `public.qa_campaigns` | `SELECT`, `INSERT`, `UPDATE`, `ALL` (`TO service_role`) | `organization_id IS NOT NULL AND is_org_member(organization_id) + projects.organization_id = organization_id` | `organization_id IS NULL AND projects.organization_id IS NULL AND projects.created_by = jwt.sub` | Explicit `WITH CHECK` on `UPDATE`; validates `test_run_id` alignment |

---

## 6. Directly Connected Integrity Fixes

- **`P83A-FIND-03` (`public.post_release_verifications.deployment_id`):** Kept `TEXT NOT NULL` type intact to preserve non-UUID external deployment identifiers (`'dep-456'`, `'vercel-dpl-external-84'`), and enforced `private.deployment_matches_project_and_org(deployment_id, project_id, organization_id)` in `INSERT` and `UPDATE` `WITH CHECK`: whenever `deployment_id` is a UUID matching a row in `public.deployments`, its `project_id` and `organization_id` must match the verification row.
- **`P83A-FIND-04` (`deployments`, `test_runs`, `release_scores`):**
  - Updated `public.deployments` `"Users can view deployments in their workspace"` (`SELECT`) to enforce `p.organization_id = deployments.organization_id` and `p.organization_id IS NULL AND p.created_by = (auth.jwt() ->> 'sub')`.
  - Updated `public.test_runs` `"Members can view test runs"` (`SELECT`) to enforce `p.organization_id = test_runs.organization_id` and `p.organization_id IS NULL AND p.created_by = (auth.jwt() ->> 'sub')`.
  - Updated `public.release_scores` `"Members can view scores"` (`SELECT`) to enforce `tr.organization_id IS NOT DISTINCT FROM release_scores.organization_id`.
- **`P83A-FIND-05` (Privilege Hardening):**
  - Recreated 6 service-role-only policies (`credential_secrets`, `credential_rotations`, `human_approvals`, `project_sources`, `qa_campaigns`, `fix_remediations`) `TO service_role` instead of `TO public`.
  - Revoked `TRUNCATE, TRIGGER, REFERENCES` from `PUBLIC, anon, authenticated` across all 19 audited tables.
  - Revoked `INSERT, UPDATE, DELETE` from `PUBLIC, anon` on backend-only / append-only tables (`credential_secrets`, `credential_rotations`, `credential_access_logs`, `release_scores`, `release_decisions`) while retaining `anon` `SELECT` privilege (with RLS returning `0` rows) so PostgREST unauthenticated reads return `[]` rather than breaking expected client/test semantics.
  - Revoked `EXECUTE` from `PUBLIC, anon` on trigger functions `public.check_project_ownership_transition()` and `public.set_updated_at()`, while intentionally retaining `anon` `EXECUTE` on `public.is_org_member` / `public.is_org_owner_or_admin` / `public.clerk_user_id` because `TO public` table policies evaluate them on `anon` `SELECT` queries.

---

## 7. Migration-History Investigation and Decision (`P83A-FIND-06`)

1. **Exact Migration Source Files:** Inspected `supabase/migrations/20261130000000_rls_tenant_boundary_remediation.sql` (394 lines) and `supabase/migrations/20261202000000_rls_project_organization_alignment_remediation.sql` (1,078 lines), plus new `supabase/migrations/20261202000001_rls_rpc_and_related_table_hardening.sql`.
2. **Live Schema Effects & Application Completeness:** Direct `pg_policies`, `pg_proc`, and `pg_trigger` checks confirmed all statements from `20261130000000` (10 policies + `check_project_ownership_transition` + `trg_check_project_ownership_transition`) and `20261202000000` (30 policies + `public.release_belongs_to_project_and_org`, now superseded by `private.release_belongs_to_project_and_org` in `20261202000001`) applied cleanly with zero missing artifacts.
3. **Replay Safety Analysis:**
   - `20261130000000` uses `DROP POLICY IF EXISTS`, `CREATE OR REPLACE FUNCTION`, and `DROP TRIGGER IF EXISTS` with zero destructive DDL; it is idempotent when run alone, though it lacks an outer `BEGIN; ... COMMIT;` wrapper.
   - `20261202000000` wraps its SQL in explicit `BEGIN; ... COMMIT;` statements, which can interact awkwardly with Supabase CLI's transaction wrapper, and replaying `20261202000000` *after* `20261202000001` would temporarily recreate `public.release_belongs_to_project_and_org` and revert `releases`/`post_release_verifications`/`release_scores`.
4. **Decision Taken:** Left `supabase_migrations.schema_migrations` **unchanged** (`20260930000000` remains the latest recorded CLI entry; `20261130000000`, `20261202000000`, and `20261202000001` were applied via `psql -v ON_ERROR_STOP=1` and verified idempotent). No manual rows were inserted into `schema_migrations`, no `supabase db reset` was executed, and no `supabase migration up` / `db push` was run against drifted state.
5. **Workflow Impact & Explicit Recovery Procedure for Review:** Running `supabase migration up` or `supabase db push` locally right now would treat `20261130000000`, `20261202000000`, and `20261202000001` as pending (`"remote": ""` in `supabase migration list --local`). After operator review of live schema parity against the SQL files, reconcile local CLI history explicitly using:
   ```powershell
   npx supabase migration repair --status applied 20261130000000 20261202000000 20261202000001 --local
   npx supabase migration list --local
   ```
   (For staging/production environments where `20261130000000`–`20261202000001` have *not* yet been applied via `psql`, normal chronological `supabase db push` applies all three in order cleanly without needing `repair`.)

---

## 8. New Regression Scenarios (Scenarios 33–38)

Added to `frontend/tests/supabase_tenant_isolation.integration.test.ts` (plus `project_sources`, `fix_remediations`, and `issue_remediation_analyses` lifecycle tracking in `TestFixtureRegistry`):

- **Scenario 33 (`P83A-FIND-01`):** Proves `POST /rest/v1/rpc/release_belongs_to_project_and_org` returns identical `404 PGRST202` for `anon`, Tenant A (on both Tenant A and Tenant B releases), non-member User C, and User D; `Accept-Profile: private` returns `406 PGRST106`; positive org & personal `releases` `INSERT`/`UPDATE` with `previous_release_id` succeed cleanly without `42P17`; User D is blocked from reading or chaining User C's personal release.
- **Scenario 34 (`P83A-FIND-02`):** Tests positive org & personal workflows plus cross-tenant `INSERT`/`UPDATE`/`DELETE`/`SELECT`, `NULL`-org on org projects, cross-tenant `source_id`/`credential_id` FK rejection, and User D personal isolation across `project_environments` and `project_sources`.
- **Scenario 35 (`P83A-FIND-02`):** Tests positive org & personal workflows plus cross-tenant `INSERT`/`UPDATE`/`SELECT`, `NULL`-org on org projects, cross-tenant `issue_id`/`test_run_id`/`campaign_id` FK checks, and User D personal isolation across `qa_campaigns` and `fix_remediations`.
- **Scenario 36 (`P83A-FIND-03`):** Proves `post_release_verifications` accepts both aligned `depAId` UUID and external non-UUID `'vercel-dpl-external-84'`, while rejecting Tenant B's `depBId` UUID on both `INSERT` and `UPDATE` (`42501`).
- **Scenario 37 (`P83A-FIND-04`):** Proves `deployments` `SELECT`, `test_runs` `SELECT`, and `release_scores` `SELECT` hide mismatched `(orgA, projB)`, `(null, projA)`, and mismatched `test_run_id` rows while returning aligned rows.
- **Scenario 38 (`P83A-FIND-05` & Inactive Membership):** Proves `anon` writes fail (`42501`) on `credential_secrets` and `release_scores`, `anon` `SELECT` returns `[]` without error on client tables, and `suspended` Org A membership is denied read/write access on `project_environments`, `project_sources`, `qa_campaigns`, `fix_remediations`, and `test_runs`.

---

## 9. Exact Verification & Test Results

- **PostgreSQL Provenance:** `http://127.0.0.1:54321` (`Local: true`), database `postgres`, `PostgreSQL 17.6 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 15.2.0, 64-bit`, image `public.ecr.aws/supabase/postgres:17.6.1.165`.
- **Real PostgreSQL Integration Suite (`pnpm run test:rls:isolated -- --local`):**
  - `Test Files  1 passed (1)` | **`Tests  38 passed (38)`** (`0` failed, `0` skipped, Duration `7.14s`, tests `5.10s`).
- **Supporting Unit & Domain Security Tests:**
  `pnpm --filter frontend test tests/supabase_rls_preflight.test.ts tests/isolated_rls_runner.test.ts tests/credentials_ui.test.ts tests/release_gates.test.ts tests/release_ui.test.ts tests/post_release_ui.test.ts tests/prompt_52_security_data_integrity.test.ts tests/normalized_api_authorization_tenant_isolation.test.ts tests/authz.test.ts`
  - `Test Files  9 passed (9)` | **`Tests  151 passed (151)`** (`0` failed, `0` skipped; `supabase_rls_preflight.test.ts`: `48`, `isolated_rls_runner.test.ts`: `14`, `credentials_ui.test.ts`: `12`, `release_gates.test.ts`: `7`, `release_ui.test.ts`: `4`, `post_release_ui.test.ts`: `3`, `prompt_52_security_data_integrity.test.ts`: `14`, `normalized_api_authorization_tenant_isolation.test.ts`: `27`, `authz.test.ts`: `22`).
- **Monorepo Typecheck (`pnpm -r run typecheck`):** Exited `0` (`worker typecheck: Done`, `frontend typecheck: Done`).
- **Targeted ESLint (`pnpm --filter frontend exec eslint tests/supabase_tenant_isolation.integration.test.ts tests/helpers/supabase_rls_preflight.ts tests/supabase_rls_preflight.test.ts`):** Exited `0` (`0` errors, `0` warnings).
- **Frontend Production Build (`pnpm --filter frontend run build`):** Exited `0` (`✓ Compiled successfully in 5.1s`, `Finished TypeScript in 11.0s`, `66/66` static pages generated). Note: a Next.js build verifies compilation/bundling only and does **not** verify database RLS policies.
- **Fixture Cleanup:** `TestFixtureRegistry.cleanup()` and `verifyCleanedUp()` passed across all 27 tracked categories; direct post-run `psql` counts confirmed `0` lingering test rows across all 14 emptied tables (`projects` holds only the 2 pre-existing unrelated rows from `2026-11-23 15:22:29`).

---

## 10. Remaining Untested Tables and Risks

Out of **55** tables in schema `public`, **26** tables now have real PostgreSQL multi-tenant RLS regression coverage in `frontend/tests/supabase_tenant_isolation.integration.test.ts`. The remaining **29** tables remain outside the automated RLS integration suite:

- **Notifications & Subscriptions:** `notifications`, `notification_deliveries`, `notification_delivery_attempts`, `notification_incident_events`, `notification_subscriptions`, `notification_suppressions`, `activity_events`, `profiles`.
- **Fix Agent & Issue Telemetry:** `fix_evidence`, `issue_occurrences`, `issue_remediation_analyses`, `autonomous_decisions`, `autonomous_events`.
- **QA Campaigns, Signals & Ingestion:** `qa_campaign_tasks`, `qa_feedback_memory`, `qa_history_signals`, `qa_trigger_decisions`, `production_signals`, `signal_correlations`, `change_analyses`, `cicd_gate_results`, `cicd_webhook_events`, `source_health_observations`, `source_snapshots`, `deployment_events`, `deployment_snapshots`, `test_evidence`, `reports`, `ai_insights`.

---

## 11. Production Isolation Confirmation

Production Supabase (`vycrimzpywqyjhtvvuax.supabase.co`), `sculra.com`, and `api.sculra.com` were never queried, connected to, or modified. All migrations and integration tests ran exclusively against the local Docker stack (`http://127.0.0.1:54321` / `127.0.0.1:54322`).

---

## 12. Recommended Next Security Milestone

**Prompt 85 — Tier 3–5 Signal, Notification & Execution Evidence RLS Hardening + Migration Reconciliation:**
1. Audit and harden RLS policies (project/org equality, `NULL`-org rules, active membership via `is_org_*`, symmetric `UPDATE WITH CHECK`, and `TO service_role` scoping) across the remaining **29** untested `public` tables — prioritizing `fix_evidence`, `issue_remediation_analyses`, `production_signals`, `signal_correlations`, `deployment_snapshots`, `deployment_events`, `qa_campaign_tasks`, and `test_evidence`.
2. Expand `supabase_tenant_isolation.integration.test.ts` to cover those remaining tables.
3. Review and execute local CLI migration history reconciliation (`supabase migration repair`) prior to staging/production rollout.
