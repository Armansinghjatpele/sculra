# High-Risk RLS Integration Coverage Expansion Report (Prompt 82)

**Document Version:** 1.0.0  
**Date:** December 2, 2026  
**Target Environment:** Local Dedicated Supabase Stack (`http://127.0.0.1:54321`)  
**PostgreSQL Server:** `PostgreSQL 17.6 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 15.2.0, 64-bit`  
**Docker Container Image:** `public.ecr.aws/supabase/postgres:17.6.1.165` (`supabase_db_sculra`)  
**Test Suite:** `frontend/tests/supabase_tenant_isolation.integration.test.ts`  
**Safety Mode:** Isolated Local Execution Only — Production (`vycrimzpywqyjhtvvuax.supabase.co`) Never Contacted  

---

## 1. Executive Summary

Prompt 82 expanded Sculra's real database-level Row-Level Security (RLS) integration test suite from 15 scenarios to **29 live PostgreSQL integration scenarios**, adding coverage across **Tier 1 (Credentials & Secrets Vault)** and **Tier 2 (Release Gates, Releases, and Human Approvals)**.

Before writing any tests, the live PostgreSQL 17.6 catalog was queried to verify exact table names, columns, foreign keys, unique constraints, triggers, `relrowsecurity`, `relforcerowsecurity`, and `pg_policies` definitions. Tests were added incrementally using authentic HS256 JWTs for Tenant A Admin, Tenant A Non-Admin Member (`developer`), Tenant B Admin, Personal User C, and unauthenticated `anon` clients, plus `service_role` admin verification.

### Execution Summary
- **Total Integration Scenarios Executed:** **29**
- **Passed:** **21** (all 15 baseline + Prompt 81 scenarios, plus 6 new Tier 1/2 isolation, RBAC, and positive-control scenarios)
- **Failed (Confirmed Security Vulnerabilities Exposed Visibly):** **8** (Scenarios 17, 20, 21, 23, 24, 26, 27, 29)
- **Skipped:** **0**
- **Preflight & Runner Unit Tests (`supabase_rls_preflight.test.ts`, `isolated_rls_runner.test.ts`):** **62 passed, 0 failed, 0 skipped**
- **Relevant Frontend Domain/Security Unit Tests:** **86 passed, 0 failed, 0 skipped**
- **TypeScript Typecheck (`pnpm -r run typecheck`):** **Passed (0 errors)**
- **Targeted ESLint (`eslint` on modified test files):** **Passed (0 errors, 0 warnings)**
- **Fixture Teardown & Verification:** **Clean (`0` lingering test rows across all tracked tables)**

Per Prompt 82 instructions, **no migrations or RLS policies were modified** in this milestone; all 8 newly confirmed vulnerabilities remain visibly failing in the test suite to drive a dedicated remediation milestone (Prompt 83).

---

## 2. Actual Target-Table Inventory (PostgreSQL Catalog Discovery)

Catalog queries across `public` tables matching `%credential%`, `%release%`, and `%approval%` discovered **14 tables**, all with `relrowsecurity = true` and `relforcerowsecurity = false`, and **0 custom triggers** on any of these 14 tables:

