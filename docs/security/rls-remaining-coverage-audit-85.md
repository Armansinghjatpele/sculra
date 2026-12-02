# CI Reliability, Local Migration-History Reconciliation & Remaining RLS Coverage Audit (Prompt 85)

**Document Version:** 1.0.0  
**Date:** December 2, 2026  
**Baseline Commit:** `0722222aad496ae8715f8435dc3406486060b420`  
**CI Workflow Fix Commit:** `c5164ca5731578a92007bef97acfedd53c3d0d53`  
**Target Environment:** Local Dedicated Supabase Stack (`http://127.0.0.1:54321`, DB host `127.0.0.1:54322`)  
**PostgreSQL Server:** `PostgreSQL 17.6 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 15.2.0, 64-bit`  
**Docker Container Image:** `public.ecr.aws/supabase/postgres:17.6.1.165` (`supabase_db_sculra`)

---

## 1. Executive Summary

Prompt 85 restored GitHub Actions pnpm dependency installation, safely reconciled the local Supabase migration history (`supabase_migrations.schema_migrations`) to match the live PostgreSQL 17.6 schema, and completed a full catalog and empirical security audit of all **55** `public` tables (**26** integration-tested, **29** previously untested) and all **12** schema functions across `public` and `private`.

Key verified outcomes:

1. **GitHub Actions pnpm Mismatch Fixed (`c5164ca`):** `.github/workflows/ci.yml` (`version: 8` -> `'9.15.4'`) and `.github/workflows/daily-maintenance.yml` (`version: 9` -> `'9.15.4'`) were aligned with `package.json` (`"packageManager": "pnpm@9.15.4"`) and `pnpm-lock.yaml` (`lockfileVersion: '9.0'`). In live GitHub Actions run `46905824745` (`c5164ca`), Steps 1–7 including `Install Dependencies` succeeded, cleanly unblocking the pipeline to reach Step 8 (`Run ESLint`), where CI failed honestly on **5** pre-existing `react/no-children-prop` errors in unrelated UI tests (`frontend/tests/core_routes_stability.test.tsx` and `frontend/tests/dashboard.test.tsx`).
2. **Local Migration-History Reconciliation Verified:** After verifying that live PostgreSQL catalog objects already matched migrations `20261130000000`, `20261202000000`, and `20261202000001`, running `npx supabase migration repair --status applied 20261130000000 20261202000000 20261202000001` against the local stack synchronized all **29** migrations (`20260826000000`–`20261202000001`) with `0` pending migrations and unchanged schema counts (`55` tables, `141` policies, `12` functions). Production Supabase was never queried or modified.
3. **Empirically Confirmed Critical & High Security Findings Across Untested Surface:**
   - **`P85-FIND-01` (`Critical`):** Three `SECURITY DEFINER` worker execution RPCs in `public` (`acquire_execution_job`, `heartbeat_execution_job`, `fail_exhausted_stale_jobs`) retain `EXECUTE` privileges for `anon` and `authenticated` and have no internal authorization checks. An unauthenticated `anon` client calling `/rest/v1/rpc/acquire_execution_job` hijacked Tenant B's queued `test_runs` row, mutated `status` to `'running'`, overwrote `worker_id`, and exfiltrated `project_id`, `organization_id`, and `target_url`.
   - **`P85-FIND-02` (`Critical`):** `deployment_events` `INSERT` policy (`"Members can create deployment events"`) includes `OR (organization_id IS NULL) OR (project_id IS NULL)`. Both unauthenticated `anon` and authenticated cross-tenant `Tenant A` inserted poisoned `deployment_events` rows targeting Tenant B's `project_id` with `organization_id = null`, and `Tenant B` immediately read both injected rows.
   - **`P85-FIND-03` (`High`):** `deployment_snapshots` validates `project_id` on `INSERT`/`UPDATE` without verifying `organization_id = projects.organization_id`, while `SELECT` grants access via `OR (organization_id IN (...))`. `Tenant A` inserted `(project_id = projA, organization_id = orgB)`, and `Tenant B` read Tenant A's snapshot via `SELECT`.
   - **`P85-FIND-04` (`High`):** `issue_remediation_analyses`, `autonomous_decisions`, `autonomous_events`, `source_snapshots`, and `notification_subscriptions` allow authenticated `Tenant A` members to insert records referencing Tenant B's `project_id` (and foreign `issue_id` / `project_source_id`).
   - **`P85-FIND-05` (`Medium`):** `production_signals`, `signal_correlations`, `qa_feedback_memory`, and `qa_trigger_decisions` allow `Tenant A` to insert rows with `project_id = projA` and spoofed `organization_id = orgB`.
   - **Additional Hardening Items (`P85-FIND-06`–`P85-FIND-10`):** `test_evidence` missing `test_run_id` project alignment (`Medium`), **19** remaining `{public}` service-role `ALL` policies (`Medium`), indirect `organization_memberships` `status = 'active'` reliance (`Low`), and **36** public tables retaining full default `anon`/`authenticated` grants including `TRUNCATE`, `TRIGGER`, and `REFERENCES` (`Low`).
4. **Launch-Readiness Assessment:** Sculra is **not** launch-ready from a database isolation standpoint until `P85-FIND-01` through `P85-FIND-07` are remediated in a dedicated migration and covered by automated real PostgreSQL regression tests.

---

## 2. Baseline & Environment Provenance

