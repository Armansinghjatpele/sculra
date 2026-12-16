# Prompt 90 — Sculra Critical Runtime Remediation & Security Verification Report

**Start Date:** 2026-12-16  
**Repository:** `https://github.com/Armansinghjatpele/sculra` (`main`)  
**Baseline HEAD:** `40b35d3a81ff1502522c254b88e7bfd039eef494`  
**Audit Baseline:** [`docs/security/production-readiness-audit-89.md`](./production-readiness-audit-89.md) (`7aca8b565592e1e46d83233268272f359d982816`)  
**Safety Boundary:** Local development + isolated local PostgreSQL 17.6 (`127.0.0.1:54321` / `127.0.0.1:54322`, container `supabase_db_sculra`, image `public.ecr.aws/supabase/postgres:17.6.1.165`) only. Zero connections, queries, or migrations run against production Supabase (`vycrimzpywqyjhtvvuax.supabase.co`), Clerk, Vercel, Railway, or Stripe.

---

## 1. Phase 0 Baseline Verification & Remediation Checklist

### 1.1 Baseline Test Results (`40b35d3a81ff1502522c254b88e7bfd039eef494`)
- `pnpm typecheck`: **PASS** (`frontend` + `worker` cleanly compiled)
- `pnpm lint`: **PASS** (`worker` clean; `frontend` `0 errors, 269 warnings`)
- Frontend targeted authorization/preflight/credential suites (`tests/supabase_rls_preflight.test.ts`, `tests/authz.test.ts`, `tests/normalized_api_authorization_tenant_isolation.test.ts`, `tests/credentials_ui.test.ts`): **4 files, 110 passed**
- Worker targeted execution/campaign/security/credentials/signals suites (`tests/execution_unit.test.ts`, `tests/campaign_engine.test.ts`, `tests/security.test.ts`, `tests/fix_agent_security.test.ts`, `tests/credentials_leakage.test.ts`, `tests/post_release_intelligence.test.ts`): **6 files, 104 passed**
- Isolated local PostgreSQL 17.6 RLS suite (`pnpm run test:rls:isolated -- --local`): **1 file, 45 passed (45)**

### 1.2 Remediation Execution Status Matrix

| Phase | Target / Area | Confirmed Defect & Scope | Dependencies | Status |
|---|---|---|---|---|
| **1** | **Org & Project Authorization** (`organization-access.ts`, `project-access.ts`, `services/db.ts`, callers) | `getAuthContext()` hardcoded `membershipStatus: 'ACTIVE'` ignoring suspended/removed DB memberships; `getProject()` omitted `organizations(clerk_organization_id)` join causing org projects to fail closed; `createProject()` allowed silent fallback to wrong table/null org. | Prerequisite for Phases 2, 5, 7 | `DONE` |
| **2** | **Credential Persistence Lifecycle** (`db.ts`, `/api/credentials/*`, `lib/credentials/*`, `worker/src/credentials/*`) | `createCredentialRecord()` discarded `data.secret` without encrypting into `credential_secrets`; `validate`/`rotate`/audit used in-memory mocks; `/api/credentials` passed Clerk `org_...` string instead of internal org UUID; `KeyManager` allowed fallback seed outside dev/test. | Depends on Phase 1 | `DONE` |
| **3** | **Test-Run Result Integrity** (`job-finalizer.ts`, `job-runner.ts`, `executor.ts`, `campaign/persistence.ts`) | `JobExecutor.executeTestRun()` & `JobRunner` omitted `releaseScore`/`releaseVerdict` on `TEST_RUN` completion; `JobFinalizer` overwrote `test_runs.overall_score = null` without terminal-status guard (clobbering scores and `0` scores); wrote non-existent `release_verdict` column to `test_runs`. | Independent | `DONE` |
| **4** | **Campaign Planning Correctness** (`lib/campaigns/domains.ts`, `campaigns/route.ts`, `db.ts`, `planner.ts`, `policy.ts`, `campaign/executor.ts`) | `POST /api/campaigns` persisted lowercase `enabledDomains` (`'discovery'`, `'strategy'`, `'auth'`) while worker planner filtered uppercase `CampaignDomain` (`'DISCOVERY'`, etc.) and `DEFAULT_CAMPAIGN_POLICY` included invalid `'STRATEGY'`, producing `0`-task campaigns. | Depends on Phase 1 | `DONE` |
| **5** | **Webhook Integrity & Dedup Scoping** (`webhooks/clerk`, `webhooks/github`, `webhooks/signals`, `webhooks/deployments`, `webhook-ingestion.ts`, migration `20261216000000`) | Clerk webhook called `req.json()`+`JSON.stringify()` before Svix check, lacked `svix-id` ledger, used non-idempotent `.insert()`, dropped `organization.deleted`/`user.deleted` revocations, swallowed out-of-order org membership errors as `200`; GitHub webhook ran DB queries & revealed `NO_MATCHING_PROJECT` before HMAC; `production_signals` dedup index was global instead of project-scoped. | Local forward-only migration `20261216000000` | `DONE` |
| **6** | **Browser & Worker Execution Security** (`shared/utils/security.ts`, `worker/src/security/*`, 7 Playwright sites, `api-qa/*`, `test-runner.ts`) | Lexical SSRF exempted `.enterprise.internal`; `allowLocalhost: true` allowed private IPs unless restricted to loopback; zero DNS-rebinding checks; Playwright had zero redirect/subresource SSRF interception (`302 -> 169.254.169.254`, LAN `fetch()`); `TestRunner.runCommand()` leaked `process.env` secrets into shell `exec()`. | Independent | `DONE` |
| **7** | **Service-Role Removal & Complete API RBAC Inventory** (All `78` non-webhook API routes + `4` webhooks) | `41/78` non-webhook routes lacked centralized RBAC; `9` user routes invoked `getSupabaseServiceClient()` bypassing RLS (`evaluate` queried non-existent `bug_observations`, `override` allowed creator escalation); `cicd` used `Math.random()` and leaked secrets; `autonomous/approvals` skipped project verification & trusted client verification flags. | Depends on Phase 1 & 6 | `DONE` |

---

## 2. Detailed Phase-by-Phase Security & Runtime Remediation

### Phase 1 — Organization & Project Authorization

- **Severity:** Critical (`CVSS 8.8` — Broken Access Control / Tenant Isolation Failure & Core Workflow Outage)
- **Root Cause:**
  1. `frontend/lib/authz/organization-access.ts` hardcoded `membershipStatus: 'ACTIVE'` inside `getAuthContext()` without verifying `public.organization_memberships.status` (`active`, `suspended`, `removed`, `invited`) or resolving `organizations.id`.
  2. `frontend/services/db.ts` (`getProject()`) omitted the `organizations(clerk_organization_id)` join while `requireProjectAccess()` (`frontend/lib/authz/project-access.ts`) checked `project.organization_id`, `project.created_by`, and `projectClerkOrg` — failing closed on organization projects or losing tenant boundary isolation across multi-org users.
  3. `createProject()` (`frontend/services/db.ts`) referenced a non-existent `organization_members` table and risked downgrading failed org lookups to `organization_id: null`.