| Tier | Table Name | Exists? | RLS / Force RLS | Policies | Ownership & Tenant Columns | Key Foreign Keys & Unique Constraints | Covered in P82? |
| :-: | :--- | :---: | :---: | :---: | :--- | :--- | :---: |
| Tier 1 | `credential_records` | Yes | `t` / `f` | 4 | `organization_id` (nullable), `project_id` (nullable), `created_by` | FK `organizations`, FK `projects` (`ON DELETE CASCADE`) | **Yes** |
| Tier 1 | `credential_secrets` | Yes | `t` / `f` | 1 | None directly (linked via `credential_id`) | UNIQUE FK `credential_id -> credential_records` | **Yes** |
| Tier 1 | `credential_rotations` | Yes | `t` / `f` | 2 | `initiated_by` (linked via `credential_id`) | FK `credential_id -> credential_records` | **Yes** |
| Tier 1 | `credential_access_logs` | Yes | `t` / `f` | 2 | `actor_id` (linked via `credential_id`) | FK `credential_id -> credential_records` | **Yes** |
| Tier 2 | `release_gate_approvals` | Yes | `t` / `f` | 3 | `organization_id` (nullable), `project_id` (NOT NULL), `requester_id`, `approver_id` | FK `decision_id -> release_gate_decisions`, `projects`, `organizations`, `releases`, `deployments` | **Yes** |
| Tier 2 | `human_approvals` | Yes | `t` / `f` | 4 | `organization_id` (nullable), `project_id` (NOT NULL), `requested_by`, `approved_by`, `rejected_by` | FK `projects`, `organizations`, `remediation_id -> fix_remediations` | **Yes** |
| Tier 2 | `release_impacts` | Yes | `t` / `f` | 3 | `organization_id` (nullable), `project_id` (NOT NULL) | FK `projects`, `organizations`, `releases`, `deployments`, `project_environments` | **Yes** |
| Tier 2 | `release_checks` | Yes | `t` / `f` | 3 | `organization_id` (nullable), `project_id` (NOT NULL) | FK `projects`, `organizations`, `release_id -> releases`, `qa_campaigns` | **Yes** |
| Tier 2 | `releases` | Yes | `t` / `f` | 3 | `organization_id` (nullable), `project_id` (NOT NULL), `environment_id` (NOT NULL) | FK `projects`, `organizations`, `project_environments`, `deployments`, `project_sources`, self-FK `previous_release_id` | **Yes** |
| Tier 2 | `release_gate_decisions` | Yes | `t` / `f` | 3 | `organization_id` (nullable), `project_id` (NOT NULL), `evaluated_by` | FK `projects`, `organizations`, `releases`, `deployments`, `project_environments`, `release_gate_policies`; UNIQUE `(deployment_id, policy_id, policy_version)` partial | **Yes** |
| Tier 2 | `release_gate_policies` | Yes | `t` / `f` | 3 | `organization_id` (nullable), `project_id` (NOT NULL) | FK `projects`, `organizations` | **Yes** (incl. personal workspace) |
| Tier 2 | `release_decisions` | Yes | `t` / `f` | 2 | `organization_id` (nullable), `project_id` (NOT NULL), `decided_by` | FK `projects`, `organizations`, `release_id -> releases` | **Yes** |
| Tier 2+ | `post_release_verifications` | Yes | `t` / `f` | 3 | `organization_id` (nullable), `project_id` (NOT NULL) | FK `projects`, `organizations`, `qa_campaigns` | Documented (Untested) |
| Tier 2+ | `release_scores` | Yes | `t` / `f` | 1 | `organization_id` (nullable), `project_id` (NOT NULL) | FK `projects`, `organizations`, `test_runs` | Documented (Untested) |

Note on `service_role`: In PostgreSQL (`pg_roles`), both `service_role` and `postgres` carry `rolbypassrls = true`, while `authenticated`, `anon`, and `authenticator` have `rolbypassrls = false`.

---

## 3. RLS Policy Inventory for Tested Tables

### Tier 1 — Credentials & Secrets

1. **`public.credential_records`** (4 PERMISSIVE policies, `{public}`):
   - **SELECT** (`Users can view credential records for their organization`):
     `organization_id IN (SELECT organization_id FROM organization_memberships WHERE clerk_user_id = clerk_user_id()) OR (project_id IS NOT NULL AND project_id IN (SELECT id FROM projects WHERE organization_id IN (SELECT organization_id FROM organization_memberships WHERE clerk_user_id = clerk_user_id())))`
   - **INSERT** (`Owners and Admins can create credential records`):
     `WITH CHECK (organization_id IN (SELECT organization_id FROM organization_memberships WHERE clerk_user_id = clerk_user_id() AND lower(role) = ANY (ARRAY['owner', 'admin'])))`
   - **UPDATE** (`Owners and Admins can update credential records`):
     `USING (organization_id IN (SELECT organization_id FROM organization_memberships WHERE clerk_user_id = clerk_user_id() AND lower(role) = ANY (ARRAY['owner', 'admin'])))` (no explicit `WITH CHECK`; effective `WITH CHECK = USING`)
   - **DELETE** (`Owners and Admins can delete credential records`):
     `USING (organization_id IN (SELECT organization_id FROM organization_memberships WHERE clerk_user_id = clerk_user_id() AND lower(role) = ANY (ARRAY['owner', 'admin'])))`