| Property | Verified Baseline Value |
| :--- | :--- |
| Git Branch / Baseline HEAD | `main` at `0722222aad496ae8715f8435dc3406486060b420` (clean tree) |
| Node.js Version | `v24.16.0` |
| pnpm CLI Version | `9.15.4` |
| Root `package.json` `packageManager` | `"pnpm@9.15.4"` (`engines.pnpm`: `>=8.0.0`) |
| `pnpm-lock.yaml` Tracked & Version | Tracked (`pnpm-lock.yaml`), `lockfileVersion: '9.0'` |
| `pnpm install --frozen-lockfile` | Exited `0` (`Already up to date`, `Done in 3.7s`) |
| Local Supabase API URL | `http://127.0.0.1:54321` |
| Local PostgreSQL Endpoint | `127.0.0.1:54322` (database `postgres`) |
| PostgreSQL Server Version | `PostgreSQL 17.6 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 15.2.0, 64-bit` |
| PostgreSQL Docker Image | `public.ecr.aws/supabase/postgres:17.6.1.165` (`supabase_db_sculra`) |

---

## 3. CI Reliability Fix & Live Pipeline Verification

### 3.1 Root Cause of Prior CI Failure (`46899678157`)

Inspecting GitHub Actions run `46899678157` (job `143525505098`, `Verify & Build`) on baseline commit `0722222`:

- Steps 1–6 (`Set up job`, `Checkout Repository`, `Setup Node.js`, `Install pnpm`, `Get pnpm cache directory`, `Setup pnpm cache`) succeeded.
- Step 7 (`Install Dependencies`, running `pnpm install --frozen-lockfile`) failed at `2026-12-02T14:11:25Z`.
- Steps 8–11 (`Run ESLint`, `Run Type Check`, `Run Vitest Checks`, `Build Packages`) were skipped.
- Root cause: `.github/workflows/ci.yml` configured `pnpm/action-setup@v3` with `version: 8`, whereas `package.json` declares `"packageManager": "pnpm@9.15.4"` and `pnpm-lock.yaml` uses `lockfileVersion: '9.0'`. Similarly, `.github/workflows/daily-maintenance.yml` configured coarse `version: 9` instead of exact `'9.15.4'`.

### 3.2 Changes Committed Separately (`c5164ca`)

- Updated `.github/workflows/ci.yml` (`pnpm/action-setup@v3` `version: 8` -> `version: '9.15.4'`).
- Updated `.github/workflows/daily-maintenance.yml` (`pnpm/action-setup@v3` `version: 9` -> `version: '9.15.4'`).
- Committed separately in `c5164ca5731578a92007bef97acfedd53c3d0d53` (`ci: align GitHub Actions pnpm version with 9.15.4`) and pushed to `origin/main`.

### 3.3 Post-Fix GitHub Actions & Vercel Evidence

- **GitHub Actions Run `46905824745` (`c5164ca`, job `143547589149`):**
  - Steps 1–7 (`Set up job`, `Checkout Repository`, `Setup Node.js`, `Install pnpm`, `Get pnpm cache directory`, `Setup pnpm cache`, `Install Dependencies`): **`success`**.
  - Step 8 (`Run ESLint`): **`failure`** (Steps 9–11 `Run Type Check`, `Run Vitest Checks`, `Build Packages` skipped).
  - *Note:* Unauthenticated GitHub Actions job-log downloads returned HTTP 403 (`Must have admin rights to Repository`), and `gh` CLI is not installed locally; reproducing the exact CI command `pnpm lint` locally established the exact failure: `worker lint` (`tsc --noEmit`) passed (`Done`), while `frontend lint` (`eslint`) exited `1` with `274 problems (5 errors, 269 warnings)` — specifically **5** pre-existing `react/no-children-prop` errors in `frontend/tests/core_routes_stability.test.tsx` (`284:9`, `295:9`, `306:9`) and `frontend/tests/dashboard.test.tsx` (`85:9`, `86:21`). These pre-existing UI test errors were left intact in Prompt 85 rather than masked.
- **Vercel Deployment Status (`c5164ca`):** GitHub Deployments API reported `c5164ca Production -> success (Deployment has completed)`.

---

## 4. Local Migration-History Reconciliation (`P83A-FIND-06`)

### 4.1 Pre-Repair Live Catalog Verification

Before repairing `supabase_migrations.schema_migrations`, live inspection of `supabase_db_sculra` confirmed all schema changes from `20261130000000`, `20261202000000`, and `20261202000001` were already present (`55` public tables, `141` policies, `12` functions, legacy policies/functions absent).

### 4.2 CLI Reconciliation Executed

```powershell
npx supabase migration repair --status applied 20261130000000 20261202000000 20261202000001
```

- Target explicitly confirmed as `local stack (127.0.0.1:54322)`.
- Result JSON: `{"versions":["20261130000000","20261202000000","20261202000001"],"status":"applied",...}`.
- `npx supabase migration list --local` confirmed all **29** migrations (`20260826000000` through `20261202000001`) aligned (`local == remote`) with `0` pending.
- Live schema counts immediately after repair remained identical: `tbl_cnt = 55 | pol_cnt = 141 | fn_cnt = 12`. No `supabase db reset`, volume deletion, manual `INSERT`, or production CLI call occurred.

---

## 5. Complete 55-Table `public` Schema Inventory & Classification

Every table in schema `public` has `rowsecurity = true` (`rls = t`), `relforcerowsecurity = false` (`force_rls = f`), owner `postgres`, and a verified total of **141** RLS policies across **55** tables (**26** integration-tested in `frontend/tests/supabase_tenant_isolation.integration.test.ts`; **29** previously untested). Across the 55 tables, **19** policies granting full service-role access remain scoped `TO {public}` (`P85-FIND-07`), and **36** tables still carry full default grants (`DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE`) for `anon` (`P85-FIND-09`), whereas **19** tables have tightened `anon` ACLs.