- **Attack / Failure Scenario:**
  - Removed or suspended organization members continued passing app-layer RBAC until Clerk session expiry.
  - Authorized organization members calling `requireProjectPermission()` routes failed closed (`404 ResourceAccessDeniedError`) because `getProject()` omitted `clerk_organization_id` / dual camel/snake properties.
- **Affected Files:**
  - `frontend/lib/authz/organization-access.ts`
  - `frontend/lib/authz/project-access.ts`
  - `frontend/services/db.ts`
  - `frontend/tests/authz.test.ts`
  - `frontend/tests/normalized_api_authorization_tenant_isolation.test.ts`
  - `frontend/tests/phase1_authorization.test.ts` (new)
- **Fix Implemented:**
  - Exported `resolveAuthContext()` and `verifyActiveOrganizationMembership()` in `organization-access.ts`, querying `organizations` and `organization_memberships` and throwing `OrgAccessDeniedError` (`403`) on missing, removed, suspended, or invited memberships while deriving the authoritative Sculra role from the DB row.
  - Hardened `requireProjectAccess()` to fail closed whenever `organization_id` / `clerk_organization_id` or personal `created_by` mismatches or is missing.
  - Updated `getProject()`, `createProject()`, `getOrganizationMembers()`, and `inviteOrganizationMember()` in `services/db.ts` to join `organizations(clerk_organization_id)`, expose normalized ownership metadata, and never downgrade org projects to personal (`organization_id: null`).
- **Why Previous Tests Missed It:** Existing RBAC unit tests passed synthetic `AuthContext` objects directly or mocked `getProject()` without verifying real DB membership status transitions or missing joined fields.
- **Regression Tests Added:** `frontend/tests/phase1_authorization.test.ts` (`12` tests covering OWNER/ADMIN/DEVELOPER/VIEWER, non-member, removed/suspended member, personal project owner vs non-owner, cross-org access) and Scenario 46 in `frontend/tests/supabase_tenant_isolation.integration.test.ts`.
- **DB Migration / Schema Impact:** None (`organizations` and `organization_memberships` already existed in PostgreSQL).
- **Verification Commands & Results:** Verified via `phase1_authorization.test.ts` (`12 passed`), full `frontend` test suite, and local PostgreSQL 17.6 RLS suite Scenario 46.
- **Production Readiness Impact:** Restores working organization-scoped `requireProjectPermission()` enforcement across all app APIs while closing stale-session access for removed/suspended members.

---

### Phase 2 — Encrypted Credential Vault Persistence & Cross-Tenant Guard

- **Severity:** Critical (`CVSS 8.6` — Silent Secret Data Loss + Cross-Tenant Vault Boundary Risk)
- **Root Cause:**
  1. `createCredentialRecord()` in `frontend/services/db.ts` masked the submitted `data.secret` preview and dropped the plaintext secret without encrypting or writing into `public.credential_secrets`.
  2. `validateCredentialRecord()`, `rotateCredentialRecordKey()`, `getCredentialRotations()`, and `getCredentialAccessLogs()` operated purely on in-memory arrays.
  3. `/api/credentials/*` passed Clerk `org_...` strings instead of internal `organizations.id` UUIDs and allowed body/query org spoofing.
  4. `worker/src/credentials/crypto/key-manager.ts` enabled a deterministic test-seed fallback whenever `process.env.NODE_ENV` was unset; `VaultService` lacked lazy worker Supabase initialization (`setSupabaseClient` / `createConfiguredSupabaseClient`).
  5. `getSupabaseServiceClient()` lacked a fail-closed guard against `SUPABASE_SERVICE_ROLE_KEY` matching `NEXT_PUBLIC_SUPABASE_ANON_KEY` in production.
- **Attack / Failure Scenario:**
  - Customer-saved API keys/tokens appeared created (`ACTIVE` metadata), yet workers had zero encrypted secret rows in `credential_secrets`, causing authenticated runs to fail.
  - Missing `NODE_ENV` in misconfigured worker runtimes could derive predictable encryption keys from the fallback test seed.
- **Affected Files:**
  - `frontend/lib/credentials/crypto.ts` (new AES-256-GCM envelope module byte-compatible with worker `SecretEncryptor`)
  - `frontend/lib/credentials/route-guard.ts` (new `requireScopedCredentialAccess()` guard)
  - `frontend/lib/supabase.ts`
  - `frontend/services/db.ts`
  - `frontend/app/api/credentials/route.ts`, `[credentialId]/route.ts`, `[credentialId]/rotate/route.ts`, `[credentialId]/revoke/route.ts`, `[credentialId]/validate/route.ts`
  - `worker/src/credentials/crypto/key-manager.ts`, `worker/src/credentials/vault-service.ts`
  - `frontend/tests/phase2_credentials.test.ts` (new), `worker/tests/credentials_leakage.test.ts`, `frontend/tests/supabase_tenant_isolation.integration.test.ts` (Scenario 47)
- **Fix Implemented:**
  - Encrypted secrets with AES-256-GCM into `public.credential_secrets` via `getSupabaseServiceClient()` with compensating rollback deleting the `credential_records` metadata row on encryption config or DB write failures.
  - Implemented transactional key rotation (`credential_secrets` re-encryption + `credential_rotations` audit insert + rollback on failure) and DB-backed access logging & validation updates.
  - Enforced `requireOrganizationMembership` + `internalOrgId` + `requireScopedCredentialAccess` + secret redaction across all 5 `/api/credentials/*` endpoints.
  - Hardened `KeyManager` (test seed only in explicit `NODE_ENV=test|development` when `SCULRA_REQUIRE_VAULT_KEY !== 'true'`, minimum 16-char key entropy check) and wired `VaultService` to `createConfiguredSupabaseClient({})`.
- **Why Previous Tests Missed It:** `credentials_ui.test.ts` mocked Supabase errors triggering `useFallback` demo-mode arrays rather than verifying PostgreSQL `credential_secrets` persistence and compensating rollback.
- **Regression Tests Added:** `frontend/tests/phase2_credentials.test.ts` (`7` tests), `worker/tests/credentials_leakage.test.ts` hardening tests, and local PostgreSQL Scenario 47 (`credential_records` + encrypted `credential_secrets` + rotation + `ON DELETE CASCADE`).
- **DB Migration / Schema Impact:** None (`credential_records`, `credential_secrets`, `credential_rotations`, `credential_access_logs` schema & RLS already existed).
- **Verification Commands & Results:** Verified via `phase2_credentials.test.ts`, `credentials_leakage.test.ts`, `typecheck`, and local PG RLS Scenario 47.
- **Production Readiness Impact:** Ensures user-configured credentials are encrypted at rest in `credential_secrets` and readable only by authenticated service-role workers and authorized org admins. (Requires `SCULRA_VAULT_ENCRYPTION_KEY` in production env.)