2. **`public.credential_secrets`** (1 PERMISSIVE policy, `{public}`):
   - **ALL** (`Service role only access for credential secrets`):
     `USING ((auth.jwt() ->> 'role') = 'service_role')` / `WITH CHECK ((auth.jwt() ->> 'role') = 'service_role')`

3. **`public.credential_rotations`** (2 PERMISSIVE policies, `{public}`):
   - **SELECT** (`Admins and Owners can view credential rotations`):
     `credential_id IN (SELECT id FROM credential_records WHERE organization_id IN (SELECT organization_id FROM organization_memberships WHERE clerk_user_id = clerk_user_id() AND lower(role) = ANY (ARRAY['owner', 'admin'])))`
   - **ALL** (`Service role can manage credential rotations`):
     `USING ((auth.jwt() ->> 'role') = 'service_role')` / `WITH CHECK ((auth.jwt() ->> 'role') = 'service_role')`

4. **`public.credential_access_logs`** (2 PERMISSIVE policies):
   - **SELECT** (`Admins and Owners can view credential access logs`, `{public}`):
     `credential_id IN (SELECT id FROM credential_records WHERE organization_id IN (SELECT organization_id FROM organization_memberships WHERE clerk_user_id = clerk_user_id() AND lower(role) = ANY (ARRAY['owner', 'admin'])))`
   - **INSERT** (`Service role can insert credential access logs`, `{service_role}`):
     `WITH CHECK ((auth.jwt() ->> 'role') = 'service_role')`

### Tier 2 — Release Gates & Approvals

5. **`public.release_gate_approvals`** (3 PERMISSIVE policies, `{public}`):
   - **SELECT / INSERT / UPDATE** (`Users can view...` / `Members can insert...` / `Members can update...`):
     `project_id IN (SELECT id FROM projects WHERE organization_id IN (SELECT organization_id FROM organization_memberships WHERE clerk_user_id = clerk_user_id()))`

6. **`public.human_approvals`** (4 PERMISSIVE policies, `{public}`):
   - **ALL** (`Human approvals service role full access`): `(auth.jwt() ->> 'role') = 'service_role'`
   - **SELECT / INSERT / UPDATE** (`Human approvals read/insert/update by org members or owners`):
     `((organization_id IS NOT NULL AND is_org_member(organization_id)) OR (organization_id IS NULL AND project_id IN (SELECT id FROM projects WHERE created_by = (auth.jwt() ->> 'sub'))))`

7. **`public.release_impacts`** (3 PERMISSIVE policies, `{public}`):
   - **INSERT / UPDATE**: `project_id IN (SELECT id FROM projects WHERE organization_id IN (SELECT organization_id FROM organization_memberships WHERE clerk_user_id = clerk_user_id()))`
   - **SELECT** (`Users can view release impacts for their organization`):
     `((project_id IN (SELECT id FROM projects WHERE organization_id IN (SELECT organization_id FROM organization_memberships WHERE clerk_user_id = clerk_user_id()))) OR (organization_id IN (SELECT organization_id FROM organization_memberships WHERE clerk_user_id = clerk_user_id())))`

8. **`public.release_gate_decisions`** (3 PERMISSIVE policies, `{public}`):
   - **SELECT / INSERT / UPDATE**:
     `project_id IN (SELECT id FROM projects WHERE organization_id IN (SELECT organization_id FROM organization_memberships WHERE clerk_user_id = clerk_user_id()))`

9. **`public.releases`** (3 PERMISSIVE policies, `{public}`):
   - **SELECT / INSERT / UPDATE**:
     `((organization_id IS NOT NULL AND is_org_member(organization_id)) OR (organization_id IS NULL AND project_id IN (SELECT id FROM projects WHERE created_by = clerk_user_id())))`

10. **`public.release_checks`** (3 PERMISSIVE policies, `{public}`):
    - **SELECT / INSERT / UPDATE**:
      `((organization_id IS NOT NULL AND is_org_member(organization_id)) OR (organization_id IS NULL AND project_id IN (SELECT id FROM projects WHERE created_by = clerk_user_id())))`

11. **`public.release_decisions`** (2 PERMISSIVE policies, `{public}`):
    - **SELECT / INSERT**:
      `((organization_id IS NOT NULL AND is_org_member(organization_id)) OR (organization_id IS NULL AND project_id IN (SELECT id FROM projects WHERE created_by = clerk_user_id())))`