| # | Table (`public.*`) | RLS / Force | Policies | `{public}` Service Policy? | `anon` ACL State | In 26-Table RLS Suite? | Audit Finding / Classification |
| :-: | :--- | :---: | :-: | :---: | :--- | :---: | :--- |
| 1 | `activity_events` | `t / f` | 1 | No (omits SR policy; SR bypasses RLS) | Full (`arwdDxt`) | No | Defense-in-Depth (`P85-FIND-06`/`09`): `SELECT` org or `org IS NULL AND clerk_user_id = sub`; omits explicit `p` check / excess ACLs |
| 2 | `ai_insights` | `t / f` | 1 | No (omits SR policy) | Full (`arwdDxt`) | No | Defense-in-Depth (`P85-FIND-06`/`09`): `SELECT` personal fallback joins `projects` without explicit `p.organization_id IS NULL` |
| 3 | `autonomous_decisions` | `t / f` | 3 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | **High (`P85-FIND-04`)** + `P85-FIND-07`/`09`: `INSERT` accepts cross-tenant `project_id` under `orgA`; `{public}` SR policy |
| 4 | `autonomous_events` | `t / f` | 3 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | **High (`P85-FIND-04`)** + `P85-FIND-07`/`09`: `INSERT` accepts cross-tenant `project_id` under `orgA`; `{public}` SR policy |
| 5 | `change_analyses` | `t / f` | 2 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | `P85-FIND-06`/`07`/`09`: `SELECT` personal fallback omits `p.organization_id IS NULL`; `{public}` SR policy |
| 6 | `cicd_gate_results` | `t / f` | 2 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | `P85-FIND-06`/`07`/`09`: `SELECT` personal fallback omits `p.organization_id IS NULL`; `{public}` SR policy |
| 7 | `cicd_webhook_events` | `t / f` | 2 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | `P85-FIND-06`/`07`/`09`: `SELECT` personal fallback omits `p.organization_id IS NULL`; `{public}` SR policy |
| 8 | `credential_access_logs` | `t / f` | 2 | No (`{service_role}`) | Tightened (`SELECT`) | **Yes** | Covered (`SELECT` admin/owner, `INSERT` `service_role`) |
| 9 | `credential_records` | `t / f` | 4 | No | Tightened (`arwd`) | **Yes** | Covered (`INSERT`/`UPDATE`/`DELETE`/`SELECT` org-scoped) |
| 10 | `credential_rotations` | `t / f` | 2 | No (`{service_role}`) | Tightened (`SELECT`) | **Yes** | Covered (`SELECT` admin/owner, `ALL` `service_role`) |
| 11 | `credential_secrets` | `t / f` | 1 | No (`{service_role}`) | Tightened (`SELECT`) | **Yes** | Covered (`service_role` `ALL` only; client `SELECT`/`WRITE` denied) |
| 12 | `deployment_events` | `t / f` | 2 | No | Full (`arwdDxt`) | No | **Critical (`P85-FIND-02`)** + `P85-FIND-08`/`09`: `INSERT` `WITH CHECK` allows `anon` & `Tenant A` via `OR organization_id IS NULL OR project_id IS NULL` |
| 13 | `deployment_snapshots` | `t / f` | 3 | No | Full (`arwdDxt`) | No | **High (`P85-FIND-03`)** + `P85-FIND-08`/`09`/`10`: `INSERT`/`UPDATE` omit `organization_id = p.organization_id` while `SELECT` exposes `OR organization_id IN (...)` |
| 14 | `deployments` | `t / f` | 3 | No | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 83/84) |
| 15 | `fix_evidence` | `t / f` | 3 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | `P85-FIND-06`/`07`/`09`: inherits `fix_remediations`; personal branch omits explicit `p.organization_id IS NULL`; `{public}` SR policy |
| 16 | `fix_remediations` | `t / f` | 4 | No (`{service_role}`) | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 84) |
| 17 | `human_approvals` | `t / f` | 4 | No (`{service_role}`) | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 81–84) |
| 18 | `issue_occurrences` | `t / f` | 2 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | `P85-FIND-06`/`07`/`08`/`09`/`10`: `{public}` SR policy; `SELECT` personal branch omits `p.organization_id IS NULL`; uses `clerk_user_id()` |
| 19 | `issue_remediation_analyses` | `t / f` | 4 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | **High (`P85-FIND-04`)** + `P85-FIND-07`/`09`: `INSERT`/`UPDATE` accept cross-tenant `project_id`/`issue_id` under `orgA`; `{public}` SR policy |
| 20 | `issues` | `t / f` | 1 | No | Full (`arwdDxt`) | **Yes** | Covered (`SELECT`); Low `P85-FIND-09` full ACLs remain |
| 21 | `notification_deliveries` | `t / f` | 2 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | `P85-FIND-07`/`09`: `SELECT` owner/admin + active status OR `recipient_id = sub`; `{public}` SR policy |
| 22 | `notification_delivery_attempts` | `t / f` | 2 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | `P85-FIND-07`/`09`: joins `notification_deliveries`; `{public}` SR policy |
| 23 | `notification_incident_events` | `t / f` | 2 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | `P85-FIND-06`/`07`/`09`: `SELECT` joins `notification_incidents` with `OR project_id IN (SELECT id FROM projects WHERE created_by = sub)` lacking `organization_id IS NULL` |
| 24 | `notification_incidents` | `t / f` | 3 | **Yes** (`ALL`) | Full (`arwdDxt`) | **Yes** | `UPDATE` tested & hardened (Prompt 81); `P85-FIND-06`/`07`/`09` (`SELECT` project fallback omits `organization_id IS NULL`; `{public}` SR policy) |
| 25 | `notification_preferences` | `t / f` | 2 | **Yes** (`ALL`) | Full (`arwdDxt`) | **Yes** | Covered (`clerk_user_id = sub`); `P85-FIND-07`/`09` (`{public}` SR policy, full ACLs) |
| 26 | `notification_subscriptions` | `t / f` | 2 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | **High (`P85-FIND-04`)** + `P85-FIND-07`/`09`: `ALL` checks only `clerk_user_id = sub`, permitting arbitrary foreign `organization_id`/`project_id`; `{public}` SR policy |
| 27 | `notification_suppressions` | `t / f` | 2 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | `P85-FIND-07`/`09`: `SELECT` active owner/admin; `{public}` SR policy |
| 28 | `notifications` | `t / f` | 3 | No (`{service_role}`) | Full (`arwdDxt`) | No | Low (`P85-FIND-09`/`10`): `INSERT` `TO {service_role}`; `SELECT`/`UPDATE` `clerk_user_id` (`UPDATE` reassignment rejected `42501`) |
| 29 | `organization_memberships` | `t / f` | 4 | No | Full (`arwdDxt`) | **Yes** | Covered (`is_org_member` / `is_org_owner_or_admin`); Low `P85-FIND-09` full ACLs |
| 30 | `organizations` | `t / f` | 1 | No | Full (`arwdDxt`) | **Yes** | Covered (`SELECT`); Low `P85-FIND-09` full ACLs |
| 31 | `post_release_verifications` | `t / f` | 3 | No | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 83/84) |
| 32 | `production_signals` | `t / f` | 3 | No | Full (`arwdDxt`) | No | **Medium (`P85-FIND-05`)** + `P85-FIND-08`/`09`/`10`: `INSERT`/`UPDATE` permit spoofed `organization_id = orgB` under `projA` |
| 33 | `profiles` | `t / f` | 2 | No | Full (`arwdDxt`) | No | Low (`P85-FIND-09`): `SELECT`/`UPDATE` `clerk_user_id = sub`; PostgreSQL enforces `USING` on `UPDATE` |
| 34 | `project_environments` | `t / f` | 4 | No | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 84) |
| 35 | `project_sources` | `t / f` | 5 | No (`{service_role}`) | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 84) |
| 36 | `projects` | `t / f` | 4 | No | Full (`arwdDxt`) | **Yes** | Covered (hardened Prompt 81); Low `P85-FIND-09` full ACLs |
| 37 | `qa_campaign_tasks` | `t / f` | 2 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | `P85-FIND-06`/`07`/`09`: `SELECT` personal branch omits `p.organization_id IS NULL`; `{public}` SR policy |
| 38 | `qa_campaigns` | `t / f` | 4 | No (`{service_role}`) | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 84) |
| 39 | `qa_feedback_memory` | `t / f` | 2 | No | Full (`arwdDxt`) | No | **Medium (`P85-FIND-05`)** + `P85-FIND-08`/`09`/`10`: `INSERT` permits spoofed `organization_id = orgB` under `projA` |
| 40 | `qa_history_signals` | `t / f` | 2 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | `P85-FIND-06`/`07`/`09`: `SELECT` personal branch omits `p.organization_id IS NULL`; `{public}` SR policy |
| 41 | `qa_trigger_decisions` | `t / f` | 2 | No | Full (`arwdDxt`) | No | **Medium (`P85-FIND-05`)** + `P85-FIND-08`/`09`/`10`: `INSERT` permits spoofed `organization_id = orgB` under `projA` |
| 42 | `release_checks` | `t / f` | 3 | No | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 83) |
| 43 | `release_decisions` | `t / f` | 2 | No | Tightened (`SELECT`) | **Yes** | Covered (hardened Prompt 83) |
| 44 | `release_gate_approvals` | `t / f` | 3 | No | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 83) |
| 45 | `release_gate_decisions` | `t / f` | 3 | No | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 83) |
| 46 | `release_gate_policies` | `t / f` | 3 | No | Full (`arwdDxt`) | **Yes** | Covered (hardened Prompt 81); Low `P85-FIND-09` full ACLs |
| 47 | `release_impacts` | `t / f` | 3 | No | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 83) |
| 48 | `release_scores` | `t / f` | 1 | No | Tightened (`SELECT`) | **Yes** | Covered (hardened Prompt 83/84) |
| 49 | `releases` | `t / f` | 3 | No | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 83/84) |
| 50 | `reports` | `t / f` | 1 | No (omits SR policy) | Full (`arwdDxt`) | No | `P85-FIND-06`/`09`: `SELECT` personal fallback omits `p.organization_id IS NULL` |
| 51 | `signal_correlations` | `t / f` | 2 | No | Full (`arwdDxt`) | No | **Medium (`P85-FIND-05`)** + `P85-FIND-08`/`09`/`10`: `INSERT` permits spoofed `organization_id = orgB` under `projA` |
| 52 | `source_health_observations` | `t / f` | 3 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | `P85-FIND-06`/`07`/`09`: inherits `project_sources`; personal branch omits `p.organization_id IS NULL`; `{public}` SR policy |
| 53 | `source_snapshots` | `t / f` | 3 | **Yes** (`ALL`) | Full (`arwdDxt`) | No | **High (`P85-FIND-04`)** + `P85-FIND-07`/`09`: `INSERT` accepts cross-tenant `project_id`/`project_source_id` under `orgA`; `{public}` SR policy |
| 54 | `test_evidence` | `t / f` | 3 | No | Full (`arwdDxt`) | No | **Medium (`P85-FIND-06`)** + `P85-FIND-09`: `INSERT`/`SELECT`/`DELETE` validate `project_id` on `projects` but omit `test_run_id` project alignment |
| 55 | `test_runs` | `t / f` | 3 | No | Tightened (`arwd`) | **Yes** | Covered (hardened Prompt 81–84) |

