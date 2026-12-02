# Independent Security Audit of Prompt 83 RLS Remediation (Prompt 83A)

**Document Version:** 1.0.0  
**Audit Date:** December 2, 2026  
**Repository / Branch:** `https://github.com/Armansinghjatpele/sculra` (`main`)  
**Audited Commit:** `86fb3d6f48166b8720153f3bd5a1fb01a4b14ee3` (`fix(security): enforce tenant alignment across credentials and releases`)  
**Migration Under Audit:** `supabase/migrations/20261202000000_rls_project_organization_alignment_remediation.sql`  
**Local Supabase API / DB Target:** `http://127.0.0.1:54321` / `127.0.0.1:54322`  
**Verified PostgreSQL Version:** `PostgreSQL 17.6 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 15.2.0, 64-bit`  
**Verified Docker Container / Image:** `supabase_db_sculra` (`public.ecr.aws/supabase/postgres:17.6.1.165`)

---

## 1. Executive Summary

An independent, read-only database and code security audit was conducted against Prompt 83's Row-Level Security (RLS) remediation (`86fb3d6f48166b8720153f3bd5a1fb01a4b14ee3`) on the local PostgreSQL 17.6 stack.

**Key Conclusions:**
- **Original Eight Vulnerabilities & Adjacent Fixes:** All **8** confirmed Prompt 82 vulnerabilities (`P82-VULN-01` through `P82-VULN-08`) and all **3** adjacent Prompt 83 remediations (`post_release_verifications`, `release_scores`, and `organization_memberships.status = 'active'` enforcement) are **verified fixed** in the live local PostgreSQL catalog and pass all **32/32** real PostgreSQL integration scenarios (`0` failed, `0` skipped).
- **One New Confirmed Vulnerability in Prompt 83 (`P83A-FIND-01`, Medium Severity):** Prompt 83's `SECURITY DEFINER` recursion helper `public.release_belongs_to_project_and_org(uuid, uuid, uuid)` (owned by `postgres` with `rolbypassrls = t`) has **no internal caller authorization check**, is exposed as a callable PostgREST RPC (`/rest/v1/rpc/release_belongs_to_project_and_org`), and **retains direct `EXECUTE` privileges for `anon` (due to `public` schema `pg_default_acl`) as well as `authenticated`**. Empirically verified: both unauthenticated (`anon`) and cross-tenant (`authenticated`) callers receive HTTP `200` with `true`/`false` oracle responses confirming `(release_id, project_id, organization_id)` relationships on Tenant B's and personal User C's releases even though `SELECT` on `public.releases` returns `0` rows.
- **Pre-existing Gaps Outside Prompt 83's 12 Remediated Tables (`P83A-FIND-02`, High Severity):** Upstream related tables referenced by Prompt 83 policies (`project_environments`, `project_sources`, `fix_remediations`, `qa_campaigns`) still enforce legacy non-aligned RLS policies. Empirically verified: Tenant A can insert `project_environments` rows pointing to Tenant B's `project_id` or insert `organization_id = NULL` rows on an org-owned project; however, Prompt 83's downstream `releases` policy still rejected linking that cross-tenant environment (`42501`).
- **Provenance / Documentation Drift (`P83A-FIND-06`):** Migrations `20261130000000` (Prompt 81) and `20261202000000` (Prompt 83) are active in the live local database schema/policies but are absent from `supabase_migrations.schema_migrations` (whose highest recorded version is `20260930000000`) because both were applied via `psql`.

Sculra is **not** claimed to be launch-ready based on this audit; fixing `P83A-FIND-01` and hardening Tier 3–5 tables (`P83A-FIND-02`) remain necessary next steps.

---

## 2. Audit Scope and Safety Boundaries

- **Target Isolation:** All HTTP API checks (`http://127.0.0.1:54321`) and `psql` catalog queries (`supabase_db_sculra`) ran strictly against the local Docker stack (`PostgreSQL 17.6`).
- **Production Isolation:** Production Supabase (`vycrimzpywqyjhtvvuax.supabase.co`), `sculra.com`, and `api.sculra.com` were never contacted or queried.
- **Zero Code/Schema Mutation:** No source files, migrations, RLS policies, functions, grants, triggers, constraints, or test files were edited; no Supabase reset or Docker volume deletion occurred.
- **Secret Hygiene:** No real JWTs, passwords, keys, or environment secrets are logged or committed.
- **Disposable Empirical Fixtures:** All empirical Audit 2/5/6 probe rows used freshly generated random UUIDs and were deleted in reverse-dependency order with `0` lingering rows verified post-run.

---

## 3. Repository and Migration Provenance

- **Git Verification:**
  - Branch: `main` (clean working tree prior to creating this report, up to date with `origin/main`)
  - HEAD SHA: `86fb3d6f48166b8720153f3bd5a1fb01a4b14ee3` (`fix(security): enforce tenant alignment across credentials and releases`)