---

### Phase 3 — Test-Run Score & Terminal State Integrity

- **Severity:** High (`CVSS 7.4` — Data Corruption & False Pass/Null Score Integrity Bug)
- **Root Cause:**
  1. `JobExecutor.executeTestRun()` (`worker/src/executor.ts`) and `JobRunner.runJob()` (`worker/src/execution/job-runner.ts`) omitted `releaseScore` & `releaseVerdict` on `TEST_RUN` completion.
  2. `JobFinalizer.finalizeJob()` (`worker/src/execution/job-finalizer.ts`) unconditionally set `test_runs.overall_score = null`, wrote a non-existent `release_verdict` column to `test_runs` (triggering `PGRST204` against real PostgREST), and lacked an active-state `.in('status', activeStatuses)` atomic guard — letting stale/late workers overwrite `cancelled`/`completed` runs or erase valid `0` scores.
  3. Companion `test_runs` finalization in `JobRunner` mapped cancelled campaigns to `'failed'` and lacked active-status guards.
- **Attack / Failure Scenario:** Completed manual test runs lost their release readiness scores (`NULL`), zero scores were overwritten as missing, and late or cancelled worker finalizations clobbered terminal run state.
- **Affected Files:**
  - `worker/src/execution/job-finalizer.ts`, `worker/src/execution/job-runner.ts`, `worker/src/executor.ts`, `worker/src/campaign/persistence.ts`
  - `worker/tests/execution_unit.test.ts`, `worker/tests/onboarding_execution.test.ts`
- **Fix Implemented:**
  - Propagated `releaseScore` & `releaseVerdict` through `executeTestRun()` and `JobRunner.runJob()` for both `TEST_RUN` and `CAMPAIGN`.
  - Made `JobFinalizer.finalizeJob()` concurrency-safe and idempotent via active-status guards (`.in('status', ['queued', 'running'])` on `test_runs`, `['QUEUED', 'PLANNING', 'READY', 'RUNNING', 'PAUSED', 'CANCELLING']` on `qa_campaigns`), pre/post lease conflict detection, exact clamping (`0..100` preserving integer `0`), omitting non-existent `test_runs.release_verdict`, and preserving `overall_score = null` (never synthetic `50`/`100`) on unmeasured runs while refusing to erase scores on late `CANCELLED`/`TIMEOUT`.
- **Why Previous Tests Missed It:** `onboarding_execution.test.ts` mocked Supabase `.update()` without schema validation and asserted a non-existent `release_verdict` column on `test_runs`.
- **Regression Tests Added:** `6` dedicated Phase 3 regression tests inside `worker/tests/execution_unit.test.ts` (`describe('9. Phase 3...')`), plus `cd_automation_hardening.test.ts` score preservation & null-score checks.
- **DB Migration / Schema Impact:** None (`test_runs` and `qa_campaigns` schemas unchanged).
- **Verification Commands & Results:** Verified via `execution_unit.test.ts`, `cd_automation_hardening.test.ts`, `onboarding_execution.test.ts`, `production_worker.test.ts`, and `multi_worker_e2e.test.ts`.
- **Production Readiness Impact:** Manual test runs and autonomous campaigns preserve real scores (`0` through `100` or truthful `null`) and cannot be corrupted by retries or cancellations.

---

### Phase 4 — Campaign Domain Normalization & 0-Task Plan Prevention

- **Severity:** High (`CVSS 7.1` — Broken Core Autonomous QA Workflow)
- **Root Cause:**
  1. `POST /api/campaigns` (`frontend/app/api/campaigns/route.ts`) defaulted to and persisted lowercase domain names (`'discovery'`, `'product'`, `'strategy'`, `'auth'`, etc.) inside `enabledDomains`.
  2. `AutonomousCampaignPlanner` (`worker/src/campaign/planner.ts`) checked strict uppercase `CampaignDomain` identifiers (`'DISCOVERY'`, etc.) when `enabledDomains` overrode `domains`, yielding `0` planned tasks and false `COMPLETED` runs.
  3. `DEFAULT_CAMPAIGN_POLICY.defaultDomains` (`worker/src/campaign/policy.ts`) contained an invalid `'STRATEGY' as any` entry.
- **Attack / Failure Scenario:** Creating a campaign from the UI or API with default/lowercase domains caused the autonomous worker to plan `0` tasks and report an empty success.
- **Affected Files:**
  - `frontend/lib/campaigns/domains.ts` (new canonical 14-domain validator & alias mapper)
  - `frontend/app/api/campaigns/route.ts`, `frontend/services/db.ts`
  - `worker/src/campaign/policy.ts`, `worker/src/campaign/planner.ts`, `worker/src/campaign/executor.ts`
  - `frontend/tests/phase4_campaign_planning.test.ts` (new), `worker/tests/campaign_engine.test.ts`
- **Fix Implemented:**
  - Normalized legacy aliases (`auth`->`AUTHORIZATION`, `strategy`->`FUNCTIONAL`, `journeys`->`JOURNEY`, `a11y`->`ACCESSIBILITY`, `api_qa`->`API`) and strictly rejected empty/unknown domains (`400 CampaignDomainValidationError`).
  - Converted `POST`/`GET /api/campaigns` to `requireProjectPermission(..., CAMPAIGNS_CREATE / CAMPAIGNS_READ)`.
  - Fixed `DEFAULT_CAMPAIGN_POLICY.defaultDomains`, defaulted `'AUTHORIZATION'` roles to `['ANONYMOUS']` when omitted, normalized `enabledDomains`/`domains` in `planner.ts` & `campaign/executor.ts`, and threw an explicit error on `0`-task plans rather than marking them `COMPLETED`.
- **Why Previous Tests Missed It:** Frontend UI tests and worker planner tests tested separately using lowercase mocks on one side and uppercase enums on the other.
- **Regression Tests Added:** `frontend/tests/phase4_campaign_planning.test.ts` (`4` end-to-end API->Planner tests) and `worker/tests/campaign_engine.test.ts` normalization & empty-plan guards.
- **DB Migration / Schema Impact:** None.
- **Verification Commands & Results:** Verified via `phase4_campaign_planning.test.ts`, `campaign_ui.test.ts`, `campaign_engine.test.ts`, and `sources_e2e.test.ts`.
- **Production Readiness Impact:** UI-created campaigns reliably translate into non-empty worker QA execution plans across all 14 domains.