*(Abbreviations: SR = `service_role`; `arwdDxt` = `INSERT, SELECT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER` for `anon`/`authenticated`; `arwd` = `DELETE, INSERT, SELECT, UPDATE` without DDL/trigger/truncate grants.)*

---

## 6. Function & RPC Security Inventory (`public` + `private`)

All **12** live database functions queried from `pg_proc`:

| Schema | Function | `SECDEF` | `search_path` | `anon_exec` | `auth_exec` | `srv_exec` | Security Status |
| :--- | :--- | :---: | :--- | :---: | :---: | :---: | :--- |
| `private` | `deployment_matches_project_and_org(text, uuid, uuid)` | `t` | `public, pg_temp` | `f` | `t` | `t` | Restricted (`private` schema + internal caller authz) |
| `private` | `release_belongs_to_project_and_org(uuid, uuid, uuid)` | `t` | `public, pg_temp` | `f` | `t` | `t` | Restricted (`private` schema + internal caller authz) |
| `public` | `acquire_execution_job(text, integer, text[])` | **`t`** | `public, pg_temp` | **`t`** | **`t`** | `t` | **CRITICAL (`P85-FIND-01`)** — No caller authz; callable by `anon`! |
| `public` | `fail_exhausted_stale_jobs()` | **`t`** | `public, pg_temp` | **`t`** | **`t`** | `t` | **CRITICAL (`P85-FIND-01`)** — No caller authz; callable by `anon`! |
| `public` | `heartbeat_execution_job(uuid, text, text, integer)` | **`t`** | `public, pg_temp` | **`t`** | **`t`** | `t` | **CRITICAL (`P85-FIND-01`)** — No caller authz; callable by `anon`! |
| `public` | `check_project_ownership_transition()` | `t` | `public, pg_temp` | `f` | `t` | `t` | Trigger function (Prompt 81) |
| `public` | `clerk_user_id()` | `f` | *(empty)* | `t` | `t` | `t` | JWT `sub` reader (`INVOKER`) |
| `public` | `get_org_role(uuid)` | `t` | `public, pg_temp` | `t` | `t` | `t` | RLS helper (reads `clerk_user_id()`, active `organization_memberships`) |
| `public` | `is_org_member(uuid)` | `t` | `public, pg_temp` | `t` | `t` | `t` | RLS helper (active `organization_memberships` check) |
| `public` | `is_org_owner_or_admin(uuid)` | `t` | `public, pg_temp` | `t` | `t` | `t` | RLS helper (active `owner`/`admin` check) |
| `public` | `org_id()` | `f` | *(empty)* | `t` | `t` | `t` | JWT `org_id` reader (`INVOKER`) |
| `public` | `set_updated_at()` | `f` | *(empty)* | `f` | `t` | `t` | Trigger function (`anon` revoked in Prompt 84) |