- **Migration Source Inspection (`supabase/migrations/20261202000000_rls_project_organization_alignment_remediation.sql`):**
  - **1,078 lines**, wrapped in `BEGIN; ... COMMIT;`, forward-only and idempotent (`DROP POLICY IF EXISTS` + `CREATE POLICY`; `CREATE OR REPLACE FUNCTION`).
  - Drops `"Users can view post release verifications for their organization"` and its PostgreSQL 63-byte-truncated form (`"...for their organizatio"`), recreating it as `"Users can view post release verifications for their org"`.
  - Changes **30 policies** across **12 tables**, creates **1 function** (`public.release_belongs_to_project_and_org(uuid, uuid, uuid)`), executes `REVOKE ALL ... FROM PUBLIC` and `GRANT EXECUTE ... TO authenticated, service_role`, and adds **0 triggers**.
- **Live Database State vs. Migration History:**
  - **Live Policies & Function:** Direct `psql` inspection confirms all **30 recreated policies** (plus 3 pre-existing `service_role` policies on `credential_access_logs`, `credential_rotations`, and `human_approvals`, totaling **33 policies** across the 12 audited tables) and `public.release_belongs_to_project_and_org` are present and active in `pg_policies` / `pg_proc`.
  - **Migration History Table (`supabase_migrations.schema_migrations`):** Contains rows up to `20260930000000` (`post_release_intelligence`). Neither `20261130000000` (`rls_tenant_boundary_remediation`) nor `20261202000000` (`rls_project_organization_alignment_remediation`) is recorded in `schema_migrations` because both were applied directly with `psql`. Running `supabase migration up` / `supabase db push` without registering them would attempt to re-apply `20261130000000`, which contains a non-idempotent `CREATE TRIGGER trg_check_project_ownership_transition`.

---

## 4. `SECURITY DEFINER` Helper Audit (`public.release_belongs_to_project_and_org`)

### 4.1 Static Inspection (`pg_proc` & `aclexplode`)

| Property | Verified Live Database Value |
| :--- | :--- |
| **Signature** | `public.release_belongs_to_project_and_org(target_release_id uuid, target_project_id uuid, target_org_id uuid)` |
| **Return Type & Language** | `boolean`, `LANGUAGE sql`, `STABLE` |
| **Security Context** | `SECURITY DEFINER` (`prosecdef = t`) |
| **Owner & Bypass Privilege** | `postgres` (`rolbypassrls = t`, `rolsuper = f`) |
| **Search Path Config** | `SET search_path TO 'public', 'pg_temp'` (`proconfig = {"search_path=public, pg_temp"}`) |
| **Schema Qualification** | All references qualified (`FROM public.releases r`; no unqualified functions/tables) |
| **Exact Logic** | `SELECT EXISTS (SELECT 1 FROM public.releases r WHERE r.id = target_release_id AND r.project_id = target_project_id AND r.organization_id IS NOT DISTINCT FROM target_org_id);` |
| **Internal AuthZ Checks** | **None.** Caller identity, active org membership, and project ownership are not verified inside the function. |
| **Effective `EXECUTE` Grants** | `PUBLIC`: Revoked; `anon`: **GRANTED (`t`)**; `authenticated`: **GRANTED (`t`)**; `service_role`: **GRANTED (`t`)**; `postgres`: **GRANTED (`t`)** |
| **Why `anon` Retained `EXECUTE`** | `pg_default_acl` for role `postgres` in schema `public` (`defaclobjtype = 'f'`) automatically grants `X` (`EXECUTE`) to `postgres, anon, authenticated, service_role` on function creation; `REVOKE ALL ... FROM PUBLIC` does not remove direct grants to `anon`. |
| **PostgREST RPC Exposure** | **Exposed directly** at `POST /rest/v1/rpc/release_belongs_to_project_and_org`. |

### 4.2 Empirical PostgREST RPC Verification (`http://127.0.0.1:54321`)