---

### Phase 5 — Webhook Authenticity, Idempotency Ledger & Tenant-Scoped Deduplication

- **Severity:** High (`CVSS 7.8` — Auth Bypass / Webhook Verification Failure / Cross-Tenant Collision)
- **Root Cause:**
  1. `frontend/app/api/webhooks/clerk/route.ts` called `await req.json()` then re-serialized `JSON.stringify(payload)` before `svix` HMAC verification, used non-idempotent `.insert()`, lacked `svix-id` ledger tracking, ignored `organization.deleted`, did not revoke memberships on `user.deleted`, and returned HTTP `200` on out-of-order `organizationMembership.*`.
  2. `frontend/app/api/webhooks/github/route.ts` queried `cicd_webhook_events` and `projects` (even leaking `NO_MATCHING_PROJECT` before signature verification) and failed open on non-conflict DB errors.
  3. `worker/src/signals/webhook-ingestion.ts` and `production_signals` unique index `idx_production_signals_provider_id` deduplicated by `(provider, provider_signal_id)` globally without `project_id`, letting Tenant B's signal collide with Tenant A's ingestion or lookup `webhook_secret` instead of `ci_webhook_secret`.
- **Attack / Failure Scenario:**
  - Unauthenticated attackers could probe private GitHub repo existence via `NO_MATCHING_PROJECT` responses on forged webhook payloads.
  - Real Clerk webhooks with non-compact JSON formatting failed Svix HMAC verification.
  - Re-delivered Clerk/GitHub events or shared Sentry/Datadog alert IDs across two tenants caused duplicate processing or silent cross-tenant drops.
- **Affected Files:**
  - `supabase/migrations/20261216000000_webhook_idempotency_and_signal_dedup_scoping.sql` (new, applied locally only)
  - `frontend/app/api/webhooks/clerk/route.ts`, `github/route.ts`, `signals/[provider]/route.ts`, `deployments/[provider]/route.ts`
  - `worker/src/signals/webhook-ingestion.ts`
  - `frontend/tests/phase5_webhooks.test.ts` (new), `frontend/tests/supabase_tenant_isolation.integration.test.ts` (catalog count update + Scenario 48), `worker/tests/post_release_intelligence.test.ts`
- **Fix Implemented:**
  - Read exact raw body (`await req.text()`) before `svix.verify()`, recorded durable `svix-id` state in RLS-locked `public.clerk_webhook_events` (`TO service_role` only), handled `user.deleted`/`organization.deleted` cleanup, and returned retryable `503` on out-of-order `organizationMembership.*`.
  - Moved `verifyGitHubSignatureWithVault()` before all DB lookups/error disclosures on `/api/webhooks/github`, enforced conflict/audit fail-closed handling, and validated `ci_webhook_secret`.
  - Scoped `idx_production_signals_project_provider_id` by `(project_id, provider, provider_signal_id)` and updated `WebhookSignalIngestion` + webhook routes to scope dedup by `project_id`.
- **Why Previous Tests Missed It:** Existing webhook tests mocked Clerk/GitHub helpers with compact `JSON.stringify` bodies or skipped multi-tenant signal collision & live PG index uniqueness.
- **Regression Tests Added:** `frontend/tests/phase5_webhooks.test.ts` (`5` tests), `worker/tests/post_release_intelligence.test.ts` cross-tenant dedup assertions, and local PG Scenario 48 verifying `clerk_webhook_events` denial for `anon`/`authenticated` and project-scoped signal dedup.
- **DB Migration / Schema Impact:** Local migration `20261216000000_webhook_idempotency_and_signal_dedup_scoping.sql` added `public.clerk_webhook_events` (RLS enabled, `FORCE ROW LEVEL SECURITY`, `TO service_role` only) and replaced global `idx_production_signals_provider_id` with project-scoped `idx_production_signals_project_provider_id`. (`public` schema totals: `56` tables, `142` policies.) **Not yet pushed to production Supabase.**
- **Verification Commands & Results:** Verified via `phase5_webhooks.test.ts`, `post_release_intelligence.test.ts`, `cd_automation_release_gates.test.ts`, `npx supabase migration list --local`, and `pnpm run test:rls:isolated -- --local` (`48/48`).
- **Production Readiness Impact:** Eliminates unauthenticated webhook probing, ensures raw-body Svix reliability, and isolates cross-tenant signal ingestion once migration `20261216000000` is reviewed and applied during deployment.

---

### Phase 6 — Browser Redirect/Subresource SSRF Egress Guard, DNS Rebinding & FixAgent Child Env Isolation

- **Severity:** Critical (`CVSS 9.1` — SSRF & Child-Process Credential Leakage)
- **Root Cause:**
  1. `shared/utils/security.ts` and `worker/src/security/ssrf.ts` included a blanket `.enterprise.internal` exemption, permitted non-loopback private ranges when `allowLocalhost: true`, lacked CGNAT (`100.64.0.0/10`) / IPv6 NAT64 / zone-ID checks, and had no DNS resolution verification (leaving DNS rebinding open).
  2. All 7 Playwright browser execution modules (`runner.ts` x3, `discovery.ts`, `campaign/executor.ts`, `journeys/executor.ts`, `visual/engine.ts`, `accessibility/scanner.ts`, `accessibility/responsive.ts`) and `frontend/app/api/projects/check-connection/route.ts` lacked runtime HTTP redirect & subresource/fetch SSRF interception (`302 -> 169.254.169.254` bypassed lexical URL checks).
  3. `worker/src/fix-agent/test-runner.ts` spread the entire parent `...process.env` into child shell `exec()`, leaking `SUPABASE_SERVICE_ROLE_KEY`, `SCULRA_VAULT_ENCRYPTION_KEY`, `CLERK_SECRET_KEY`, and provider API keys to target repo test suites.
- **Attack / Failure Scenario:**
  - A malicious test URL returning `302 Location: http://169.254.169.254/latest/meta-data` or `<img src="http://10.0.0.5/">` / `fetch('http://evil.internal/')` caused Playwright headless Chromium or `api-qa` HTTP clients to probe cloud metadata or internal services.
  - A crafted target repo `package.json` `test` script in FixAgent dumped all worker secrets from child process `process.env`.