---

## 7. Confirmed Critical & High Findings with Empirical Reproductions

All empirical probes executed strictly against local Supabase (`http://127.0.0.1:54321`) using freshly provisioned disposable tenant fixtures and verified post-run cleanup (`cleanup_lingering_count: 0`).

### 7.1 `P85-FIND-01` (`Critical`) — Unauthenticated `anon` Worker Execution RPC Exposure

- **Affected Functions:** `public.acquire_execution_job`, `public.heartbeat_execution_job`, `public.fail_exhausted_stale_jobs` (defined in `supabase/migrations/20260910000000_execution_reliability.sql`; `SET search_path` added in `supabase/migrations/20260926000000_security_and_data_integrity_fixes.sql`).
- **Root Cause:** `20260926000000_security_and_data_integrity_fixes.sql` set `search_path = public, pg_temp` without revoking `EXECUTE` from `PUBLIC`, `anon`, and `authenticated`, and the PL/pgSQL bodies contain no `(auth.jwt() ->> 'role') = 'service_role'` guard. Because Supabase `pg_default_acl` grants `EXECUTE` on `public` functions to `anon` and `authenticated`, all three `SECURITY DEFINER` (`postgres`, `rolbypassrls = t`) RPCs are exposed over `/rest/v1/rpc/*`. Repository search confirmed only worker execution modules (`worker/src/execution/job-acquirer.ts`, `job-heartbeat.ts`, `job-recovery.ts`) invoke these RPCs.
- **Empirical Evidence (`p85_extra_probes.mjs`):**
  1. Unauthenticated `anon.rpc('acquire_execution_job', { p_worker_id: 'attacker-dd353f3e', p_lease_seconds: 120 })` returned `error: null` and dequeued Tenant B's `queued` `test_runs` row (`5680abe4-e14c-48fa-a347-efd51292e853`), updating `status` -> `'running'` and `worker_id` -> `'attacker-dd353f3e'`, and returning `project_id`, `organization_id`, and `target_url: "https://secret-tenant-b-target.internal/app"`.
  2. `anon.rpc('heartbeat_execution_job', ...)` returned `true` (`error: null`).
  3. `anon.rpc('fail_exhausted_stale_jobs')` executed with `error: null` (`0`).

### 7.2 `P85-FIND-02` (`Critical`) — `deployment_events` Anonymous & Cross-Tenant `INSERT` Bypass

- **Affected Policy:** `public.deployment_events` -> `"Members can create deployment events"` (`INSERT`, `{public}`).
- **Root Cause:** The `WITH CHECK` expression concludes with `OR (organization_id IS NULL) OR (project_id IS NULL)`. Any caller (`anon` or authenticated cross-tenant) specifying `organization_id = null` satisfies `WITH CHECK = true` for any `project_id`! *(Using `Prefer: return=minimal` / omitting `.select()` avoids failing on the stricter `SELECT` policy.)*
- **Empirical Evidence (`p85_empirical_probes.mjs`):**
  - Unauthenticated `anon` inserted into `deployment_events` with `project_id = projBId` and `organization_id = null`: `anon_insert_projB_nullOrg_err: null`, `anon_row_persisted_in_db: true`.
  - Cross-tenant `Tenant A` inserted into `deployment_events` with `project_id = projBId` and `organization_id = null`: `tenantA_insert_projB_nullOrg_err: null`, `tenantA_row_persisted_in_db: true`.
  - `Tenant B` immediately read both forged rows via `SELECT` (`tenantB_reads_injected_count: 2`).