12. **`public.release_gate_policies`** (3 PERMISSIVE policies, `{public}`, hardened in Prompt 81):
    - Enforces `p.organization_id` alignment on both INSERT and UPDATE, plus strict personal workspace isolation (`p.organization_id IS NULL AND p.created_by = (auth.jwt() ->> 'sub') AND release_gate_policies.organization_id IS NULL`).

---

## 4. New Integration Scenarios (Scenarios 16–29)

| Scenario # | Group | Target Tables | Controls & Boundaries Exercised | Outcome |
| :-: | :--- | :--- | :--- | :---: |
| **16** | Tier 1 (G1) | `credential_records`, `credential_secrets` | Tenant A/B read isolation, Org A admin CRUD, Org A developer read-only RBAC, `credential_secrets` service-role-only access, personal/anon denial | **PASS** |
| **17** | Tier 1 (G1) | `credential_records` | Project/org alignment on INSERT & UPDATE (`orgA` + `projectB`) and Tenant B SELECT metadata leak check | **FAIL (Vuln Confirmed)** |
| **18** | Tier 1 (G2) | `credential_rotations`, `credential_access_logs` | Admin-only tenant read, non-admin developer denial, personal/anon denial, client-side INSERT/UPDATE/fabrication rejection | **PASS** |
| **19** | Tier 2 (G3) | `release_gate_approvals`, `human_approvals` | Cross-tenant read/approve denial, Tenant A positive workflows, Personal User C `human_approvals` support vs org-gated `release_gate_approvals` | **PASS** |
| **20** | Tier 2 (G3) | `human_approvals` | Project/org alignment on INSERT & UPDATE (`organization_id = Org A`, `project_id = Project B`) | **FAIL (Vuln Confirmed)** |
| **21** | Tier 2 (G3) | `release_gate_approvals` | Cross-tenant `organization_id` alignment on INSERT & UPDATE (`project_id = Project A`, `organization_id = Org B`) | **FAIL (Vuln Confirmed)** |
| **22** | Tier 2 (G4) | `release_impacts`, `release_gate_decisions` | Cross-tenant read/insert/update denial, Tenant A positive controls, personal/anon denial, admin DB integrity check | **PASS** |
| **23** | Tier 2 (G4) | `release_impacts` | Cross-tenant `organization_id` mismatch on INSERT/UPDATE (`project_id = Project A`, `organization_id = Org B`) + Tenant B SELECT pollution leak | **FAIL (Vuln Confirmed)** |
| **24** | Tier 2 (G4) | `release_gate_decisions` | Cross-tenant `organization_id` mismatch on INSERT & UPDATE (`project_id = Project A`, `organization_id = Org B`) | **FAIL (Vuln Confirmed)** |
| **25** | Tier 2 (G5) | `releases`, `release_checks` | Cross-tenant read/update/org-reassignment denial, Tenant A positive controls, Personal User C positive & private controls, anon denial | **PASS** |
| **26** | Tier 2 (G5) | `releases` | Project/org mismatch on INSERT & UPDATE (`orgA` + `projectB`) + NULL `organization_id` on org-owned `projectA` | **FAIL (Vuln Confirmed)** |
| **27** | Tier 2 (G5) | `release_checks` | Project/org mismatch on INSERT & UPDATE (`orgA` + `projectB`) + NULL `organization_id` on org-owned `projectA` | **FAIL (Vuln Confirmed)** |
| **28** | Tier 2 (G6) | `release_decisions`, `release_gate_policies` | Cross-tenant read/insert denial, Tenant A positive controls, Personal User C `release_decisions` & personal `release_gate_policies` positive/negative controls | **PASS** |
| **29** | Tier 2 (G6) | `release_decisions` | Project/org mismatch (`orgA` + `projectB`) + NULL `organization_id` on org-owned `projectA` | **FAIL (Vuln Confirmed)** |

---

## 5. Identity Matrix Coverage