All attempts below used isolated disposable fixtures (`relAId` in Tenant A, `relBId` in Tenant B, and `relCId` in personal User C's workspace) while `tenantAClient` `SELECT` on `public.releases` for `relBId` returned `0` rows (`error: null`).

| Caller Identity | Target Tuple `(release_id, project_id, org_id)` | HTTP Status | Return Value / Error |
| :--- | :--- | :---: | :--- |
| Tenant A (`authenticated`) | `(relAId, projAId, orgAId)` (Tenant A's own release) | `200` | `true` |
| Tenant A (`authenticated`) | `(relBId, projBId, orgBId)` (Tenant B's release) | `200` | **`true`** (Cross-tenant disclosure) |
| Tenant A (`authenticated`) | `(relBId, projAId, orgBId)` (Valid release, wrong project) | `200` | `false` |
| Tenant A (`authenticated`) | `(relBId, projBId, orgAId)` (Valid release + project, wrong org) | `200` | `false` |
| User C (`authenticated`, non-member) | `(relBId, projBId, orgBId)` (Tenant B's release) | `200` | **`true`** (Non-member disclosure) |
| Anonymous (`anon`, no user JWT) | `(relBId, projBId, orgBId)` (Tenant B's release) | `200` | **`true`** (Unauthenticated disclosure) |
| Anonymous (`anon`, no user JWT) | `(relCId, projCId, null)` (Personal release) | `200` | **`true`** (Unauthenticated personal disclosure) |

### 4.3 Grant Necessity & Classification

- **Classification:** **Confirmed vulnerability (Medium severity — Cross-Tenant & Unauthenticated Metadata Relationship Oracle)**.
- **Actual Disclosure & Impact:** Even though a caller cannot `SELECT` Tenant B's `releases` rows via RLS (`0` rows), any unauthenticated (`anon`) or cross-tenant (`authenticated`) caller who possesses or guesses candidate UUIDs can query `/rest/v1/rpc/release_belongs_to_project_and_org` directly and obtain a `true`/`false` boolean confirming whether a given `release_id` belongs to a specific `project_id` and `organization_id` (or personal `NULL` org). Practical exploitability against unknown UUIDs is constrained by 128-bit UUID entropy unless UUIDs leak through URLs, logs, webhooks, or multi-tenant references.
- **Can Grants Safely Be Restricted?**
  - `anon` does **not** require `EXECUTE` under any legitimate workflow (`REVOKE ALL ON FUNCTION ... FROM anon` breaks nothing).
  - Under the current inline `WITH CHECK` design on `public.releases`, `authenticated` needs `EXECUTE` privilege because PostgreSQL evaluates RLS predicates under the invoking role (`authenticated`). However, direct RPC disclosure can be safely eliminated without breaking RLS by either: (a) adding an internal caller authorization check inside `release_belongs_to_project_and_org` (verifying `service_role` or `public.is_org_member(target_org_id)` / personal `projects.created_by = (auth.jwt() ->> 'sub')`) plus revoking `EXECUTE` from `anon`, or (b) moving the helper into a non-PostgREST-exposed schema (e.g., `internal` or `private`) with `REVOKE ALL FROM PUBLIC, anon`.

---

## 5. Twelve-Table Policy Verification Matrix

Verified directly via `pg_class`, `pg_policies`, `information_schema.role_table_grants`, `information_schema.table_constraints`, and `pg_trigger`. All 12 tables have `relrowsecurity = t` (`rls_enabled = true`), `relforcerowsecurity = f` (`force_rls = false`), `PERMISSIVE` policies only, and **zero** multi-policy permissive bypasses. All `service_role` access leverages `rolbypassrls = t` and/or explicit `service_role` policies.

| # | Table | Policies (`cmd`) | Org Alignment & Active Membership (`is_org_*`) | Personal Workspace (`org_id IS NULL`) | Linked FK Alignment & Notes |
| :-: | :--- | :--- | :--- | :--- | :--- |
| 1 | `credential_records` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` (`{public}`) | Yes (`organization_id IS NOT NULL`, `is_org_member` on `SELECT`, `is_org_owner_or_admin` on writes, `p.organization_id = organization_id` when `project_id IS NOT NULL`) | Correctly disallowed (`organization_id IS NOT NULL`) | Symmetric `USING`/`WITH CHECK` on `UPDATE`. Allows org-wide credentials (`project_id IS NULL`). |
| 2 | `credential_rotations` | `SELECT` (`{public}`), `ALL` (`{public}` via `jwt.role = 'service_role'`) | Yes (joins `credential_records cr` where `cr.organization_id IS NOT NULL AND is_org_owner_or_admin(cr.organization_id)`) | N/A | No client `INSERT`/`UPDATE`/`DELETE`; `service_role` only for writes. |
| 3 | `credential_access_logs` | `SELECT` (`{public}`), `INSERT` (`{service_role}`) | Yes (joins `credential_records cr` where `cr.organization_id IS NOT NULL AND is_org_owner_or_admin(cr.organization_id)`) | N/A | Append-only audit log (`INSERT` scoped `TO {service_role}`, no client `UPDATE`/`DELETE`). |
| 4 | `human_approvals` | `SELECT`, `INSERT`, `UPDATE` (`{public}`), `ALL` (`{public}` via `jwt.role = 'service_role'`) | Yes (`is_org_member` + `p.organization_id = organization_id`) | Yes (`p.organization_id IS NULL AND p.created_by = jwt.sub`) | `remediation_id` checked against `fix_remediations` (`project_id`, `organization_id IS NOT DISTINCT FROM`). Symmetric `WITH CHECK` on `UPDATE`. |
| 5 | `release_gate_approvals` | `SELECT`, `INSERT`, `UPDATE` (`{public}`) | Yes (`organization_id IS NOT NULL AND is_org_member` + `p.organization_id = organization_id`) | Correctly disallowed | `INSERT`/`UPDATE` verify `decision_id` (`release_gate_decisions`), `release_id` (`releases`), `deployment_id` (`deployments`). |
| 6 | `release_impacts` | `SELECT`, `INSERT`, `UPDATE` (`{public}`) | Yes (`organization_id IS NOT NULL AND is_org_member` + `p.organization_id = organization_id`; unsafe `OR organization_id IN (...)` `SELECT` removed) | Correctly disallowed | `INSERT`/`UPDATE` verify `release_id`, `deployment_id`, `environment_id` alignment. |
| 7 | `release_gate_decisions` | `SELECT`, `INSERT`, `UPDATE` (`{public}`) | Yes (`organization_id IS NOT NULL AND is_org_member` + `p.organization_id = organization_id`) | Correctly disallowed | `INSERT`/`UPDATE` verify `release_id`, `deployment_id`, `environment_id`, and `policy_id` (`pol.organization_id IS NULL OR pol.organization_id = organization_id`). |
| 8 | `releases` | `SELECT`, `INSERT`, `UPDATE` (`{public}`) | Yes (`is_org_member` + `p.organization_id = organization_id`) | Yes (`p.organization_id IS NULL AND p.created_by = jwt.sub`) | `INSERT`/`UPDATE` verify `environment_id`, `deployment_id`, `source_id`, and `previous_release_id` (via `release_belongs_to_project_and_org`). |
| 9 | `release_checks` | `SELECT`, `INSERT`, `UPDATE` (`{public}`) | Yes (`is_org_member` + `p.organization_id = organization_id`) | Yes (`p.organization_id IS NULL AND p.created_by = jwt.sub`) | `INSERT`/`UPDATE` verify `release_id` and `campaign_id`. Symmetric `WITH CHECK` on `UPDATE`. |
| 10 | `release_decisions` | `SELECT`, `INSERT` (`{public}`) | Yes (`is_org_member` + `p.organization_id = organization_id`) | Yes (`p.organization_id IS NULL AND p.created_by = jwt.sub`) | `INSERT` verifies `release_id` alignment. Append-only (`0` client `UPDATE`/`DELETE` policies). |
| 11 | `post_release_verifications` | `SELECT`, `INSERT`, `UPDATE` (`{public}`) | Yes (`organization_id IS NOT NULL AND is_org_member` + `p.organization_id = organization_id`) | Correctly disallowed | `INSERT`/`UPDATE` verify `campaign_id` alignment (`qa_campaigns`). `deployment_id` is `TEXT NOT NULL` (no FK / deployment RLS check). |
| 12 | `release_scores` | `SELECT` (`{public}`) | Yes (`is_org_member` + `p.organization_id = organization_id`) | Yes (`p.organization_id IS NULL AND p.created_by = jwt.sub`) | `SELECT` checks `test_runs tr` (`tr.id = test_run_id AND tr.project_id = project_id`). No client writes (`service_role` only). |

*Note on `table_acl` Grants:* Supabase's default ACL grants `anon`, `authenticated`, and `service_role` `SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER` at the table-privilege layer; row visibility and mutations remain enforced by RLS for `anon`/`authenticated`.

---

## 6. Eight-Vulnerability & Adjacent Remediation Regression Matrix

| Finding ID | Table | Original Prompt 82 Issue | Prompt 83A Verification Result | Evidence |
| :--- | :--- | :--- | :---: | :--- |
| **P82-VULN-01** | `credential_records` | Allowed `Org A` + `Project B` mismatch and leaked metadata via `OR project_id IN (...)` `SELECT`. | **Fixed & Verified** | Scenarios 16 & 17 pass (`42501` on `INSERT`/`UPDATE` mismatch, `0` rows on Tenant B `SELECT`, `project_id = NULL` org-wide permitted). |
| **P82-VULN-02** | `human_approvals` | Omitted org/project equality, personal `p.organization_id IS NULL`, and `UPDATE WITH CHECK`. | **Fixed & Verified** | Scenarios 19 & 20 pass (`42501` on mismatch / `NULL` org on org project; personal User C workflow passes). |
| **P82-VULN-03** | `release_gate_approvals` | Allowed `Project A` + `Org B` mismatch; lacked `decision_id`/`release_id`/`deployment_id` checks. | **Fixed & Verified** | Scenarios 19, 21 & 32 pass (`42501` on mismatched org/decision; persisted DB verified unchanged). |
| **P82-VULN-04** | `release_impacts` | Allowed `Project A` + `Org B` and exposed rows to Tenant B via `OR organization_id IN (...)`. | **Fixed & Verified** | Scenarios 22 & 23 pass (`42501` on mismatch; `0` rows leaked to Tenant B). |
| **P82-VULN-05** | `release_gate_decisions` | Allowed `Project A` + `Org B` mismatch; omitted linked FK checks. | **Fixed & Verified** | Scenarios 22 & 24 pass (`42501` on mismatch; persisted DB verified unchanged). |
| **P82-VULN-06** | `releases` | Org/personal branches omitted `p.organization_id` alignment & `previous_release_id` check. | **Fixed & Verified** | Scenarios 25, 26 & 32 pass (`42501` on mismatch, `NULL` org on org project, cross-tenant `environment_id`/`previous_release_id`). |
| **P82-VULN-07** | `release_checks` | Org/personal branches omitted `p.organization_id` alignment; `UPDATE` lacked `WITH CHECK`. | **Fixed & Verified** | Scenarios 25, 27 & 32 pass (`42501` on mismatch, `NULL` org on org project, cross-tenant `release_id`). |
| **P82-VULN-08** | `release_decisions` | Org/personal branches omitted `p.organization_id` alignment and `release_id` alignment. | **Fixed & Verified** | Scenarios 28, 29 & 32 pass (`42501` on mismatch / `NULL` org / cross-tenant `release_id`; client `UPDATE` returns `0` rows). |
| **Adjacent 11A** | `post_release_verifications` | Only checked `project_id IN (...)`; omitted `organization_id` & `campaign_id` alignment. | **Fixed & Verified** | Scenario 30 passes (`42501` on org mismatch, `NULL` org, cross-tenant `campaign_id`). |
| **Adjacent 11B** | `release_scores` | Omitted `p.organization_id` alignment and personal `p.organization_id IS NULL`. | **Fixed & Verified** | Scenario 31 passes (`NULL`-org score on org project and mismatched score hidden; personal User C score isolated). |
| **Adjacent 11C** | 7 tables via `is_org_*` | Direct membership subqueries lacked `status = 'active'`. | **Fixed & Verified** | Scenario 32 passes (`suspended` admin receives `0` rows on `credential_records`, `credential_rotations`, `credential_access_logs`, `release_gate_approvals`, `release_impacts`). |

---

## 7. Related-Resource Integrity Results (Audit 5)

Inspected `pg_policies` and `pg_constraint` on related tables referenced by Prompt 83 policies (`project_environments`, `project_sources`, `fix_remediations`, `deployments`, `test_runs`, `qa_campaigns`, `release_gate_policies`), and ran isolated empirical probes:

1. **`project_environments`, `project_sources`, `fix_remediations`, `qa_campaigns` Lack Project/Org Alignment (`P83A-FIND-02`):**
   - Their live RLS policies check only `organization_id IS NOT NULL AND is_org_member(organization_id)` (org branch) and `organization_id IS NULL AND project_id IN (SELECT id FROM projects WHERE created_by = ...)` (personal branch), omitting `projects.organization_id = organization_id` and `projects.organization_id IS NULL`. Three of the four (`project_sources`, `fix_remediations`, `qa_campaigns`) also lack explicit `WITH CHECK` on `UPDATE`.
   - **Empirical Probe 1:** Tenant A successfully inserted a `project_environments` row with `organization_id = orgAId` and `project_id = projBId` (`inserted: true`, `errorCode: null`).
   - **Empirical Probe 2:** User A (creator of Org A's project `projAId`) successfully inserted a `project_environments` row with `organization_id = NULL` and `project_id = projAId` (`inserted: true`, `errorCode: null`).
   - **Downstream Boundary Test:** When Tenant A attempted to link that dirty `badEnvId` (`orgAId`, `projBId`) into `public.releases` on `projAId`, Prompt 83's `releases` `INSERT` policy **rejected it (`42501`)**. Therefore, these upstream Tier 3–4 weaknesses do **not** bypass Prompt 83's 12 remediated tables, though those upstream tables remain directly vulnerable to cross-tenant association.
2. **`post_release_verifications.deployment_id` (`P83A-FIND-03`):**
   - Column `deployment_id` is `TEXT NOT NULL` with no FK to `deployments(id)`. Tenant A empirically inserted a `post_release_verifications` row on `projAId` using `depBId` as `deployment_id` (`inserted: true`). Tenant B cannot read Tenant A's row, so there is no cross-tenant read/mutation on Tenant B's `deployments`, but `deployment_id` ownership is not FK-enforced.
3. **`deployments` and `test_runs` `SELECT` Policies (`P83A-FIND-04`):**
   - Prompt 81 hardened `INSERT`/`UPDATE` on `deployments` and `test_runs` to enforce `p.organization_id = organization_id`, preventing new client-inserted mismatches. However, their `SELECT` policies still omit `p.organization_id = organization_id`, and `release_scores` `SELECT` checks `tr.project_id = release_scores.project_id` without checking `tr.organization_id IS NOT DISTINCT FROM release_scores.organization_id`.
4. **`release_gate_policies` Intentional Exception:**
   - Prompt 81 explicitly permits `release_gate_policies.organization_id IS NULL` on org-owned projects (`p.organization_id IS NOT NULL AND is_org_member(p.organization_id)`), and Prompt 83's `release_gate_decisions` `INSERT`/`UPDATE` policy correctly accounts for `(pol.organization_id IS NULL OR pol.organization_id = release_gate_decisions.organization_id)` alongside `pol.project_id = release_gate_decisions.project_id`.

---

## 8. Personal Workspace Isolation Results (Audit 6)

All expected boundaries between organization-owned resources, personal projects, org-wide credentials, and project-specific credentials were verified in both `pg_policies` and isolated empirical execution (`0` lingering rows):

| Boundary Tested | Intended Behavior | Empirical Result |
| :--- | :--- | :--- |
| Org member accessing another user's personal `projects` (`projCId`) or `releases` (`relCId`) | Denied (`0` rows) | `0` rows returned (`orgMemberReadPersProj: 0`, `orgMemberReadPersRel: 0`) |
| Personal User D accessing Personal User C's `releases` (`relCId`) | Denied (`0` rows) | `0` rows returned (`userDReadPersRel: 0`) |
| Personal User C creating personal `credential_records` (`organization_id = null`) | Denied (Org-gated table) | Rejected with SQLSTATE `42501` |
| Org Admin A creating org-wide `credential_records` (`project_id = null`, `organization_id = orgAId`) | Allowed (`ADMIN`/`OWNER`) | Verified passing in Integration Scenario 16 |
| Org Admin A detaching org project to personal (`projects.organization_id = null`) | Denied by `trg_check_project_ownership_transition` | Rejected with SQLSTATE `42501` |
| Org Admin A moving org project to Org B (`projects.organization_id = orgBId`) | Denied unless owner/admin of both orgs | Rejected with SQLSTATE `42501` |
| Personal User C attaching personal release `relCId` to `orgAId` | Denied (`UPDATE WITH CHECK`) | Rejected with SQLSTATE `42501` |
| Org Admin A moving `credential_records` from `orgAId` to `orgBId` | Denied (`UPDATE WITH CHECK`) | Rejected with SQLSTATE `42501` |

*Intentional Exceptions Documented:*
- **Org-only tables:** `credential_records`, `release_gate_approvals`, `release_impacts`, `release_gate_decisions`, and `post_release_verifications` intentionally require `organization_id IS NOT NULL` (personal users cannot create records in these tables).
- **Org-wide credentials:** `credential_records` intentionally allows `project_id IS NULL` when `organization_id IS NOT NULL` (organization-wide credentials).
- **Org project `release_gate_policies`:** As documented in Prompt 81, `release_gate_policies` permits `organization_id IS NULL` for org-owned projects when the caller is an active member of `projects.organization_id`.

---

## 9. Regression Tests & Test Integrity Audit (Audit 7)

### 9.1 Suite Integrity Inspection

- **Scenario Count & Real PostgreSQL Execution:** All **32** `it(...)` scenarios (`1.` through `32.`) exist in `frontend/tests/supabase_tenant_isolation.integration.test.ts` and execute real HTTP/PostgREST queries against `http://127.0.0.1:54321` backed by `PostgreSQL 17.6` (`mock` policies are not used in the integration suite).
- **JWT & Tenant Claim Construction:** `generateLocalTestCredentials` in `frontend/tests/helpers/supabase_rls_preflight.ts` signs HS256 JWTs containing `sub`, `org_id` (matching `organizations.clerk_organization_id`), `role: 'authenticated'`, `aud: 'authenticated'`, and `app_metadata: { provider: 'clerk' }`. Placeholder tokens (`mock_jwt_*`) are explicitly rejected by `validateRlsPreflight`.
- **Fail-Closed Prerequisites & Skip Visibility:**
  - `scripts/run-isolated-supabase-rls.ts` refuses production URLs (`exitCode: 1`) and fails closed (`exitCode: 2`) when required env vars are absent without `--local`.
  - If Vitest is invoked directly on `supabase_tenant_isolation.integration.test.ts` without prerequisites, `const runOrSkip = preflight.isReady ? describe : describe.skip;` marks the suite skipped explicitly in Vitest output rather than passing silently.
  - Note: `generateLocalTestCredentials` provisions `userD` / `jwtD` (`user_local_personal_d_*`) and Scenario 4 creates `testPersonalProjectDId`, though assertions test `personalUserCClient` cross-access against `testPersonalProjectDId` rather than instantiating a separate `personalUserDClient`.
- **Fixture Cleanup & Scope Safety:** `TestFixtureRegistry.cleanup(adminClient)` deletes only tracked IDs (and `(organization_id, clerk_user_id)` tuples for memberships) in reverse dependency order, and `verifyCleanedUp(adminClient)` fails `afterAll` if any tracked fixture lingers or any verification query fails. Direct `psql` row counts post-run confirmed `0` lingering rows from Prompt 83/83A tests across all queried tables (`projects` holds only 2 unrelated pre-existing rows from `2026-11-23 15:22:29`, untouched per audit safety rule 7).

### 9.2 Fresh Test & Check Executions Observed in Prompt 83A

1. **Real PostgreSQL RLS Integration Suite (`pnpm run test:rls:isolated -- --local`):**
   - `Test Files  1 passed (1)`
   - `Tests  32 passed (32)` (`0` failed, `0` skipped)
   - Duration: `12.78s` (`tests 3.57s`)
   - Logged provenance: `Database: postgres | Server Version: 17.6 | Image: public.ecr.aws/supabase/postgres:17.6.1.165`
2. **Supporting Unit & Domain Security Tests:**
   `pnpm --filter frontend test tests/supabase_rls_preflight.test.ts tests/isolated_rls_runner.test.ts tests/credentials_ui.test.ts tests/release_gates.test.ts tests/release_ui.test.ts tests/prompt_52_security_data_integrity.test.ts tests/normalized_api_authorization_tenant_isolation.test.ts tests/authz.test.ts`
   - `Test Files  8 passed (8)`
   - `Tests  148 passed (148)` (`0` failed, `0` skipped; `supabase_rls_preflight.test.ts`: `48`, `isolated_rls_runner.test.ts`: `14`, `credentials_ui.test.ts`: `12`, `release_gates.test.ts`: `7`, `release_ui.test.ts`: `4`, `prompt_52_security_data_integrity.test.ts`: `14`, `normalized_api_authorization_tenant_isolation.test.ts`: `27`, `authz.test.ts`: `22`)
3. **Monorepo Typecheck (`pnpm -r run typecheck`):**
   - Exited `0` (`frontend typecheck: Done`, `worker typecheck: Done`).

---

## 10. Findings with Evidence and Severity

### 10.1 Confirmed Exploitable Vulnerabilities

1. **`P83A-FIND-01` — Unauthenticated & Cross-Tenant Release/Project/Org Relationship Oracle via `public.release_belongs_to_project_and_org` RPC**
   - **Affected Object:** `public.release_belongs_to_project_and_org(uuid, uuid, uuid)`
   - **Severity:** **Medium** | **Confidence:** **Confirmed**
   - **Origin:** **New regression introduced by Prompt 83** (`Did Prompt 83 fix original issue?` Yes, it fixed `P82-VULN-06` self-recursion on `releases`, while introducing this RPC exposure.)
   - **Exact Behavior:** `SECURITY DEFINER` function owned by `postgres` (`rolbypassrls = t`) queries `public.releases` with no caller authorization check, resides in PostgREST-exposed schema `public`, and retains `EXECUTE` for `anon` (due to `pg_default_acl`) and `authenticated`.
   - **Reproduction Evidence:** `POST http://127.0.0.1:54321/rest/v1/rpc/release_belongs_to_project_and_org` returned HTTP `200` with `true` for Tenant A querying Tenant B (`relBId, projBId, orgBId`), non-member User C querying Tenant B, `anon` querying Tenant B, and `anon` querying personal release (`relCId, projCId, null`), while wrong `project_id` or `organization_id` returned `false`, and `SELECT` on `public.releases` by Tenant A returned `0` rows.
   - **Tenant Impact:** Discloses `(release_id, project_id, organization_id)` ownership associations across tenants and anonymously when candidate UUIDs are obtained or guessed (practical brute-force constrained by 128-bit UUID entropy).
   - **Recommended Next Action (Do Not Implement Here):** `REVOKE ALL ON FUNCTION public.release_belongs_to_project_and_org(uuid, uuid, uuid) FROM PUBLIC, anon;`, and either enforce internal caller authorization inside the function (`service_role` or active org member / personal project owner) or move the helper out of `public` into a non-PostgREST-exposed schema.

2. **`P83A-FIND-02` — Cross-Tenant Project/Organization Mismatch & `NULL`-Org Bypass on Unremediated Related Tables**
   - **Affected Tables:** `public.project_environments`, `public.project_sources`, `public.fix_remediations`, `public.qa_campaigns`
   - **Severity:** **High** | **Confidence:** **Confirmed**
   - **Origin:** **Pre-existing gap outside Prompt 83's 12 target tables** (`Did Prompt 83 fix original issue?` N/A — explicitly outside Prompt 83's 12 tables, and downstream links into Prompt 83's 12 tables are blocked.)
   - **Exact Behavior:** Policies check `is_org_member(organization_id)` without `projects.organization_id = organization_id`, allow `organization_id IS NULL` when `projects.created_by = jwt.sub` without checking `projects.organization_id IS NULL`, and omit `UPDATE WITH CHECK` on `project_sources`, `fix_remediations`, and `qa_campaigns`.
   - **Reproduction Evidence:** Empirically inserted `project_environments` rows as Tenant A with `(organization_id = orgAId, project_id = projBId)` (`inserted: true`) and `(organization_id = null, project_id = projAId)` (`inserted: true`). Linking that mismatched environment into `public.releases` failed (`42501`).
   - **Tenant Impact:** Tenants can attach foreign-tenant `project_id` references inside `project_environments` (and matching policy patterns exist on `project_sources`, `fix_remediations`, `qa_campaigns`), and org project creators can attach `NULL`-org records to org-owned projects.
   - **Recommended Next Action:** Remediate policies and add regression tests for Tier 3–5 tables (`project_environments`, `project_sources`, `fix_remediations`, `qa_campaigns`, etc.) in the next security milestone.

### 10.2 Defense-in-Depth Improvements

3. **`P83A-FIND-03` — `post_release_verifications.deployment_id` Unvalidated `TEXT` Reference**
   - **Affected Table / Column:** `public.post_release_verifications.deployment_id` (`TEXT NOT NULL`)
   - **Severity:** **Low** | **Confidence:** **Confirmed** | **Origin:** Pre-existing schema/policy gap.
   - **Behavior & Evidence:** No FK constraint or RLS check binds `deployment_id` to `public.deployments`. Empirically, Tenant A inserted a `post_release_verifications` row on `projAId` with `deployment_id = depBId` (`inserted: true`). No cross-tenant data leakage occurs because Tenant B cannot read Tenant A's `post_release_verifications`.
   - **Recommended Next Action:** Consider validating `deployment_id` format/ownership when `deployment_id` stores a `deployments.id` UUID, or migrating to an aligned nullable UUID FK alongside legacy text IDs if applicable.

4. **`P83A-FIND-04` — Missing `projects.organization_id` Check on `deployments` / `test_runs` `SELECT` & `release_scores` `test_run_id` Org Alignment**
   - **Affected Tables:** `public.deployments` (`Users can view deployments in their workspace`), `public.test_runs` (`Members can view test runs`), `public.release_scores` (`Members can view scores`)
   - **Severity:** **Low** | **Confidence:** **Confirmed** | **Origin:** Pre-existing gap (Prompt 81 hardened `INSERT`/`UPDATE`, not `SELECT`; Prompt 83 matched `tr.project_id` on `release_scores` without `tr.organization_id`).
   - **Recommended Next Action:** Add `projects.organization_id` alignment to `deployments`/`test_runs` `SELECT` policies and `tr.organization_id IS NOT DISTINCT FROM release_scores.organization_id` on `release_scores` `SELECT` as defense in depth against historical or service-written mismatches.

5. **`P83A-FIND-05` — Broad `pg_default_acl` Grants (`anon` `EXECUTE` / `TRUNCATE` / `TRIGGER`) & `TO public` Service-Role Policies**
   - **Affected Objects:** Public schema `pg_default_acl` (`anon` has `EXECUTE` on `is_org_member`, `is_org_owner_or_admin`, `clerk_user_id`, and `TRUNCATE`/`TRIGGER`/`REFERENCES` on tables); `TO {public}` service-role policies on `human_approvals`, `credential_secrets`, `credential_rotations`, `fix_remediations`, `project_sources`, `qa_campaigns`.
   - **Severity:** **Low** | **Confidence:** **Confirmed** | **Origin:** Pre-existing Supabase project baseline.
   - **Recommended Next Action:** Tighten default function/table privileges for `anon` and scope service-role-only policies `TO service_role` (matching `credential_access_logs`).

### 10.3 Documentation & Provenance Inconsistencies

6. **`P83A-FIND-06` — `schema_migrations` Drift & Inaccurate `anon` Grant Statement in Prompt 83 Report**
   - **Affected Artifacts:** `supabase_migrations.schema_migrations` vs. `supabase/migrations/20261130000000_*.sql` & `20261202000000_*.sql`; `docs/security/rls-vulnerability-remediation-83.md` Section 3.4.
   - **Severity:** **Informational / Low** | **Confidence:** **Confirmed**
   - **Details:** `20261130000000` and `20261202000000` are active in the live DB but omitted from `supabase_migrations.schema_migrations` (`20260930000000` is latest recorded). Section 3.4 of the Prompt 83 report states `REVOKE ALL FROM PUBLIC, GRANT EXECUTE TO authenticated, service_role` without noting that `pg_default_acl` left `anon` with direct `EXECUTE`.

### 10.4 Untested or Inconclusive Areas

- **Tier 3–5 Tables:** As documented in Prompt 83, ~20+ tables outside the 22 verified tables (e.g., `fix_evidence`, `autonomous_decisions`, `autonomous_events`, `issue_occurrences`, `issue_remediation_analyses`, `qa_campaign_tasks`, `qa_feedback_memory`, `qa_history_signals`, `qa_trigger_decisions`, `production_signals`, `signal_correlations`, `change_analyses`, `cicd_gate_results`, `cicd_webhook_events`, `source_health_observations`, `source_snapshots`, `test_evidence`, `reports`, `ai_insights`, `deployment_events`, `deployment_snapshots`) were not regression-tested in this audit.
- **Direct HTTP Probes on `project_sources` / `qa_campaigns` Cross-Tenant Insert:** Empirical inserts against `qa_campaigns` and `project_sources` failed earlier due to unrelated schema checks (`23514` CHECK constraint and non-existent column `identifier` `PGRST204`), so their vulnerability status (`P83A-FIND-02`) rests on direct `pg_policies` inspection (exact same vulnerable pattern verified empirically on `project_environments`).
- **Vercel Deployment Status:** Not queried or verified in this local-database audit.

---

## 11. Remaining Coverage Gaps

Beyond the **22** integration-tested tables, **Tier 3–5 subsystems** (`fix_remediations`, `project_environments`, `project_sources`, `qa_campaigns`, autonomous decisions/events, signals, CI/CD webhooks, test evidence, reports, and insights) lack tenant-alignment policy hardening and real PostgreSQL integration coverage.

---

## 12. Recommended Next Security Milestone

**Prompt 84 — Lock Down `release_belongs_to_project_and_org` RPC Exposure, Sync Migration History, and Harden Tier 3–5 RLS Policies:**
1. Immediately remediate **`P83A-FIND-01`** by revoking `anon` `EXECUTE` on `public.release_belongs_to_project_and_org` and enforcing internal caller authorization (or relocating the helper to a private non-PostgREST schema), with a direct RPC negative test added to `supabase_tenant_isolation.integration.test.ts`.
2. Remediate **`P83A-FIND-02`** (harden `project_environments`, `project_sources`, `fix_remediations`, `qa_campaigns`, and remaining Tier 3–5 tables with strict `projects.organization_id` alignment and symmetric `UPDATE WITH CHECK` policies) plus defense-in-depth improvements **`P83A-FIND-03`** through **`P83A-FIND-05`**.
3. Reconcile `supabase_migrations.schema_migrations` safely for `20261130000000` and `20261202000000` (after ensuring `20261130000000` or subsequent migration handling is safe if replayed).

---

## 13. Explicit Safety & Isolation Confirmation

I explicitly confirm that during Prompt 83A:
- **Production was never contacted:** Neither production Supabase (`vycrimzpywqyjhtvvuax.supabase.co`), `sculra.com`, nor `api.sculra.com` was queried, connected to, or modified.
- **Read-only code & schema posture:** Zero application files, migrations, RLS policies, functions, grants, triggers, constraints, or test files were modified, and no schema/migration state was altered on any database.