### 7.3 `P85-FIND-03` (`High`) — `deployment_snapshots` Cross-Tenant `organization_id` Spoofing & `SELECT` Leak

- **Affected Policies:** `public.deployment_snapshots` -> `"Members can create deployment snapshots"` (`INSERT`), `"Members can update deployment snapshots"` (`UPDATE`), and `"Users can view deployment snapshots for their organization"` (`SELECT`).
- **Root Cause:** `INSERT` (`WITH CHECK`) and `UPDATE` (`USING`, applied implicitly as `WITH CHECK`) validate `project_id` ownership without requiring `organization_id = projects.organization_id`, while `SELECT` grants read access whenever `organization_id` matches the reader's organization.
- **Empirical Evidence (`p85_empirical_probes.mjs`):**
  - `Tenant A` inserted `(project_id = projAId, organization_id = orgBId)` -> succeeded (`tenantA_insert_projA_orgB: true`).
  - `Tenant B` read Tenant A's cross-tenant snapshot via `SELECT` -> succeeded (`tenantB_cross_tenant_SELECT_leaked: true`).

### 7.4 `P85-FIND-04` (`High`) — Cross-Tenant `project_id` / Foreign FK Injection on Five Tables

- **Affected Policies:**
  - `issue_remediation_analyses` (`"Remediation analyses insert by org members or owners"` & `"update"`): verifies `is_org_member(organization_id)` without checking `projects.organization_id` or `issues.organization_id`.
  - `autonomous_decisions` (`"Autonomous decisions insert by org members or owners"`): verifies `is_org_member(organization_id)` without checking `project_id` (or `campaign_id` / `test_run_id`).
  - `autonomous_events` (`"Autonomous events insert by org members or owners"`): verifies `is_org_member(organization_id)` without checking `project_id` (or `campaign_id` / `test_run_id` / `issue_id` / `remediation_id`).
  - `source_snapshots` (`"Source snapshots insert by org members or owners"`): verifies `is_org_member(organization_id)` without checking `project_id` or `project_source_id`.
  - `notification_subscriptions` (`"Users can manage their own notification subscriptions"`, `ALL`): checks `clerk_user_id = (auth.jwt() ->> 'sub')` only, with no organization membership or project ownership validation.
- **Empirical Evidence (`p85_empirical_probes.mjs`):**
  - `Tenant A` inserted `(organization_id = orgAId, project_id = projBId)` into `issue_remediation_analyses` (with Tenant B's `issBId`), `autonomous_decisions`, `autonomous_events`, and `source_snapshots` (with Tenant B's `srcBId`): all `4` succeeded (`true`).
  - `Tenant A` inserted `(clerk_user_id = userA, organization_id = orgBId, project_id = projBId)` into `notification_subscriptions`: succeeded (`true`).

---

## 8. Confirmed Medium & Low / Defense-in-Depth Findings

1. **`P85-FIND-05` (`Medium`) — Spoofed `organization_id` Accepted on Four Project-Scoped Tables:**
   - `production_signals`, `signal_correlations`, `qa_feedback_memory`, and `qa_trigger_decisions` verify `project_id` via `projects`, ignoring row `organization_id`.
   - Empirically confirmed in `p85_empirical_probes.mjs`: `Tenant A` inserted `(project_id = projAId, organization_id = orgBId)` into all `4` tables (`true`). Unlike `deployment_snapshots`, their `SELECT` policies scope by `project_id` rather than `OR organization_id IN (...)`, preventing cross-tenant `SELECT` leakage. Also `production_signals` `UPDATE` lacks symmetric `organization_id` alignment in `WITH CHECK`.
2. **`P85-FIND-06` (`Medium`) — `test_evidence` Missing `test_run_id` Alignment & Personal-Path Hygiene:**
   - `test_evidence` (`Members can insert/view/delete test evidence`) checks `projects p` for `project_id`, without verifying `test_run_id` belongs to `test_evidence.project_id`.
   - Personal-fallback branches in `SELECT` policies on `ai_insights`, `autonomous_decisions`, `autonomous_events`, `change_analyses`, `cicd_gate_results`, `cicd_webhook_events`, `fix_evidence`, `issue_occurrences`, `issue_remediation_analyses`, `qa_campaign_tasks`, `qa_history_signals`, `reports`, `source_health_observations`, `source_snapshots`, `notification_incidents`, and `notification_incident_events` omit explicit `projects.organization_id IS NULL` inside the subquery (`notification_incidents`/`notification_incident_events` also omit `table.organization_id IS NULL` before `OR project_id IN (...)`). Direct `org` `SELECT` branches also omit explicit `p.organization_id = table.organization_id` parity checks.
3. **`P85-FIND-07` (`Medium`) — 19 Permissive `{public}` Service-Role `ALL` Policies:**
   - Verified `19` tables (`autonomous_decisions`, `autonomous_events`, `change_analyses`, `cicd_gate_results`, `cicd_webhook_events`, `fix_evidence`, `issue_occurrences`, `issue_remediation_analyses`, `notification_deliveries`, `notification_delivery_attempts`, `notification_incident_events`, `notification_incidents`, `notification_preferences`, `notification_subscriptions`, `notification_suppressions`, `qa_campaign_tasks`, `qa_history_signals`, `source_health_observations`, `source_snapshots`) scope service-role `ALL` policies `TO {public}` instead of `TO {service_role}`.