Every integration group exercised distinct cryptographically signed HS256 JWTs and service-role credentials:
- **Tenant A Admin (`tenantAClient`)**: Active `admin` in `testOrgAId`.
- **Tenant A Non-Admin Member (`tenantAMemberClient`)**: Active `developer` in `testOrgAId` (created inside Tier 1 nested suite so Scenarios 1–15 membership counts remain unchanged).
- **Tenant B Admin (`tenantBClient`)**: Active `admin` in `testOrgBId`.
- **Personal User C (`personalUserCClient`)**: No `org_id` claim; owner of `testPersonalProjectCId`.
- **Unauthenticated Client (`unauthenticatedClient`)**: `anon` key only, no user JWT.
- **Trusted Backend (`adminClient`)**: `service_role` key used for fixture setup, `credential_secrets` positive backend verification, post-denial state verification, and cleanup.

---

## 6. Positive and Negative Test Results

### Full Suite Results (`pnpm run test:rls:isolated -- --local`)
- **Test File:** `frontend/tests/supabase_tenant_isolation.integration.test.ts`
- **Total Scenarios:** 29
- **Passed:** 21 (Scenarios 1–16, 18, 19, 22, 25, 28)
- **Failed:** 8 (Scenarios 17, 20, 21, 23, 24, 26, 27, 29 — each confirming an unpatched RLS boundary gap)
- **Skipped:** 0

### Supporting Unit & Domain Suites
- `frontend/tests/supabase_rls_preflight.test.ts`: **48 passed, 0 failed, 0 skipped** (includes new test verifying reverse-dependency cleanup & verification across all Tier 1 and Tier 2 categories)
- `frontend/tests/isolated_rls_runner.test.ts`: **14 passed, 0 failed, 0 skipped**
- Relevant frontend security/domain suites (`credentials_ui.test.ts`, `release_gates.test.ts`, `release_ui.test.ts`, `prompt_52_security_data_integrity.test.ts`, `normalized_api_authorization_tenant_isolation.test.ts`, `authz.test.ts`): **86 passed, 0 failed, 0 skipped**

---

## 7. Credential Confidentiality Findings

1. **`credential_secrets` Is Strictly Backend-Only:** Authenticated users (including Org `owner`/`admin`), non-admin members, Tenant B, Personal User C, and `anon` receive `0` rows on `SELECT` and `42501` on `INSERT`. Only `service_role` (`adminClient`) can access encrypted secret envelopes. No synthetic secrets or encryption metadata were printed in test output.
2. **Role-Based Separation Works as Designed:**
   - `developer` (`tenantAMemberClient`) can `SELECT` `credential_records` metadata, CANNOT `INSERT`/`UPDATE`/`DELETE` `credential_records`, and CANNOT `SELECT` `credential_rotations` or `credential_access_logs` (`0` rows).
   - Org `admin` (`tenantAClient`) can CRUD `credential_records` within Org A and read `credential_rotations` and `credential_access_logs`, but CANNOT insert, update, or delete rotation or access log audit records (`42501` / `0` rows).
3. **Personal Workspaces:** `credential_records` has no personal-workspace (`organization_id IS NULL`) branch; personal inserts fail closed with `42501`.
4. **Confirmed Gap in `credential_records`:** See Section 10 (Finding 1). Also note that `credential_records`, `credential_rotations`, and `credential_access_logs` policies omit `AND status = 'active'` on `organization_memberships` (documented as a defense-in-depth concern).

---

## 8. Release-Gate Authorization Findings

1. **Row-Level Tenant Isolation for Non-Mismatched Rows:** Across `release_gate_approvals`, `human_approvals`, `release_impacts`, `release_gate_decisions`, `releases`, `release_checks`, and `release_decisions`, Tenant A cannot read or mutate Tenant B's properly aligned rows, and `anon` sees `0` rows everywhere.
2. **Personal Workspace Divergence Across Tier 2:**
   - `releases`, `release_checks`, `release_decisions`, `human_approvals`, and `release_gate_policies` explicitly support personal workspace (`organization_id IS NULL`) workflows for the project creator (`created_by`).
   - `release_gate_approvals`, `release_gate_decisions`, and `release_impacts` strictly require `projects.organization_id IN (...)` and therefore block personal workspace (`projects.organization_id IS NULL`) records with `42501`.

---

## 9. Project/Organization Alignment Findings

Every unpatched table in Tier 1 & Tier 2 that accepts both `organization_id` and `project_id` failed alignment validation in one of two ways:

1. **Unvalidated `project_id` When `organization_id` Is Checked (`credential_records`, `human_approvals`, `releases`, `release_checks`, `release_decisions`):**
   - Policies validate `is_org_member(organization_id)` (or `owner`/`admin` in `organization_id`), but omit checking that `projects.organization_id = <table>.organization_id`.
   - Furthermore, on `human_approvals`, `releases`, `release_checks`, and `release_decisions`, the personal branch checks `(organization_id IS NULL AND project_id IN (SELECT id FROM projects WHERE created_by = ...))` **without** requiring `projects.organization_id IS NULL`! Thus a project creator can insert `organization_id = NULL` rows against an organization-owned project (`testProjectAId`), bypassing `is_org_member(orgA)` if ever removed from the org.
2. **Unvalidated `organization_id` When `project_id` Is Checked (`release_gate_approvals`, `release_gate_decisions`, `release_impacts`):**
   - Policies validate `project_id IN (SELECT id FROM projects WHERE organization_id IN (...))`, but omit constraining `<table>.organization_id = p.organization_id`.

---

## 10. Confirmed Vulnerabilities (For Dedicated Prompt 83 Remediation)

| ID | Table & Affected Policies | Exploit Path Verified Empirically | Missing / Insufficient Condition | Expected Secure Behavior |
| :-: | :--- | :--- | :--- | :--- |
| **P82-VULN-01** | `credential_records`<br>(`Owners and Admins can create/update credential records`, `Users can view credential records for their organization`) | Tenant A Admin inserts/updates `credential_records` with `organization_id = Org A` and `project_id = Project B` (Tenant B). Because `SELECT` checks `OR project_id IN (...)`, **Tenant B can read Tenant A's credential metadata row**. | `INSERT` & `UPDATE` omit `EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id AND p.organization_id = credential_records.organization_id)` (when `project_id IS NOT NULL`). | Reject cross-org `project_id` on INSERT/UPDATE (`42501`); Tenant B sees `0` rows. |
| **P82-VULN-02** | `human_approvals`<br>(`Human approvals insert/update by org members or owners`) | Tenant A inserts/updates `human_approvals` with `organization_id = Org A` and `project_id = Project B`. Also allows `organization_id = NULL` on org-owned projects created by User A. | Missing `EXISTS (SELECT 1 FROM projects p WHERE p.id = project_id AND p.organization_id = human_approvals.organization_id)` and missing `p.organization_id IS NULL` in personal branch; `UPDATE` lacks explicit `WITH CHECK`. | Reject mismatched `project_id` and `NULL` org on org-owned projects (`42501`). |
| **P82-VULN-03** | `release_gate_approvals`<br>(`Members can insert/update release gate approvals`) | Tenant A inserts/updates `release_gate_approvals` referencing `project_id = Project A` while setting `organization_id = Org B`. | Policies check `project_id` membership only; omit `organization_id IS NULL OR organization_id = p.organization_id` (and don't enforce `decision_id` belongs to same `project_id`). | Reject mismatched `organization_id` (`42501`). |
| **P82-VULN-04** | `release_impacts`<br>(`Members can create/update release impacts`, `Users can view release impacts for their organization`) | Tenant A inserts/updates `release_impacts` referencing `project_id = Project A` and `organization_id = Org B`. Because `SELECT` includes `OR organization_id IN (...)`, **Tenant B's queries return Tenant A's injected impact row**. | `INSERT`/`UPDATE` omit `organization_id` alignment against `projects.organization_id`. | Reject mismatched `organization_id` (`42501`); Tenant B sees `0` rows. |
| **P82-VULN-05** | `release_gate_decisions`<br>(`Members can insert/update release gate decisions`) | Tenant A inserts/updates `release_gate_decisions` referencing `project_id = Project A` while setting `organization_id = Org B`. | Policies omit `organization_id` alignment check against `projects.organization_id`. | Reject mismatched `organization_id` (`42501`). |
| **P82-VULN-06** | `releases`<br>(`Authorized users can insert/update releases`) | Tenant A inserts/updates `releases` with `organization_id = Org A` and `project_id = Project B`, and can insert `organization_id = NULL` on org-owned `Project A`. | Org branch omits `projects.organization_id = releases.organization_id`; personal branch omits `projects.organization_id IS NULL`. | Reject mismatched `project_id` and `NULL` org on org-owned projects (`42501`). |
| **P82-VULN-07** | `release_checks`<br>(`Authorized users can insert/update release checks`) | Tenant A inserts/updates `release_checks` with `organization_id = Org A` and `project_id = Project B`, and can insert `organization_id = NULL` on org-owned `Project A`. | Org branch omits `projects.organization_id = release_checks.organization_id`; personal branch omits `projects.organization_id IS NULL`. | Reject mismatched `project_id` and `NULL` org on org-owned projects (`42501`). |
| **P82-VULN-08** | `release_decisions`<br>(`Authorized users can record release decisions`) | Tenant A inserts `release_decisions` with `organization_id = Org A` and `project_id = Project B`, and can insert `organization_id = NULL` on org-owned `Project A`. | Org branch omits `projects.organization_id = release_decisions.organization_id`; personal branch omits `projects.organization_id IS NULL`. | Reject mismatched `project_id` and `NULL` org on org-owned projects (`42501`). |

---

## 11. Untested Tables and Reasons

- **`post_release_verifications` & `release_scores`**: Discovered in catalog inventory; deprioritized behind the 12 core credential, approval, decision, impact, check, and release tables in Prompt 82. Note by policy inspection: `post_release_verifications` shares the same unvalidated `organization_id` pattern as `release_impacts`, and `release_scores` uses `(organization_id IS NOT NULL AND is_org_member(...))` without checking `project_id` alignment.
- **Tier 3 Autonomous Agents & Remediation (`fix_remediations`, `fix_evidence`, `autonomous_decisions`, `autonomous_events`, `issue_occurrences`, `issue_remediation_analyses`)**: Scheduled for subsequent coverage milestone after Prompt 83 remediation.
- **Tier 4/5 (`qa_campaigns`, `qa_campaign_tasks`, `qa_feedback_memory`, `qa_history_signals`, `qa_trigger_decisions`, `production_signals`, `change_analyses`, `cicd_gate_results`, `test_evidence`, `reports`, `ai_insights`)**: Scheduled for subsequent coverage expansion.

---

## 12. Fixture Cleanup Evidence

`TestFixtureRegistry` (`frontend/tests/helpers/supabase_rls_preflight.ts`) was expanded to track all 21 fixture categories in strict topological reverse-dependency order (`notification_preferences` -> ... -> `human_approvals` -> `release_gate_approvals` -> `release_impacts` -> `release_checks` -> `release_decisions` -> `release_gate_decisions` -> `release_gate_policies` -> `releases` -> `deployments` -> `project_environments` -> `credential_access_logs` -> `credential_rotations` -> `credential_secrets` -> `credential_records` -> `test_runs` -> `projects` -> `organization_memberships` -> `organizations`).

- Even when the 8 vulnerability-exposing scenarios failed, `afterAll` executed `cleanup()` and fail-closed `verifyCleanedUp()` cleanly without error.
- Post-execution SQL verification against `supabase_db_sculra` confirmed **0 rows** in `credential_records`, `credential_secrets`, `credential_rotations`, `credential_access_logs`, `release_gate_approvals`, `human_approvals`, `release_impacts`, `release_checks`, `releases`, `release_gate_decisions`, `release_decisions`, `release_gate_policies`, and `organizations`.

---

## 13. Production Isolation Evidence

- **Target URL Verified:** `http://127.0.0.1:54321` (`isLocal: true`)
- **Database Provenance:** Database `postgres`, Server Version `17.6`, Docker Image `public.ecr.aws/supabase/postgres:17.6.1.165`
- **Production Guard:** `vycrimzpywqyjhtvvuax.supabase.co`, `sculra.com`, and `api.sculra.com` were never contacted; no production credentials or Clerk production secrets were accessed.

---

## 14. Recommended Next Milestone (Prompt 83)

**Prompt 83 — Targeted RLS Remediation for Credential Vault & Release Gate Alignment (`P82-VULN-01` through `P82-VULN-08`)**:
1. Author a forward-only migration hardening `credential_records`, `human_approvals`, `release_gate_approvals`, `release_impacts`, `release_gate_decisions`, `releases`, `release_checks`, `release_decisions` (and check `post_release_verifications` / `credential_*` `status = 'active'` membership check) to enforce strict `project_id <-> organization_id` co-location and `projects.organization_id IS NULL` in personal branches.
2. Apply the migration to the local PostgreSQL 17.6 stack.
3. Re-run `pnpm run test:rls:isolated -- --local` and verify all **29/29 scenarios pass** with 0 failures and 0 skips.