- **Affected Files:**
  - `shared/utils/security.ts`, `frontend/lib/security/url-ssrf.ts` (new), `frontend/app/api/projects/route.ts`, `frontend/app/api/projects/check-connection/route.ts`, `frontend/app/api/test-runs/route.ts`
  - `worker/src/security/ssrf.ts`, `worker/src/security/playwright-guard.ts` (new), `worker/src/security/index.ts`
  - `worker/src/runner.ts`, `discovery.ts`, `campaign/executor.ts`, `journeys/executor.ts`, `visual/engine.ts`, `accessibility/scanner.ts`, `accessibility/responsive.ts`
  - `worker/src/api-qa/executor.ts`, `worker/src/api-qa/openapi.ts`, `worker/src/fix-agent/test-runner.ts`
  - `worker/tests/security.test.ts`, `worker/tests/phase6_execution_security.test.ts` (new), `worker/tests/notifications_e2e.test.ts`
- **Fix Implemented:**
  - Removed `.enterprise.internal` exemption, added CGNAT/multicast/NAT64/zone-ID checks, restricted `allowLocalhost: true` strictly to explicit loopback hosts (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`), and added async `validateTargetUrlWithDns()` / `validateServerUrlWithDns()`.
  - Built `attachPlaywrightSsrfGuard()` using Playwright wildcard `route('**/*', ...)` + `route.fetch({ maxRedirects: 0 })` inspecting every initial request, `3xx` `Location` header, XHR/fetch, and subresource URL before dialing while fulfilling safe `3xx` responses cleanly back to Chromium (preserving `Set-Cookie` and navigation URL updates for authenticated flows).
  - Hardened `TestRunner` with `buildSafeTestRunnerEnv()` (minimal OS-only env allowlist, zero secrets) and `validateTestRunnerCommand()` (allowlisted runner binaries, rejecting shell chaining/substitution).
- **Why Previous Tests Missed It:** Existing `security.test.ts` tested only synchronous lexical URL strings on `validateTargetUrl()`, while Playwright tests used clean HTML fixtures without 302 metadata redirects or secret-env inspection in `TestRunner`.
- **Regression Tests Added:** `worker/tests/phase6_execution_security.test.ts` (real headless Chromium testing `302 -> 169.254.169.254`, private LAN `<img>` / `.internal` `fetch()`, DNS rebinding, and real spawned child process verifying stripped secrets) + expanded `worker/tests/security.test.ts`.
- **DB Migration / Schema Impact:** None.
- **Verification Commands & Results:** Verified via `phase6_execution_security.test.ts`, `security.test.ts`, `fix_agent_security.test.ts`, `authenticated_e2e.test.ts`, and `performance_e2e.test.ts`.
- **Production Readiness Impact:** Closes SSRF, DNS-rebinding, browser-redirect metadata exfiltration, and child-process secret leakage paths before any external worker jobs run untrusted URLs/repos.

---

### Phase 7 — Complete API RBAC Enforcement & User-Facing Service-Role Removal

- **Severity:** Critical (`CVSS 8.4` — Missing Function-Level Authorization, Creator Escalation, Secret Exposure & Forged Approval Attestation)
- **Root Cause:**
  1. `41` of `78` non-webhook API routes validated only raw Clerk `auth()` + `getProject()` without centralized `requirePermission` / `requireProjectPermission` RBAC checks, allowing low-privilege org `VIEWER` or `DEVELOPER` members to mutate CI/CD settings, release gates, fixes, or test runs.
  2. `9` user-facing routes invoked `getSupabaseServiceClient()`, bypassing PostgreSQL RLS:
     - `release-gates/evaluate` queried non-existent table `bug_observations` and silently ignored decision insert errors.
     - `releases/[releaseId]/override` granted override escalation if `project.createdBy === userId` or Clerk session claim matched `admin`.
     - `releases/[releaseId]/approve` lacked atomic `PENDING` status checks, project scoping on decision lookup, DB error checks, and used Clerk session `orgRole` instead of DB-verified RBAC role.
     - `signals/route.ts` trusted `authContext.orgId || body.organizationId` instead of verified `project.organization_id`.
  3. `projects/[id]/cicd/route.ts` returned plaintext `ciWebhookSecret` on `GET` and generated new webhook secrets with weak `Math.random()`.
  4. `projects/[id]/autonomous/approvals/route.ts` (`POST`) lacked RBAC, omitted `fix_remediations` project verification, trusted client booleans `verificationPassed = true` / `securityChecksPassed = true`, and wrote wrong column names and `'PENDING'` (violating PG CHECK `status IN ('APPROVAL_REQUIRED', ...)`).
  5. `notifications/*` (`GET`, `PATCH`, `POST`) allowed `?orgId=` / `body.organization_id` override attempts.
- **Attack / Failure Scenario:**
  - A `VIEWER` or `DEVELOPER` who previously created a project inside an org could override blocked release gates via `releases/[releaseId]/override`.
  - Any `VIEWER` could read raw CI/CD webhook secrets, regenerate weak tokens, forge remediation human approval requests for failed remediations, or start/cancel runs.
- **Affected Files:**
  - `frontend/lib/authz/route-error.ts` (new standardized `AuthorizationError` -> HTTP mapper)
  - All `38` newly hardened API route handlers (`release-gates/*`, `releases/[releaseId]/{approve,override}`, `deployments/[deploymentId]/{gate,trigger-qa,post-release}`, `signals/*`, `cicd`, `autonomous/{approvals,decisions,events,health,timeline}`, `fixes/*`, `issues/*`, `campaigns/*`, `sources/[sourceId]/{capabilities,health,snapshots}`, `test-runs/*`, `projects/{route,check-connection}`, `notifications/{route,preferences,subscriptions}`, `approvals/[approvalId]/{approve,reject}`)
  - `frontend/services/db.ts` (removed weak `Math.random()` CI fallback secret)
  - `frontend/tests/phase7_route_rbac.test.ts` (new), `frontend/tests/test-runs.test.ts`
- **Fix Implemented:**
  - Converted ALL `9` user-facing service-role routes to `getSupabaseUserClient(authContext.clerkToken)` + `requireProjectPermission(...)` (zero user-facing routes now invoke `getSupabaseServiceClient()`).
  - Enforced `requirePermission` / `requireProjectPermission` on all remaining `rbca=False` routes so `78/78` non-webhook API routes enforce verified DB membership & role permissions.
  - Replaced `bug_observations` with `issues`, added atomic `PENDING` check on `release_gate_approvals`, masked `ciWebhookSecret` on `GET` while using `crypto.randomBytes(24)` on regeneration, and validated `fix_remediations` DB state in `autonomous/approvals` `POST`.
- **Why Previous Tests Missed It:** Prior authorization tests (`normalized_api_authorization_tenant_isolation.test.ts`) covered only incidents, notification-settings, releases, deployments, environments, and sources while skipping `release-gates`, `override`, `approve`, `cicd`, `autonomous/approvals`, `fixes`, `campaigns/[id]/*`, and `test-runs/*`.
- **Regression Tests Added:** `frontend/tests/phase7_route_rbac.test.ts` (`8` test blocks covering Viewer/Developer/Admin/Removed/Cross-org denial, secret masking, CSPRNG secret rotation, creator-override escalation closure, forged verification rejection, concurrent approval conflict) + updated `frontend/tests/test-runs.test.ts` (`10` tests including Viewer `403`).
- **DB Migration / Schema Impact:** None (leverages existing PostgreSQL RLS policies across all 56 public tables).
- **Verification Commands & Results:** Verified via `phase7_route_rbac.test.ts`, `test-runs.test.ts`, 82-route automated RBAC/service-role scan (`0` un-RBACed non-webhook routes, `0` user-facing `getSupabaseServiceClient()` callers).
- **Production Readiness Impact:** Enforces defense-in-depth (Clerk auth + DB `organization_memberships` RBAC + PostgreSQL JWT RLS) uniformly across the entire Next.js API surface.

---

## 3. Complete 82-Route Authentication, RBAC & Service-Role Inventory

Verified directly across all `82` `frontend/app/api/**/route.ts` endpoints (`78` user-facing routes + `4` webhooks):

| # | API Route (`frontend/app/api/...`) | Methods | Auth / RBAC Enforcement | Permission Constants Enforced | Service Client (`getSupabaseServiceClient`) |
|---|---|---|---|---|---|
| 1 | `campaigns/[id]/cancel/route.ts` | `POST` | `requirePermission` + `getProject` | `CAMPAIGNS_CANCEL` | `No` |
| 2 | `campaigns/[id]/decisions/route.ts` | `GET` | `requireProjectPermission` | `CAMPAIGNS_READ` | `No` |
| 3 | `campaigns/[id]/evidence/route.ts` | `GET` | `requireProjectPermission` | `CAMPAIGNS_READ` | `No` |
| 4 | `campaigns/[id]/progress/route.ts` | `GET` | `requireProjectPermission` | `CAMPAIGNS_READ` | `No` |
| 5 | `campaigns/[id]/route.ts` | `GET` | `requireProjectPermission` | `CAMPAIGNS_READ` | `No` |
| 6 | `campaigns/[id]/start/route.ts` | `POST` | `requirePermission` + `getProject` | `CAMPAIGNS_START` | `No` |
| 7 | `campaigns/[id]/tasks/route.ts` | `GET` | `requireProjectPermission` | `CAMPAIGNS_READ` | `No` |
| 8 | `campaigns/[id]/timeline/route.ts` | `GET` | `requireProjectPermission` | `CAMPAIGNS_READ` | `No` |
| 9 | `campaigns/route.ts` | `POST, GET` | `requireProjectPermission` | `CAMPAIGNS_CREATE`, `CAMPAIGNS_READ` | `No` |
| 10 | `credentials/[credentialId]/revoke/route.ts` | `POST` | `PolicyManager` + `requireScopedCredentialAccess` | `CREDENTIALS_UPDATE` (Admin/Owner) | `No` (in route) |
| 11 | `credentials/[credentialId]/rotate/route.ts` | `POST` | `PolicyManager` + `requireScopedCredentialAccess` | `CREDENTIALS_ROTATE` (Admin/Owner) | `No` (in route) |
| 12 | `credentials/[credentialId]/route.ts` | `GET, PATCH, DELETE` | `getAuthContext` + `PolicyManager` + `requireScopedCredentialAccess` | `CREDENTIALS_READ`, `CREDENTIALS_UPDATE`, `CREDENTIALS_DELETE` | `No` (in route) |
| 13 | `credentials/[credentialId]/validate/route.ts` | `POST` | `PolicyManager` + `requireScopedCredentialAccess` | `CREDENTIALS_VALIDATE` (QA Lead/Admin/Owner) | `No` (in route) |
| 14 | `credentials/route.ts` | `GET, POST` | `requireOrganizationMembership` + `PolicyManager` + `requireProjectAccess` | `CREDENTIALS_READ`, `CREDENTIALS_CREATE` | `No` (in route) |
| 15 | `fixes/[id]/apply/route.ts` | `POST` | `requirePermission` + `getProject` + `PolicyManager` | `FIX_AGENT_APPLY` | `No` |
| 16 | `fixes/[id]/cancel/route.ts` | `POST` | `requireProjectPermission` | `FIX_AGENT_APPLY` | `No` |
| 17 | `fixes/[id]/create-pr/route.ts` | `POST` | `requirePermission` + `getProject` + `PolicyManager` | `FIX_AGENT_CREATE_PR` | `No` |
| 18 | `fixes/[id]/route.ts` | `GET` | `requireProjectPermission` | `FIX_AGENT_READ` | `No` |
| 19 | `fixes/[id]/timeline/route.ts` | `GET` | `requireProjectPermission` | `FIX_AGENT_READ` | `No` |
| 20 | `issues/[id]/remediation/route.ts` | `GET` | `requireProjectPermission` | `ISSUES_READ` | `No` |
| 21 | `issues/[id]/timeline/route.ts` | `GET` | `requireProjectPermission` | `ISSUES_READ` | `No` |
| 22 | `notifications/[id]/route.ts` | `PATCH` | `getAuthContext` + `.permissions.has` | `NOTIFICATIONS_READ` | `No` |
| 23 | `notifications/preferences/route.ts` | `GET, PATCH` | `getAuthContext` + `.permissions.has` + org spoof guard | `NOTIFICATIONS_READ`, `NOTIFICATIONS_PREFERENCES_UPDATE` | `No` |
| 24 | `notifications/read-all/route.ts` | `POST` | `getAuthContext` + `.permissions.has` | `NOTIFICATIONS_READ` | `No` |
| 25 | `notifications/route.ts` | `GET` | `getAuthContext` + `.permissions.has` + org spoof guard | `NOTIFICATIONS_READ` | `No` |
| 26 | `notifications/subscriptions/[id]/route.ts` | `DELETE` | `getAuthContext` + `.permissions.has` | `NOTIFICATIONS_PREFERENCES_UPDATE` | `No` |
| 27 | `notifications/subscriptions/route.ts` | `GET, POST` | `getAuthContext` + `.permissions.has` + org spoof guard | `NOTIFICATIONS_READ`, `NOTIFICATIONS_PREFERENCES_UPDATE` | `No` |
| 28 | `projects/[id]/autonomous/approvals/[approvalId]/approve/route.ts` | `POST` | `requireProjectPermission` | `APPROVALS_APPROVE` | `No` |
| 29 | `projects/[id]/autonomous/approvals/[approvalId]/reject/route.ts` | `POST` | `requireProjectPermission` | `APPROVALS_REJECT` | `No` |
| 30 | `projects/[id]/autonomous/approvals/route.ts` | `GET, POST` | `requireProjectPermission` + DB remediation verification | `APPROVALS_READ`, `REMEDIATION_REQUEST` | `No` |
| 31 | `projects/[id]/autonomous/decisions/route.ts` | `GET` | `requireProjectPermission` | `OBSERVABILITY_READ` | `No` |
| 32 | `projects/[id]/autonomous/events/route.ts` | `GET` | `requireProjectPermission` | `OBSERVABILITY_READ` | `No` |
| 33 | `projects/[id]/autonomous/health/route.ts` | `GET` | `requireProjectPermission` | `OBSERVABILITY_READ` | `No` |
| 34 | `projects/[id]/autonomous/timeline/route.ts` | `GET` | `requireProjectPermission` | `OBSERVABILITY_READ` | `No` |
| 35 | `projects/[id]/campaigns/route.ts` | `GET` | `requireProjectPermission` | `CAMPAIGNS_READ` | `No` |
| 36 | `projects/[id]/cicd/route.ts` | `GET, PATCH` | `requireProjectPermission` + secret mask + CSPRNG | `CICD_READ`, `CICD_CONFIGURE` | `No` |
| 37 | `projects/[id]/deployments/[deploymentId]/gate/route.ts` | `GET` | `requireProjectPermission` | `DEPLOYMENTS_READ` | `No` |
| 38 | `projects/[id]/deployments/[deploymentId]/impact/route.ts` | `GET` | `requireProjectPermission` | `DEPLOYMENTS_READ` | `No` |
| 39 | `projects/[id]/deployments/[deploymentId]/intelligence/route.ts` | `GET` | `requireProjectPermission` | `DEPLOYMENTS_READ` | `No` |
| 40 | `projects/[id]/deployments/[deploymentId]/post-release/route.ts` | `GET` | `requireProjectPermission` | `DEPLOYMENTS_READ` | `No` |
| 41 | `projects/[id]/deployments/[deploymentId]/regression/route.ts` | `GET` | `requireProjectPermission` | `DEPLOYMENTS_READ` | `No` |
| 42 | `projects/[id]/deployments/[deploymentId]/route.ts` | `GET` | `requireProjectPermission` | `DEPLOYMENTS_READ` | `No` |
| 43 | `projects/[id]/deployments/[deploymentId]/trigger-qa/route.ts` | `POST` | `requireProjectPermission` | `TESTS_RUN` | `No` |
| 44 | `projects/[id]/deployments/route.ts` | `GET, POST` | `requireProjectPermission` | `DEPLOYMENTS_READ`, `DEPLOYMENTS_CREATE` | `No` |
| 45 | `projects/[id]/environments/[envId]/route.ts` | `GET, PATCH, DELETE` | `requireProjectPermission` | `ENVIRONMENT_READ`, `ENVIRONMENT_UPDATE`, `ENVIRONMENT_DELETE` | `No` |
| 46 | `projects/[id]/environments/route.ts` | `GET, POST` | `requireProjectPermission` | `ENVIRONMENT_READ`, `ENVIRONMENT_CREATE` | `No` |
| 47 | `projects/[id]/fixes/route.ts` | `GET, POST, PATCH` | `requireProjectPermission` + `requirePermission` | `FIX_AGENT_READ`, `REMEDIATION_REQUEST`, `FIX_AGENT_APPLY`, `FIX_AGENT_CONFIGURE` | `No` |
| 48 | `projects/[id]/incidents/[incidentId]/route.ts` | `GET, PATCH` | `requireProjectPermission` | `INCIDENTS_READ`, `INCIDENTS_MANAGE` | `No` |
| 49 | `projects/[id]/incidents/route.ts` | `GET` | `requireProjectPermission` | `INCIDENTS_READ` | `No` |
| 50 | `projects/[id]/notification-settings/route.ts` | `GET, PATCH` | `requireProjectPermission` | `NOTIFICATIONS_READ`, `NOTIFICATIONS_PREFERENCES_UPDATE` | `No` |
| 51 | `projects/[id]/release-gates/evaluate/route.ts` | `POST` | `requireProjectPermission` | `RELEASE_GATES_EVALUATE` | `No` |
| 52 | `projects/[id]/release-gates/route.ts` | `GET, POST` | `requireProjectPermission` | `RELEASE_GATES_READ`, `RELEASE_GATES_CONFIGURE` | `No` |
| 53 | `projects/[id]/releases/[releaseId]/approve/route.ts` | `POST` | `requireProjectPermission` | `RELEASE_GATES_APPROVE` | `No` |
| 54 | `projects/[id]/releases/[releaseId]/check/route.ts` | `GET, POST` | `requireProjectPermission` | `RELEASES_READ`, `RELEASES_CHECK` | `No` |
| 55 | `projects/[id]/releases/[releaseId]/decision/route.ts` | `GET, POST` | `requireProjectPermission` | `RELEASES_READ`, `RELEASES_DECIDE` | `No` |
| 56 | `projects/[id]/releases/[releaseId]/impact/route.ts` | `GET` | `requireProjectPermission` | `RELEASE_READ` | `No` |
| 57 | `projects/[id]/releases/[releaseId]/override/route.ts` | `POST` | `requireProjectPermission` | `RELEASE_GATES_OVERRIDE` | `No` |
| 58 | `projects/[id]/releases/[releaseId]/route.ts` | `GET, PATCH` | `requireProjectPermission` | `RELEASES_READ`, `RELEASES_CREATE` | `No` |
| 59 | `projects/[id]/releases/route.ts` | `GET, POST` | `requireProjectPermission` | `RELEASES_READ`, `RELEASES_CREATE` | `No` |
| 60 | `projects/[id]/signals/[signalId]/route.ts` | `GET` | `requireProjectPermission` | `SIGNALS_READ` | `No` |
| 61 | `projects/[id]/signals/route.ts` | `GET, POST` | `requireProjectPermission` + org spoof guard | `SIGNALS_READ`, `SIGNALS_INGEST` | `No` |
| 62 | `projects/[id]/sources/[sourceId]/capabilities/route.ts` | `GET` | `requireProjectPermission` | `SOURCES_READ` | `No` |
| 63 | `projects/[id]/sources/[sourceId]/health/route.ts` | `GET, POST` | `requireProjectPermission` | `SOURCES_READ`, `SOURCES_VALIDATE` | `No` |
| 64 | `projects/[id]/sources/[sourceId]/route.ts` | `GET, PATCH` | `requireProjectPermission` | `SOURCES_READ`, `SOURCES_UPDATE` | `No` |
| 65 | `projects/[id]/sources/[sourceId]/snapshots/route.ts` | `GET` | `requireProjectPermission` | `SOURCES_READ` | `No` |
| 66 | `projects/[id]/sources/[sourceId]/validate/route.ts` | `POST` | `requireProjectPermission` | `SOURCES_VALIDATE` | `No` |
| 67 | `projects/[id]/sources/route.ts` | `GET, POST` | `requireProjectPermission` | `SOURCES_READ`, `SOURCES_CREATE` | `No` |
| 68 | `projects/check-connection/route.ts` | `POST` | `requireProjectPermission` / `requirePermission` + DNS SSRF | `SOURCES_VALIDATE` | `No` |
| 69 | `projects/route.ts` | `GET, POST` | `requirePermission` + DNS SSRF | `PROJECTS_READ`, `PROJECTS_CREATE` | `No` |
| 70 | `settings/permissions/route.ts` | `GET` | `requirePermission` | `SETTINGS_READ` | `No` |
| 71 | `settings/security/route.ts` | `GET` | `requirePermission` | `SETTINGS_READ` | `No` |
| 72 | `settings/team/members/[memberId]/route.ts` | `PATCH, DELETE` | `requirePermission` | `MEMBERS_CHANGE_ROLE`, `MEMBERS_REMOVE` | `No` |
| 73 | `settings/team/members/invite/route.ts` | `POST` | `requirePermission` | `MEMBERS_INVITE` | `No` |
| 74 | `settings/team/members/route.ts` | `GET` | `requirePermission` | `MEMBERS_READ` | `No` |
| 75 | `test-runs/[id]/cancel/route.ts` | `POST` | `requireProjectPermission` | `TESTS_CANCEL` | `No` |
| 76 | `test-runs/[id]/route.ts` | `GET` | `requireProjectPermission` | `TESTS_READ` | `No` |
| 77 | `test-runs/[id]/timeline/route.ts` | `GET` | `requireProjectPermission` | `TESTS_READ` | `No` |
| 78 | `test-runs/route.ts` | `POST` | `requireProjectPermission` + DNS SSRF | `TESTS_RUN` | `No` |
| 79 | `webhooks/clerk/route.ts` | `POST` | Svix Raw-Body HMAC (`svix-id` ledger) | Webhook Signature | `Yes (Trusted Backend)` |
| 80 | `webhooks/deployments/[provider]/route.ts` | `POST` | Provider HMAC Secret | Webhook Signature | `Yes (Trusted Backend)` |
| 81 | `webhooks/github/route.ts` | `POST` | GitHub `x-hub-signature-256` Vault/Project Secret | Webhook Signature | `Yes (Trusted Backend)` |
| 82 | `webhooks/signals/[provider]/route.ts` | `POST` | Provider HMAC Secret | Webhook Signature | `Yes (Trusted Backend)` |

*Note on Credential Vault Persistence (`frontend/services/db.ts`):* Server-side encrypted storage operations (`createCredentialRecord`, `validateCredentialRecord`, `rotateCredentialRecordKey`) inside `services/db.ts` intentionally invoke `getSupabaseServiceClient()` ONLY to read/write `public.credential_secrets` (whose RLS restricts access exclusively to `service_role`) after the caller route has passed `PolicyManager` + `requireOrganizationMembership` + `requireProjectAccess` + `requireScopedCredentialAccess`.

---

## 4. Verification Results & Local Database Alignment

All verification commands below were executed cleanly **after the final code and test edits**:

| Verification Check | Exact Command | Observed Result | Scope & Exclusions |
|---|---|---|---|
| **Monorepo ESLint / Worker tsc** | `pnpm lint` | **PASS** (`0` errors; `worker lint: Done`; `frontend: 0 errors, 269 pre-existing warnings`) | Full monorepo (`frontend` + `@sculra/worker`) |
| **Monorepo TypeScript** | `pnpm typecheck` | **PASS** (`frontend typecheck: Done`, `worker typecheck: Done`, `0` errors) | Full monorepo |
| **Frontend Vitest Suite** | `pnpm --filter frontend test` | **PASS** (`34 passed \| 1 skipped (35)` files; `385 passed \| 48 skipped (433)` tests) | The 1 skipped file (`48` tests) is `supabase_tenant_isolation.integration.test.ts`, executed standalone via `test:rls:isolated` |
| **Worker Vitest Suite** | `pnpm --filter @sculra/worker test` | **PASS** (`98 passed (98)` files; `855 passed \| 1 skipped (856)` tests; `9m 1s`) | The 1 skipped test is the optional live OpenAI API test in `tests/openai_provider_live_e2e.test.ts` when no `OPENAI_API_KEY` is supplied |
| **Isolated Local PG 17.6 RLS Suite** | `pnpm run test:rls:isolated -- --local` | **PASS** (`1 passed (1)` file; `48 passed (48)` real PostgreSQL RLS scenarios) | Verified strictly against isolated `127.0.0.1:54321` / `:54322` (`PostgreSQL 17.6`, `public.ecr.aws/supabase/postgres:17.6.1.165`) |
| **Production Build** | `pnpm build` | **PASS** (`worker build: Done`, `frontend build: Done`, `66/66` static pages generated) | Next.js `16.3.0` (Turbopack) + `tsc` |
| **Local Migration & Catalog Check** | `npx supabase migration list --local` + `psql` | **PASS** (`31/31` local migrations aligned through `20261216000000`; `56` public tables; `142` policies) | Local container `supabase_db_sculra` only; production Supabase never contacted |

---

## 5. Production Infrastructure Non-Goals & Remaining External Blockers

The following production-environment controls are **out of scope for application-code commits** and were intentionally **NOT** altered during Prompt 90:

1. **Clerk Production Instance & Custom Domain (`sculra.com`):** Production Vercel currently points to a Clerk Development instance (`full-lamprey-2789.clerk.accounts.dev`) and `sculra.com` DNS is unconfigured; requires migrating to Clerk Production (`pk_live_` / `sk_live_`) and updating `supabase/config.toml` + Vercel env vars outside this prompt.
2. **Production Supabase Migrations (`vycrimzpywqyjhtvvuax`):** Local security migrations `20261130000000`–`20261216000000` have been validated strictly on local PostgreSQL 17.6 and must be reviewed and applied to production during a controlled deployment window.
3. **Railway Production Worker Health & Env (`SCULRA_VAULT_ENCRYPTION_KEY`, `SUPABASE_SERVICE_ROLE_KEY`):** Documented worker health endpoint returned HTTP `404` during Prompt 89; live Railway service deployment, env vars, and Playwright Chromium runtime require operator provisioning.
4. **Supabase Storage Buckets (`test-evidence`):** Local & production `storage.buckets` (`0` buckets) and Storage RLS policies are unprovisioned; screenshot uploads still degrade cleanly to bounded inline URIs until buckets/policies are provisioned.
5. **External Telemetry & Billing (`Sentry`, `PostHog`, `Stripe`):** Unconfigured stubs / zero Stripe checkout or quota enforcement remain external product-ops tasks before unrestricted external customer onboarding.