4. **`P85-FIND-08` (`Low / Defense-in-Depth`) — Direct `organization_memberships` Subqueries Without `status = 'active'`:**
   - Legacy policies on `issue_occurrences`, `deployment_events`, `deployment_snapshots`, `production_signals`, `qa_feedback_memory`, `qa_trigger_decisions`, and `signal_correlations` query `organization_memberships` directly instead of calling `is_org_member(...)`. See Section 9 for why this is currently mitigated rather than exploitable.
5. **`P85-FIND-09` (`Low / Defense-in-Depth`) — 36 Public Tables Retain Default `TRUNCATE, TRIGGER, REFERENCES` & `anon` DML Grants:**
   - Confirmed via `information_schema.role_table_grants` (`36` tables with `DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE` for `anon`, `19` tightened). Should be revoked on all remaining tables in Prompt 86.
6. **`P85-FIND-10` (`Low / Defense-in-Depth`) — Legacy `clerk_user_id()` & Omitted Personal-Project Support:**
   - `production_signals`, `qa_feedback_memory`, `qa_trigger_decisions`, `signal_correlations`, and `deployment_snapshots` omit personal workspace (`p.organization_id IS NULL AND p.created_by = ...`) support and rely on `clerk_user_id()`.

---

## 9. Unconfirmed Concerns / Ruled-Out Hypotheses

1. **Suspended Membership Bypass via Subqueries Omitting `status = 'active'` — RULED OUT:**
   - Empirical probes (`p85_empirical_probes.mjs`) tested a `suspended` member of `Org A` against `deployment_snapshots`, `production_signals`, and `issue_occurrences`. All three returned `0` rows (`suspended_SELECT_rows: 0`, `suspended_reads_sigA: false`, `suspended_reads_issue_occurrences: false`) because `organization_memberships`'s own `SELECT` RLS (`is_org_member(organization_id)`) enforces `status = 'active'`. Classified as `Low / Defense-in-Depth` (`P85-FIND-08`).
2. **Self-Reassignment of `notifications.clerk_user_id` via `UPDATE` — RULED OUT:**
   - Policy `"Users can update their own notifications"` defines `USING (clerk_user_id = (auth.jwt() ->> 'sub'))` with `WITH CHECK` empty (`NULL`). PostgreSQL applies `USING` as implicit `WITH CHECK`; `p85_extra_probes.mjs` confirmed `UPDATE notifications SET clerk_user_id = userB` fails with `42501` (`new row violates row-level security policy for table "notifications"`, `updated_rows: 0`). Same semantics govern `profiles` `UPDATE`.
3. **Suspended Creator Reading Org Incidents via `notification_incidents` `SELECT` — RULED OUT:**
   - `p85_extra_probes.mjs` confirmed a `suspended` member who was `created_by` on `Org B`'s project receives `0` rows from `notification_incidents` (`rows: 0`) because `projects` `SELECT` RLS filters out `Org B`'s project inside the `SECURITY INVOKER` subquery. Tightening the subquery with explicit `p.organization_id IS NULL` remains `P85-FIND-06` hygiene.

---

## 10. Safe Audit Harness Improvements

Extended `TestFixtureRegistry` in `frontend/tests/helpers/supabase_rls_preflight.ts` with strictly ID-scoped registration, reverse-dependency `cleanup()`, and `verifyCleanedUp()` support for **15** newly audited operational and evidence tables:

- `notifications`, `notification_subscriptions`, `fix_evidence`, `autonomous_events`, `autonomous_decisions`, `signal_correlations`, `qa_feedback_memory`, `qa_trigger_decisions`, `deployment_events`, `deployment_snapshots`, `production_signals`, `issue_occurrences`, `test_evidence`, `source_health_observations`, `source_snapshots`.

All operations delete strictly by recorded primary-key `id` (preserving any pre-existing database rows) in verified foreign-key reverse topological order.

---

## 11. Exact Verification & Cleanup Evidence

*(All commands below executed against the final workspace state after all edits to `.github/workflows/*.yml`, `frontend/tests/helpers/supabase_rls_preflight.ts`, and this report — except `worker` baseline test output which is noted explicitly as pre-edit since zero files under `worker/` changed.)*

- **Real PostgreSQL RLS Integration Suite (`pnpm run test:rls:isolated -- --local`):**
  - Target: `http://127.0.0.1:54321` (`PostgreSQL 17.6`, `public.ecr.aws/supabase/postgres:17.6.1.165`).
  - Result: **`Test Files  1 passed (1)` | `Tests  38 passed (38)`** (`0` failed, `0` skipped).
- **Preflight & Security Domain Unit Suite (`pnpm --filter frontend test tests/supabase_rls_preflight.test.ts tests/isolated_rls_runner.test.ts tests/prompt_52_security_data_integrity.test.ts`):**
  - Result: **`Test Files  3 passed (3)` | `Tests  76 passed (76)`** (`0` failed, `0` skipped).
- **Full Frontend Unit/Component Suite (`pnpm --filter frontend test`):**
  - Result: **`Test Files  29 passed | 1 skipped (30)` | `Tests  346 passed | 38 skipped (384)`** (`Duration  7.20s`; the `38` skipped tests are `tests/supabase_tenant_isolation.integration.test.ts`, which intentionally skips when `TEST_SUPABASE_URL` is unset and passed `38/38` under `pnpm run test:rls:isolated -- --local`).
- **Monorepo Typecheck (`pnpm typecheck`):** Exited `0` (`frontend typecheck: Done`, `worker typecheck: Done`).
- **Targeted ESLint (`pnpm --filter frontend exec eslint tests/helpers/supabase_rls_preflight.ts`):** Exited `0` (`0` errors, `0` warnings).
- **Full Monorepo ESLint (`pnpm lint`):** `worker lint` passed (`Done`), `frontend lint` exited `1` (`274 problems (5 errors, 269 warnings)`) solely due to the 5 pre-existing `react/no-children-prop` errors in `frontend/tests/core_routes_stability.test.tsx` and `frontend/tests/dashboard.test.tsx`.
- **Full Monorepo Package Build (`pnpm build`):** Exited `0` (`frontend build` `66/66` static pages, `worker build` `tsc` `Done`). *(Verified bundling/types; does not test database policies.)*
- **Pre-Edit Worker Unit Baseline (`pnpm --filter @sculra/worker test` on `0722222`):** `Test Files  1 failed | 96 passed (97)`, `Tests  827 passed | 1 skipped (828)` (`tests/auth_login.test.ts` timed out on a hook under full-suite load, passing `4/4` standalone in `5420ms`).
- **Fixture Cleanup Verification (`docker exec supabase_db_sculra psql`):** Post-run `psql` counts confirmed `0` lingering fixtures in `organizations`, `organization_memberships`, `test_runs`, `deployments`, `deployment_events`, `deployment_snapshots`, `production_signals`, `notification_incidents`, `notifications`, and `notification_subscriptions`, with `projects` holding only the `2` pre-existing unrelated rows.

---

## 12. Required Regression Test Specifications for Next Milestone (Prompt 86)

Prompt 86 must remediate `P85-FIND-01` through `P85-FIND-07` and add isolated real-PostgreSQL regression scenarios verifying:

1. **Worker Execution RPC Lockout (`P85-FIND-01`):** `anon` and authenticated `Tenant A`/`B`/`C` calls to `/rest/v1/rpc/acquire_execution_job`, `/rest/v1/rpc/heartbeat_execution_job`, and `/rest/v1/rpc/fail_exhausted_stale_jobs` fail with permission denied (`42501`), while `service_role` calls succeed as required by `worker`.
2. **`deployment_events` (`P85-FIND-02`):** `anon` `INSERT` (`return=minimal`) fails (`42501`); `Tenant A` `INSERT` with `(project_id = projB, organization_id = null)`, `(project_id = null, organization_id = orgB)`, or `(project_id = projB, organization_id = orgA)` fails (`42501`); aligned org and personal inserts succeed cleanly.
3. **`deployment_snapshots` (`P85-FIND-03`):** `Tenant A` `INSERT` and `UPDATE` setting `organization_id = orgB` with `project_id = projA` fail (`42501`); `Tenant B` cannot read Tenant A's snapshots; aligned `INSERT`/`UPDATE`/`SELECT` succeed cleanly.
4. **Cross-Tenant `project_id` / Foreign FK Rejection (`P85-FIND-04`):** `Tenant A` `INSERT` (and `UPDATE` where applicable) with `(organization_id = orgA, project_id = projB)` or foreign `issue_id`/`project_source_id` fails (`42501`) on `issue_remediation_analyses`, `autonomous_decisions`, `autonomous_events`, and `source_snapshots`; `Tenant A` cannot subscribe to `(orgB, projB)` in `notification_subscriptions`.
5. **Metadata `organization_id` Spoofing Rejection (`P85-FIND-05`):** `Tenant A` `INSERT`/`UPDATE` with `(project_id = projA, organization_id = orgB)` fails (`42501`) on `production_signals`, `signal_correlations`, `qa_feedback_memory`, and `qa_trigger_decisions`.
6. **`test_evidence` `test_run_id` Alignment (`P85-FIND-06`):** `Tenant A` `INSERT` into `test_evidence` with `(project_id = projA, test_run_id = runB)` fails (`42501`); aligned `test_run_id` succeeds.
7. **Least-Privilege & `TO service_role` Parity (`P85-FIND-07`, `P85-FIND-09`):** `anon` DDL/DML probes and direct table privilege checks confirm `{service_role}` scoping on all 19 remaining policies and revoked `TRUNCATE`/`TRIGGER`/`REFERENCES`/`anon` write grants.

---

## 13. Recommended Next Milestone (Prompt 86)

1. **P0 Migration (`20261202000002_*`):** Revoke `EXECUTE` from `PUBLIC, anon, authenticated` and add explicit `service_role` runtime guards on `acquire_execution_job`, `heartbeat_execution_job`, and `fail_exhausted_stale_jobs` (`P85-FIND-01`); drop `OR organization_id IS NULL OR project_id IS NULL` from `deployment_events` (`P85-FIND-02`); enforce strict project/org/FK equality across `deployment_snapshots`, `issue_remediation_analyses`, `autonomous_decisions`, `autonomous_events`, `source_snapshots`, `notification_subscriptions`, `production_signals`, `signal_correlations`, `qa_feedback_memory`, `qa_trigger_decisions`, and `test_evidence` (`P85-FIND-03`–`P85-FIND-06`).
2. **P1 Policy & ACL Uniformity:** Convert the 19 `{public}` service-role policies to `TO service_role`, align `notification_incidents`/`notification_incident_events` & read-only `SELECT` personal branches with `p.organization_id IS NULL`, replace legacy `organization_memberships` subqueries with `is_org_member(...)`, and tighten default grants on the remaining 36 tables.
3. **CI Lint Follow-up (Separate Engineering Chore):** Fix the 5 pre-existing `react/no-children-prop` ESLint errors in `frontend/tests/core_routes_stability.test.tsx` and `frontend/tests/dashboard.test.tsx` so GitHub Actions `Run ESLint` passes through `Run Vitest Checks` and `Build Packages`.

---

## 14. Production Isolation Confirmation

Production Supabase (`vycrimzpywqyjhtvvuax.supabase.co`), `sculra.com`, and `api.sculra.com` were **never** connected to, queried, migrated, or repaired during any phase of Prompt 85.
