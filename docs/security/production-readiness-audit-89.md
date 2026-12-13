# Prompt 89 — Sculra Full Production Readiness Audit

**Date:** 2026-12-13  
**Repository:** `Armansinghjatpele/sculra` (`https://github.com/Armansinghjatpele/sculra`)  
**Branch:** `main`  
**Audited Commit:** `7aca8b565592e1e46d83233268272f359d982816`  
**Auditor Mode:** Read-Only Verification & Production Readiness Audit  

> **Audit Integrity & Scope Boundary:** Zero application code, database schemas, RLS policies, migrations, credentials, Clerk configuration, Vercel/Railway environment variables, Stripe state, or customer records were modified during this audit. Production Supabase (`vycrimzpywqyjhtvvuax.supabase.co`) was **never contacted**. All database catalog verification and RLS tests ran exclusively against the isolated local PostgreSQL 17.6 Supabase stack (`127.0.0.1:54321` / `127.0.0.1:54322`, container `supabase_db_sculra`, image `public.ecr.aws/supabase/postgres:17.6.1.165`).

---

## 1. Exact Commit Audited

- **Branch:** `main`
- **Commit SHA:** `7aca8b565592e1e46d83233268272f359d982816`
- **Working Tree Before Audit:** Clean (only `docs/security/production-readiness-audit-89.md` created by this prompt)

---

## 2. Audit Scope

This audit evaluates end-to-end production readiness across infrastructure, identity/authentication, database/RLS posture, customer journeys **A–O**, worker & queue reliability, monitoring/analytics, application & worker security, billing & abuse controls, and legal/retention readiness to determine whether a real external user can:
1. Visit the live application.
2. Register and authenticate cleanly.
3. Create a project and connect a supported source.
4. Trigger a manual test run or autonomous QA campaign.
5. Have a live background worker acquire, execute, and finalize the run.
6. Retrieve accurate results, release scores, issues, and screenshots later.
7. Operate securely within an isolated multi-tenant organization.
8. Recover reliably from cancelled, timed-out, or interrupted execution.

**Status Legend (Evidence-Based):**
- `PASS` — verified directly from current source code, live probe, catalog query, or passing test output.
- `FAIL` — confirmed defect, broken runtime flow, vulnerability, or missing production requirement.
- `PARTIAL` — partial implementation exists, but critical paths, persistence, authorization, or error paths are incomplete or broken.
- `NOT VERIFIED` — cannot be proven without restricted external production access (e.g., production Supabase SQL/CLI, Railway/Vercel/Clerk dashboards) or live authenticated runtime session.
- `NOT IMPLEMENTED` — no working implementation exists in the codebase.

---

## 3. Executive Verdict

### **Explicit Conclusion: C. Not ready for external users**

Sculra has strong, well-tested local Playwright QA analysis engines (`worker` unit/E2E tests: `840 passed | 1 skipped` across `97` files) and thoroughly hardened **local** PostgreSQL 17.6 RLS/least-privilege isolation (`30` local migrations, `55` RLS-enabled public tables, `141` policies, `45/45` isolated RLS integration tests passing).

However, Sculra is **NOT ready for external users**—neither unrestricted public launch nor unsupervised external invite-only beta—because live external infrastructure and core end-to-end product paths currently fail on critical gates:

1. **Production runs a Clerk Development instance (`FAIL`):** Live HTML served at `https://sculra-frontend.vercel.app/` embeds a `pk_test_` publishable key decoding to `full-lamprey-2789.clerk.accounts.dev$`, and live Clerk middleware headers show `X-Clerk-Auth-Reason: dev-browser-missing`. There is no Clerk Production instance or custom domain (`https://sculra.com/` fails DNS resolution: `curl (6) Could not resolve host`).
2. **Documented production worker endpoint is unreachable (`FAIL`):** Probing the documented production worker URL (`https://sculra-worker-production.up.railway.app/health` & `/ready` from `docs/worker-deployment.md:291-293`) returns `HTTP/1.1 404 Not Found` (`Server: railway-hikari`, `x-railway-fallback: true`, `Application not found`). Even if users enqueue jobs in Supabase, no reachable worker was verified online to execute them.
3. **Production database migration state is `NOT VERIFIED` (at least 9 critical security migrations behind in docs):** `docs/worker-deployment.md:294` documents `21` migrations applied on production `vycrimzpywqyjhtvvuax`, whereas local security hardening across Prompts 81–86 reached `30` migrations (`20261130000000`–`20261202000002` closed worker RPC privilege escalations, cross-tenant `deployment_events`/`deployment_snapshots`/`releases`/`release_impacts`/credential gaps). Running application traffic against an un-migrated production DB poses immediate cross-tenant exposure.
4. **Core customer runtime paths are broken in code (`FAIL`):**
   - **Clerk Webhook Verification Broken:** `frontend/app/api/webhooks/clerk/route.ts:31-43` parses `await req.json()` and re-serializes `JSON.stringify(payload)` before passing to `svix` `Webhook.verify()`, breaking raw-body HMAC signature verification whenever JSON whitespace/key formatting differs, alongside non-idempotent `.insert()` calls and missing `organization.deleted` handling.
   - **Organization Project Access Check Always Rejects Real Org Projects (`requireProjectAccess`):** `frontend/lib/authz/project-access.ts:38-68` checks `project.organization_id` / `project.created_by` / `clerk_organization_id`, which `getProject()` (`frontend/services/db.ts`) omits, causing `requireProjectPermission()` (used across `campaigns/[id]/start`, `campaigns/[id]/cancel`, `deployments/*`, `releases/*`, `environments/*`, `incidents/*`, `signals/*`, `fixes/[id]/apply`, etc.) to fail closed with `404 ResourceAccessDeniedError` in organization workspaces.
   - **Manual Test Run Scores Overwritten to `NULL`:** `worker/src/execution/job-runner.ts:330-335` omits `releaseScore` in the `TEST_RUN` `ExecutionResult`, and `worker/src/execution/job-finalizer.ts:75` sets `test_runs.overall_score = null`, overwriting the score previously saved by `JobExecutor`.
   - **Autonomous Campaigns Plan 0 Tasks from UI/API:** `POST /api/campaigns` (`frontend/app/api/campaigns/route.ts:62-75`) writes lowercase `enabledDomains` (`'discovery'`, `'product'`), whereas `AutonomousCampaignPlanner.planCampaign()` (`worker/src/campaign/planner.ts:1-100`) checks uppercase (`'DISCOVERY'`, `'PRODUCT'`), resulting in 0 planned tasks.
   - **Broken Storage & Credential Persistence:** Local DB has `0` rows in `storage.buckets` and `0` policies in `storage`, causing `SupabaseEvidenceStorage` (`worker/src/storage.ts:43-72`) to fail uploads and fall back to inline `data:image/png;base64,...` URIs; `createCredentialRecord()` (`frontend/services/db.ts:4308-4394`) computes a masked preview and drops `data.secret` without writing `credential_secrets`, while `VaultService` (`worker/src/credentials/vault-service.ts:35-38`) is in-memory only.
5. **Security, Observability & Abuse Controls Unready (`FAIL` / `NOT IMPLEMENTED`):**
   - `41` of `78` authenticated non-webhook API routes lack RBAC `requirePermission` checks; `9` user routes invoke `getSupabaseServiceClient()` (bypassing PostgreSQL RLS); GitHub webhook performs unauthenticated DB lookups before HMAC verification; `signals` ingestion webhook deduplicates without tenant/project scoping.
   - SSRF protection is lexical-only (vulnerable to DNS rebinding and Playwright redirect/subresource fetches to internal hosts); `TestRunner.runCommand()` passes full `...process.env` into shell `exec()`.
   - Sentry is an uninitialized stub (`worker/src/server.ts:93-109`); PostHog `initAnalytics()` has `0` callers; `/status` is hardcoded; `0` Stripe checkout/webhook/quota controls exist; no user/project deletion endpoints or retention policies exist.

---

## 4. Production Infrastructure Inventory

| Component | Target / Source Evidence | Live Probe / Provenance Result | Status |
|---|---|---|---|
| **GitHub CI Pipeline** | `.github/workflows/ci.yml:1-72` (Node 24, pnpm 9.15.4, Chromium, `pnpm test`, `pnpm build`) | Run `#181` (`48987399886`) completed `success` at `7aca8b565592e1e46d83233268272f359d982816` | `PASS` |
| **Vercel Frontend Deployment** | Deploy `8497038998` (`sculra-frontend-l9v1o8n1m-varunfighter411-2976s-projects.vercel.app`), public alias `https://sculra-frontend.vercel.app/` | `GET /` HTTP `200`; `/sign-in`, `/sign-up`, `/pricing`, `/privacy`, `/terms`, `/status` HTTP `200`; security headers present (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`); `/api/health` -> `404` | `PARTIAL` |
| **Custom Domain (`sculra.com`)** | Prompt 89 / `shared` & `run-isolated-supabase-rls.ts:33` references | `https://sculra.com/` fails DNS lookup (`curl: (6) Could not resolve host: sculra.com`) | `FAIL` |
| **Clerk Production Identity** | Live Vercel HTML (`pk_test_...`) & `supabase/config.toml` | Embedded `pk_test_` key decodes to `full-lamprey-2789.clerk.accounts.dev$` (Development instance, not Production) | `FAIL` |
| **Railway Production Worker** | `railway.json:1-13`, `worker/Dockerfile:1-81`, `docs/worker-deployment.md:291-293` | Live `GET https://sculra-worker-production.up.railway.app/health` & `/ready` both return HTTP `404` (`Server: railway-hikari`, `x-railway-fallback: true`, `Application not found`). Actual live service URL (if renamed) unverified without Railway dashboard access. | `FAIL` |
| **Production Supabase (`vycrimzpywqyjhtvvuax`)** | `docs/worker-deployment.md:294`, `supabase status` linked project ref | Not queried per safety constraint. Historical doc records only `21` applied migrations vs `30` local migrations (`27`–`30` are Prompts 81–86 security fixes). | `NOT VERIFIED` |
| **Local Isolated Supabase Stack** | `supabase_db_sculra` (`127.0.0.1:54321` / `:54322`) | PostgreSQL `17.6`, image `public.ecr.aws/supabase/postgres:17.6.1.165`, `30/30` migrations synced, `55` public tables, `141` policies | `PASS` |
| **Infrastructure Documentation Drift** | `docs/Deployment.md:1-64`, `docs/INFRASTRUCTURE.md:1-52`, `docs/Database.md:1-71`, `docs/Environment.md:1-51` | Documents describe unimplemented AWS ECS, Upstash Redis/BullMQ, Cloudflare R2/Workers, Sentry, PostHog, and `/api/health` instead of Vercel + Railway + Supabase | `FAIL` |

---

## 5. Authentication and Identity Findings

### 5.1 Clerk Instance & Middleware
- **Development Instance in Production (`FAIL`):** Live frontend serves `pk_test_` (`full-lamprey-2789.clerk.accounts.dev`), exposing Clerk dev-browser session semantics (`X-Clerk-Auth-Reason: dev-browser-missing`) and dev rate/user limits unsuitable for external customers. (`supabase/config.toml` also pins `[auth.third_party.clerk] domain="full-lamprey-2789.clerk.accounts.dev"`.)
- **Clerk UI Route Protection (`PASS`):** `frontend/proxy.ts:1-36` invokes `await auth.protect()` on 16 protected route groups while excluding `/api(.*)`. Live `HEAD` probes on `https://sculra-frontend.vercel.app` for `/dashboard`, `/billing`, `/release-readiness`, `/api-keys`, `/ai-insights`, `/organization`, `/team`, `/projects`, and `/settings` all returned `HTTP/1.1 404 Not Found` with `X-Clerk-Auth-Reason: protect-rewrite, dev-browser-missing` and `X-Clerk-Auth-Status: signed-out`. (Note: `/release-readiness`, `/api-keys`, `/ai-insights`, `/organization` sit outside `app/(authenticated)/`, yet remain protected by `proxy.ts` matcher + live rewrite.)
- **Root Layout & Clerk Appearance (`PASS` with caveat):** `frontend/app/layout.tsx:29-56` wraps the app in `<ClerkProvider>` without custom domain overrides.

### 5.2 API Route Authentication & Authorization Inventory (`82` routes total)
Direct scan of all `82` `frontend/app/api/**/route.ts` files established:
- **No Clerk Auth (`4` routes):** Strictly the 4 inbound webhook endpoints (`webhooks/clerk`, `webhooks/github`, `webhooks/deployments/[provider]`, `webhooks/signals/[provider]`).
- **Authenticated Non-Webhook Routes (`78` routes):** Live `GET /api/projects` returned HTTP `401` (`Unauthorized user access. Please sign in.`).
  - **RBAC-Guarded Routes (`37` routes):** Call `requirePermission`, `requireProjectPermission`, or `PolicyManager`.
  - **Non-RBAC Authenticated Routes (`41` routes):** Authenticate via `auth()` or `getAuthContext` without enforcing `PERMISSIONS.*` (e.g., `POST/GET /api/campaigns`, `POST /api/test-runs`, `GET/POST/PATCH /api/projects/[id]/fixes`, `GET/PATCH /api/projects/[id]/cicd`, `GET/POST /api/projects/[id]/release-gates`, `POST /api/projects/[id]/release-gates/evaluate`, `POST /api/projects/[id]/releases/[releaseId]/approve`, `POST /api/projects/[id]/releases/[releaseId]/override`, `GET /api/projects/[id]/deployments/[deploymentId]/gate`, `POST /api/projects/[id]/deployments/[deploymentId]/trigger-qa`, `POST /api/projects/[id]/autonomous/approvals`, notifications, and issues). **A read-only `VIEWER` can trigger test runs, campaigns, release gate evaluations/approvals, and CI/CD settings changes on routes missing RBAC.**
- **Critical `getAuthContext` & `requireProjectAccess` Bugs (`FAIL`):**
  1. `frontend/lib/authz/organization-access.ts:46-48, 63-65` hardcodes `membershipStatus: 'ACTIVE'` for both personal and organization sessions and maps empty `orgId` to `'OWNER'` with all owner permissions without querying `organization_memberships`. Removed/suspended users retain JWT role access until Clerk token expiry.
  2. `frontend/lib/authz/project-access.ts:38-68` inspects `project.organization_id ?? project.organizationId`, `project.clerk_organization_id ?? project.clerkOrgId`, and `project.created_by ?? project.createdBy`, comparing against `authContext.organizationId ?? authContext.internalOrgId`. Because `getProject()` (`frontend/services/db.ts:187-199+`) omits all three project columns and `getAuthContext()` omits `internalOrgId`, `requireProjectAccess()` enters the `projOrg === null || projOrg === undefined` branch (`line 53`) for **every** organization project and checks `creator !== authContext.userId` (`undefined !== userId` = `true`), **throwing `404 ResourceAccessDeniedError` on every route guarded by `requireProjectPermission()` in an org workspace**.
  3. `frontend/app/api/projects/[id]/releases/[releaseId]/override/route.ts:33-37,95` checks `orgRole === 'org:admin' || orgRole === 'admin' || orgRole === 'owner' || project.createdBy === userId`, omitting `'org:owner'`, comparing `undefined === userId`, and passing `organizationId: project.organizationId || null` (`null`) while calling `getSupabaseServiceClient()`.
  4. `frontend/app/api/projects/[id]/deployments/[deploymentId]/trigger-qa/route.ts:58` and `frontend/app/api/projects/[id]/release-gates/route.ts:103` and `release-gates/evaluate/route.ts:77,95` likewise pass `project.organizationId || null` (`null`) while writing via `getSupabaseServiceClient()`.

### 5.3 Clerk Webhook & Organization Synchronization (`FAIL`)
`frontend/app/api/webhooks/clerk/route.ts:1-205` has multiple verified defects:
- **Svix Raw Body Defect (L31-43):** Calls `const payload = await req.json(); const body = JSON.stringify(payload);` and verifies `wh.verify(body, ...)`. Svix computes HMAC-SHA256 over the exact raw UTF-8 HTTP bytes (`await req.text()`); JSON re-serialization can alter key spacing/escaping and cause legitimate Clerk webhooks to fail with `400 Error verifying webhook signature`.
- **Non-Idempotent Inserts & Partial Sync:** `user.created` (L61) and `organization.created` (L98) use plain `.insert()` instead of `.upsert()`, causing duplicate delivery failures on retry (`409`/Postgres error). No `svix-id` event deduplication table or check exists.
- **Silent Membership Sync Loss & Unhandled Deletions:** `organizationMembership.created/updated` (L129-174) silently skips synchronization if `organizations` or `profiles` hasn't landed yet; `organization.deleted` is completely unhandled. `user.deleted` does delete `profiles`, whereas `delete` in `settings/team/members/[memberId]` / `invite` (`frontend/services/db.ts:3293-3346`) mutates Supabase locally with synthetic `usr_inv_*` IDs and **never calls Clerk's Backend API**.
- **Fallback Org Insert Bug:** `createProject()` (`frontend/services/db.ts:322-329`) attempts a fallback insert into non-existent table `organization_members` with column `user_id` (actual table/column: `organization_memberships` / `clerk_user_id`).

---

## 6. Database and Migration Findings

### 6.1 Migration Provenance & Catalog State
- **Local Migrations (`PASS`):** All `30` SQL migration files (`20260826000000_initial_schema.sql` through `20261202000002_critical_worker_rpc_and_tenant_isolation_hardening.sql`) are strictly ordered in `supabase/migrations/`, and `npx supabase migration list --local` confirms all `30` match `supabase_migrations.schema_migrations` 1:1 on `supabase_db_sculra` (PG `17.6`).
- **Production Migrations (`NOT VERIFIED`):** By safety rule, production (`vycrimzpywqyjhtvvuax.supabase.co`) was not contacted. Documentation (`docs/worker-deployment.md:294`) last recorded `21` applied migrations—prior to `20260926000000` security fixes and Prompts 81–86 remediations (`20261130000000`–`20261202000002`). Production schema parity is **unverified and high-risk**.

### 6.2 RLS Coverage, Service-Role Boundaries & Storage
- **PostgreSQL Table RLS & Policies (`PASS` locally):** Live query against `supabase_db_sculra` confirmed `55/55` `public` tables have `rowsecurity = true` (`0` tables unprotected or missing policies) and `141` active RLS policies exist.
- **Isolated RLS Test Coverage (`42/55` tables directly tested, `13` pending per-table tests):**
  - `42/55` public tables are directly exercised across `45` real PostgreSQL scenarios in `frontend/tests/supabase_tenant_isolation.integration.test.ts` (`45/45 passed` locally).
  - `13` tables have RLS enabled and catalog hardening from Migration `30`, but lack dedicated per-table scenarios in `supabase_tenant_isolation.integration.test.ts`: `activity_events`, `change_analyses`, `cicd_gate_results`, `fix_evidence`, `issue_occurrences`, `notification_deliveries`, `notification_delivery_attempts`, `notification_suppressions`, `notifications`, `profiles`, `qa_history_signals`, `reports`, `source_health_observations`.
  - `credential_secrets` is strictly locked down to `service_role` (`ALL` policy `{service_role}`).
- **Excessive Service-Role API Usage (`FAIL`):** `13` API route files import `getSupabaseServiceClient()`: `4` webhooks and **`9` authenticated user routes** (`deployments/[deploymentId]/{gate,post-release,trigger-qa}`, `release-gates`, `release-gates/evaluate`, `releases/[releaseId]/{approve,override}`, `signals`, `signals/[signalId]`). Six of those nine user routes omit centralized RBAC (`requirePermission`).
- **Client Bundle Secret Safety (`PASS`):** `frontend/lib/supabase.ts:15-55` checks `typeof window !== 'undefined'` in `getSupabaseServiceClient()` and uses Clerk `accessToken` callback on `getSupabaseUserClient`; `frontend/lib/env.ts:34-55` validates no non-`NEXT_PUBLIC_*` env vars leak to client; `frontend/services/db.ts:88-96` throws rather than returning mock data in `NODE_ENV !== 'development'`.
- **Supabase Storage (`FAIL`):** Live local catalog query shows **`0` rows in `storage.buckets` and `0` policies in `storage` (`pg_policies`)**. No migration creates the `screenshots`, `videos`, `reports`, `avatars`, `attachments`, or `exports` buckets described in `docs/SUPABASE.md:55-60`. `SupabaseEvidenceStorage` (`worker/src/storage.ts:28-73`) targets bucket `'screenshots'`, calls `getPublicUrl()` (assuming public bucket), and upon failure silently falls back to `inline://<path>` with huge `data:image/png;base64,...` data URLs stored in PostgreSQL `test_evidence`.
- **Backups & Recovery (`NOT IMPLEMENTED` / `NOT VERIFIED`):** No backup verification script, PITR documentation, RPO/RTO target, or restore test procedure exists in `docs/` (`docs/SUPABASE.md`, `docs/Deployment.md`, `docs/DAILY_MAINTENANCE.md`).

---

## 7. Customer Journey Matrix

| Journey | Code Path Traced | Audit Status | Evidence & Notes |
|---|---|---|---|
| **A. Signup & Login** | Clerk UI (`/sign-in`, `/sign-up`) -> `proxy.ts` (`auth.protect()`) | `FAIL` | Routes render `200` on Vercel, but Clerk runs Dev instance (`pk_test_` / `full-lamprey-2789.clerk.accounts.dev`); dev browser warnings & limits apply to external signups. |
| **B. First-time User Onboarding** | Clerk webhook `user.created` -> `profiles` -> `/dashboard` | `FAIL` | Clerk webhook uses broken `req.json()`+`JSON.stringify()` Svix verification & non-idempotent `.insert()`. Unsynced users may have no `profiles` row. Dashboard empty state links to `/projects/new`. |
| **C. Organization Creation & Membership** | `WorkspaceSwitcher.tsx` -> Clerk `OrganizationSwitcher` -> Clerk webhook -> `organizations`/`organization_memberships` | `FAIL` | Clerk webhook lacks idempotency & skips membership if org hasn't synced yet; `organization.deleted` unhandled; `inviteOrganizationMember` & role/removal APIs (`db.ts:3293-3346`) fake `usr_inv_*` without calling Clerk Backend API; `createProject` fallback targets non-existent `organization_members` table (`db.ts:322-329`). |
| **D. Project Creation** | `projects/new/page.tsx` -> `POST /api/projects` -> `createProject()` & `createProjectSource()` (`db.ts`) | `PARTIAL` | Works for personal/existing-org website/API/GitHub records if Clerk org already synced in Supabase; zero `PATCH`/`DELETE /api/projects/[id]` route exists. |
| **E. Website URL Registration** | `POST /api/projects` -> `POST /api/projects/check-connection` -> `validateTestUrl()` | `PASS` (with SSRF gap) | Website URL creation, DB persistence, and live HTTP probe in `[projectId]/page.tsx` & `check-connection/route.ts` work cleanly, though SSRF lacks DNS rebinding checks. |
| **F. GitHub Repository Connection** | `POST /api/projects` (`type: 'github'`) -> `check-connection/route.ts` (line 49-100) | `PARTIAL` | Public repo metadata check works via `api.github.com`; private repos fail without server `GITHUB_TOKEN`; `JobExecutor` (`executor.ts:90`) & `POST /api/test-runs` (`test-runs/route.ts:46`) reject `github` targets (`Only "website" and "api" projects can be automated`). Automated QA relies solely on webhook push/PR URL or configured sources. |
| **G. ZIP & Desktop Project Support** | `projects/new/page.tsx:81-107`, `check-connection/route.ts:38-45`, `db.ts:3192-3206` | `NOT IMPLEMENTED` | Disabled in UI as `'Unprovisioned (Safe)'`; `check-connection` returns `NOT_SUPPORTED`; `createTestRun` & `JobExecutor` reject them; zero upload/archive extraction code exists anywhere. |
| **H. Manual Test-Run Creation** | `[projectId]/page.tsx:100-120` -> `POST /api/test-runs` -> `createTestRun()` -> `test_runs` (`queued`) | `PARTIAL` | `POST /api/test-runs` authenticates, checks project & duplicate runs, and inserts `test_runs` (`queued`); however it lacks `PERMISSIONS.TESTS_RUN` RBAC (Viewers can trigger runs). |
| **I. Autonomous Campaign Creation** | `POST /api/campaigns` -> `qa_campaigns` (`QUEUED`) -> `AutonomousCampaignPlanner.planCampaign()` | `FAIL` | `POST /api/campaigns` omits RBAC, stores lowercase `enabledDomains` (`'discovery'`, `'product'`), while `worker/src/campaign/planner.ts` requires uppercase (`'DISCOVERY'`, `'PRODUCT'`), planning **0 tasks**. Additionally, `/api/campaigns/[id]/start` and `/cancel` fail for org users due to the `requireProjectAccess()` bug. |
| **J. Worker Job Acquisition** | `WorkerDaemon` -> `JobAcquirer.acquireNextJob()` -> RPC `acquire_execution_job` | `FAIL` in prod / `PASS` locally | Locally tested `SKIP LOCKED` atomic claim + lease works under `service_role`; live documented Railway worker endpoint (`sculra-worker-production.up.railway.app`) returns `404 Application not found`. |
| **K. Browser Execution** | `JobRunner.runJob()` -> `JobExecutor.executeTestRun()` -> `BrowserRunner.run()` (Playwright Chromium) | `PARTIAL` | Rich Playwright E2E checks pass locally (`840/841` worker tests); however, DNS rebinding & Playwright subresource/redirect SSRF egress controls are missing, and live worker availability is broken. |
| **L. Result & Evidence Persistence** | `JobExecutor` / `SupabaseEvidenceStorage` -> `JobFinalizer.finalizeJob()` | `FAIL` | `JobRunner` omits `releaseScore` for `TEST_RUN`, causing `JobFinalizer` (`job-finalizer.ts:75`) to overwrite `test_runs.overall_score` back to `NULL`. Also, `screenshots` storage bucket doesn't exist (`0` buckets), causing fallback to inline `data:image/png;base64` strings. |
| **M. Dashboard & Results Retrieval** | `dashboard/page.tsx`, `test-runs/[testRunId]/page.tsx`, `release-readiness/page.tsx` | `PARTIAL` | `test-runs/[testRunId]` polls `/api/test-runs/[id]` every 2s for run/evidence/issues; however `dashboard/page.tsx:138-160` renders hardcoded SVG bar chart activity, `/api-keys` uses local mock `Math.random()` state, `/dashboard/profile` & `/dashboard/support` are static stubs, and `test_runs.overall_score` nulling breaks displayed release scores. |
| **N. Issue & Report Generation** | `issues` table, `reports/page.tsx`, `[projectId]/page.tsx:532-555` | `PARTIAL` | `IssueManager` persists deduplicated `issues`; however `reports/page.tsx` and project Reports tab merely render `testRuns` rows (`r.id`, `r.releaseScore%`) without querying `reports` table or generating downloadable HTML/PDF compliance reports. |
| **O. Cancellation, Retry & Recovery** | `POST /api/test-runs/[id]/cancel`, `POST /api/campaigns/[id]/cancel`, `JobHeartbeatManager`, `JobRecoveryScanner` | `PARTIAL` | Lease renewal (`15s` heartbeat) & stale recovery (`JobRecoveryScanner` + `fail_exhausted_stale_jobs()`) handle worker crashes cleanly (`attempt < max_attempts`); however `JobFinalizer` (`job-finalizer.ts:82-89`) updates without `.eq('status', 'running')` guard (can clobber `'cancelled'`), and `POST /api/campaigns/[id]/cancel` breaks on org projects due to `requireProjectAccess()`. |

---

## 8. Worker and Queue Findings

- **Startup & Env Validation (`PASS`):** `ProductionWorkerServer` (`worker/src/server.ts:38-88, 206-244`) validates env via `validateWorkerConfig()` (`worker/src/config.ts`), rejecting missing `SUPABASE_SERVICE_ROLE_KEY` or `anon` JWT substitution in `NODE_ENV === 'production'`, verifies Chromium binary (`verifyBrowserDependencies()`), verifies DB query access (`verifyDatabaseAccess()`), and binds `PORT || WORKER_HEALTH_PORT || 8080`.
- **Health vs Readiness Semantics (`PARTIAL`):** `WorkerHealthServer` (`worker/src/health.ts:169-227`) exposes `/health` and `/ready` with sanitized enumerated error codes (zero stack traces/secrets). However, `/health` returns `HTTP 200` even while `state === 'STARTING'` (`isHealthy = currentState !== 'UNHEALTHY' && currentState !== 'STOPPED'`), and `railway.json:8` probes `/health` rather than `/ready`.
- **Live Production Worker Unreachable (`FAIL`):** Live requests to `https://sculra-worker-production.up.railway.app/health` and `/ready` return `HTTP 404` (`x-railway-fallback: true`, `Application not found`).
- **Docker Build & Non-Root Runtime (`PASS`):** `worker/Dockerfile:19-81` compiles with `node:24-bookworm-slim` + `pnpm@9.15.4 --frozen-lockfile`, runs on `mcr.microsoft.com/playwright:v1.63.0-noble` under unprivileged `pwuser`, and includes `HEALTHCHECK`.
- **Atomic Queue Claiming (`PASS` primary / `FAIL` fallback):** Migration 30 (`20261202000002`) enforces `service_role`-only access on `acquire_execution_job`, `heartbeat_execution_job`, and `fail_exhausted_stale_jobs()` with `FOR UPDATE SKIP LOCKED` preventing double-acquisition (`batchSize` capped to `1` per poll). However, `JobAcquirer.fallbackAcquire()` (`worker/src/execution/job-acquirer.ts:97-113, 164-180`) updates candidate rows matching `.eq('id', ...)` without an `.eq('status', 'QUEUED'/'queued')` compare-and-swap guard, creating a double-acquisition race if RPC fallback ever fires across multiple replicas.
- **Recovery & Finalizer Correctness (`PARTIAL`):**
  - `fail_exhausted_stale_jobs()` returns scalar `integer` and `JobRecoveryScanner` (`worker/src/execution/job-recovery.ts:49-63`) properly consumes `typeof rpcData === 'number'` and falls back to SQL requeue for non-exhausted stale jobs (`attempt < max_attempts`).
  - **Bug:** `JobFinalizer.finalizeJob()` (`worker/src/execution/job-finalizer.ts:75, 82-89`) unconditionally overwrites `test_runs.overall_score = null` for `TEST_RUN` results (because `JobRunner` omits `releaseScore`) and lacks `.eq('status', 'running')`, allowing a finishing run to overwrite `'cancelled'`.
  - Graceful `SIGTERM`/`SIGINT` shutdown waits up to `WORKER_SHUTDOWN_GRACE_PERIOD_MS` (`30000`ms default).

---

## 9. Monitoring and Analytics Findings

| Capability | Inspected Implementation | Status | Evidence |
|---|---|---|---|
| **Sentry Error Tracking** | `worker/src/server.ts:93-109`; repo search for `@sentry` | `NOT IMPLEMENTED` | `initializeSentry()` only logs `{ dsnConfigured: true }` with comment `// Sentry initialization hook`. Zero `@sentry/*` packages installed or initialized in `frontend/` or `worker/`. |
| **PostHog Product Analytics** | `frontend/lib/analytics.ts:1-98`; repo search for `initAnalytics` | `NOT IMPLEMENTED` | `initAnalytics()`, `trackEvent()`, `identifyUser()`, and `resetAnalytics()` are implemented cleanly in `analytics.ts`, but **`initAnalytics()` has 0 callers** anywhere in `frontend/`. Page views, events, user IDs, and logout resets never fire. |
| **Public `/status` Telemetry** | `frontend/app/status/page.tsx:29-34` | `FAIL` | Renders 4 hardcoded `<StatusCardWidget ... status="operational" />` rows (even still naming `"Express API Server"`). Does not probe database or worker health. |
| **Structured Logging** | `worker/src/logger.ts`, `worker/src/execution/job-runner.ts` | `PASS` | Worker emits structured JSON logs with secret redaction patterns (`redactSecrets` / `test-runner.ts:54-55`). |
| **Alerts, Uptime, Queue Depth, Runbooks** | `docs/`, `.github/workflows/` | `NOT IMPLEMENTED` | Zero worker failure alerts, external uptime probes, queue depth dashboards/alerts, DB backup monitors, rollback playbooks, or incident response documentation found. |

---

## 10. Security Findings with Severity

| ID | Severity | Finding | Verified Evidence |
|---|---|---|---|
| **P89-SEC-01** | **Critical** | **Production runs Clerk Development instance + no custom domain** | Live `https://sculra-frontend.vercel.app/` serves `pk_test_` (`full-lamprey-2789.clerk.accounts.dev`); `sculra.com` NXDOMAIN. |
| **P89-SEC-02** | **Critical** | **Production Supabase migration parity unverified (documented `21/30`)** | `docs/worker-deployment.md:294` lists `21` migrations; local security remediations reach `30` (`20261202000002`). Missing Migrations 27–30 on production would leave worker RPCs & multiple tables vulnerable. |
| **P89-SEC-03** | **High** | **Clerk webhook verifies re-serialized JSON instead of raw HTTP body + non-idempotent writes** | `frontend/app/api/webhooks/clerk/route.ts:31-43, 61, 98, 129-194` (`req.json()` + `JSON.stringify()`, `.insert()`, no `svix-id` dedup, no `organization.deleted`). |
| **P89-SEC-04** | **High** | **GitHub webhook queries DB before HMAC verification & schedules campaigns despite event insert errors** | `frontend/app/api/webhooks/github/route.ts:67-120, 208-213` (runs `cicd_webhook_events` + `projects` DB lookups before `verifyGitHubSignature()`). |
| **P89-SEC-05** | **High** | **Signals webhook allows cross-tenant dedup collision (`provider` + `providerSignalId` without `project_id`)** | `worker/src/signals/webhook-ingestion.ts:189-215` queries `production_signals` by `.eq('provider', ...).eq('provider_signal_id', ...)` only, updating another project's signal count (`supabase` service client) and returning `200 DUPLICATE_UPDATED`. |
| **P89-SEC-06** | **High** | **Inconsistent API RBAC (`41/78` non-webhook routes omit `requirePermission`) & 9 service-role user routes** | Route scan (`82` routes): `41` lack RBAC; `6` of `9` service-role user routes (`release-gates`, `release-gates/evaluate`, `approve`, `override`, `deployments/[deploymentId]/gate`, `trigger-qa`) bypass RLS without `PERMISSIONS.*` (`post-release`, `signals`, `signals/[signalId]` use `requireProjectPermission`). `override/route.ts:33-37` omits `org:owner` and passes `organizationId: null`. |
| **P89-SEC-07** | **High** | **`requireProjectAccess()` broken for real org projects + `getAuthContext()` trusts unverified JWT `ACTIVE` status** | `frontend/lib/authz/organization-access.ts:46-65`; `frontend/lib/authz/project-access.ts:38-68`; `frontend/services/db.ts:187-199+`. |
| **P89-SEC-08** | **High** | **SSRF DNS rebinding & Playwright redirect/subresource bypass + `.enterprise.internal` carveout** | `worker/src/security/ssrf.ts:30, 17-106`; `shared/utils/security.ts:34`; `worker/src/runner.ts:221-297` (no `dns.lookup` IP check before request; no `page.route()` interception for redirects/subresources; `browser` runs Chromium with `--no-sandbox`). |
| **P89-SEC-09** | **High** | **Credential Vault silently drops submitted secrets & stores zero database envelopes** | `frontend/services/db.ts:4308-4544`; `worker/src/credentials/vault-service.ts:35-38`; `worker/src/credentials/crypto/key-manager.ts:66-72` (deterministic test seed fallback in `development`/unset `NODE_ENV`). |
| **P89-SEC-10** | **High** | **`TestRunner.runCommand()` inherits full worker `process.env` into shell `exec()`** | `worker/src/fix-agent/test-runner.ts:37-48` executes arbitrary configured command string via shell with `{ ...process.env }`, risking exposure of `SUPABASE_SERVICE_ROLE_KEY` / `OPENAI_API_KEY` if Fix Agent runs repository scripts. |
| **P89-SEC-11** | **Medium** | **API routes expose `ciWebhookSecret` in plaintext `GET` & generate secret with weak PRNG (`Math.random()`)** | `frontend/app/api/projects/[id]/cicd/route.ts:1-124` (`Math.random().toString(36)` at L106; no RBAC). |
| **P89-SEC-12** | **Medium** | **`POST /api/projects/[id]/autonomous/approvals` omits project access check & trusts caller verification booleans** | `frontend/app/api/projects/[id]/autonomous/approvals/route.ts:1-150` checks `auth()` only without `getProject()` or `requirePermission()`. |
| **P89-SEC-13** | **Medium** | **No HTTP API rate limiting, cost ceilings, or user/project deletion & retention controls** | `Select-String` across `frontend/` & `worker/` confirmed zero API/IP/org rate-limiters; zero account/project deletion endpoints; `/privacy` (`frontend/app/privacy/page.tsx:30`) inaccurately claims all credentials are AES-256 encrypted at rest & static artifacts stored in RLS-protected private buckets. |
| **P89-SEC-14** | **Medium** | **Supabase Storage unprovisioned (`0` buckets, `0` storage RLS policies) & `inline://` base64 fallback** | PG catalog check (`0` buckets / `0` policies); `worker/src/storage.ts:51-72` attempts `getPublicUrl()` on missing `'screenshots'` bucket and embeds inline `data:image/png;base64` blobs. |
| **P89-SEC-15** | **Low** | **`13/55` RLS tables lack direct per-table assertions in isolated integration suite + hardcoded mock UIs** | `activity_events`, `profiles`, `reports`, etc. rely on catalog/migration checks (`42/55` directly asserted in 45 tests); `/api-keys` & `/ai-insights` render static/client-only mock state; `/dashboard` chart hardcoded. |

---

## 11. Billing and Usage-Control Findings

- **Stripe Integration (`NOT IMPLEMENTED`):** Zero Stripe packages in `package.json`, `frontend/package.json`, or `worker/package.json`; zero checkout session API routes; zero Stripe webhook handlers; zero billing/subscription/usage tables across all `55` PostgreSQL tables (`STRIPE_SECRET_KEY` appears only in `OPTIONAL_ENV_VARS` in `frontend/lib/env.ts:28`).
- **Billing UI (`PLACEHOLDER` / `FAIL`):**
  - `frontend/app/billing/page.tsx` renders static placeholder content conflicting with `frontend/app/pricing/page.tsx` (`100` vs `10` free runs/month).
  - `frontend/app/(authenticated)/settings/page.tsx:175-190` renders `"Coming Soon"` for billing tiers.
- **Usage & Cost Controls (`FAIL`):**
  - Zero server-side plan quota enforcement on `/api/test-runs`, `/api/campaigns`, or `/api/projects`.
  - Authenticated users can trigger unlimited Playwright runs and OpenAI inferences (`OPENAI_API_KEY` budget unguarded at account/org level; only per-remediation bounds exist inside `FIX_AGENT_POLICY` in `worker/src/fix-agent/policy.ts:10-24`).

---

## 12. Launch Blockers (Must Resolve Before External Users)

1. **B-01:** Provision Clerk **Production instance** + verified custom domain (`sculra.com`) + update Vercel & `supabase/config.toml` Clerk issuer domain (`[auth.third_party.clerk]`).
2. **B-02:** Deploy/restore reachable Railway worker service (`sculra-worker-production.up.railway.app` currently returns `404`), verify `/ready` returns `200`, and align `railway.json` healthcheck to `/ready` once DB & browser verification succeed.
3. **B-03:** Audit & bring **production Supabase (`vycrimzpywqyjhtvvuax`)** cleanly up to migration `30/30` (`20261202000002`) so all RLS, worker RPC lockdowns, and least-privilege grants match the audited local state.
4. **B-04:** Fix `frontend/lib/authz/project-access.ts` (`requireProjectAccess`) & `getProject()` + `getAuthContext()` (`organization_memberships` status verification instead of hardcoded `'ACTIVE'`) so organization workspaces work securely.
5. **B-05:** Fix `frontend/app/api/webhooks/clerk/route.ts` to read raw `await req.text()`, perform idempotent `.upsert()` / `svix-id` dedup, sync `organization.deleted`, and ensure team invite/role/removal sync cleanly via Clerk Backend API.
6. **B-06:** Fix `JobRunner` / `JobFinalizer` so `test_runs.overall_score` is preserved and `.eq('status', 'running')` prevents post-cancellation overwrites; fix `JobAcquirer.fallbackAcquire()` CAS guard.
7. **B-07:** Fix `POST /api/campaigns` vs `worker/src/campaign/planner.ts` domain casing mismatch so autonomous campaigns plan >0 tasks.
8. **B-08:** Enforce `PERMISSIONS.*` RBAC consistently across all `78` authenticated non-webhook routes, migrate unnecessary service-role user routes to `getSupabaseUserClient(token)`, fix `github` / `signals` webhook verification & dedup bugs, and fix `cicd` & `autonomous/approvals` routes.
9. **B-09:** Provision Supabase Storage buckets (`screenshots`, etc.) with strict private signed-URL access and tenant-scoped `storage.objects` RLS policies; remove `inline://` base64 DB bloat fallback; implement real persistent DB-backed Credential Vault write-only storage into `credential_secrets`.
10. **B-10:** Close SSRF gaps with DNS resolution validation + Playwright `page.route()` redirect/subresource blocking, remove `.enterprise.internal` allowlist exception, and strip worker secrets from `TestRunner.runCommand()` env.
11. **B-11:** Initialize real Sentry SDK tracking (`frontend` + `worker`), connect PostHog analytics callers cleanly without PII, configure worker/DB failure alerts, uptime monitoring (replacing static `/status`), and document/verify DB backups & PITR.
12. **B-12:** Add API rate limiting, execution quotas / budget caps, and real account/project deletion & retention controls aligned with updated `/privacy` and `/terms` legal disclosures.

---

## 13. Invite-Only Beta Acceptance Checklist

Before inviting even trusted closed-beta external testers:
- [ ] **B-01:** Clerk Production instance live on custom domain (`sculra.com`), zero `pk_test_` keys in Vercel production bundle.
- [ ] **B-02:** Railway worker live, `/health` and `/ready` verified `200`, end-to-end manual run transitions `queued -> running -> passed/failed` with preserved `overall_score` and persisted screenshot evidence.
- [ ] **B-03:** Production Supabase confirmed at migration `30/30` with `0` pending migrations and isolated post-deploy multi-tenant smoke test passed.
- [ ] **B-04 / B-05:** `requireProjectAccess()`, Clerk raw-body webhook verification + idempotency, and `organization_memberships` status checks fixed and tested end-to-end.
- [ ] **B-06 / B-07:** `test_runs.overall_score` preservation, `JobFinalizer` cancellation guard, and campaign domain casing fix verified against real worker execution.
- [ ] **B-08 / B-09 / B-10:** RBAC enforced on all mutating & service-role routes; `github`/`signals` webhooks fixed; SSRF DNS+Playwright interception active; `TestRunner` env scrubbed; private `screenshots` bucket + signed URLs live (or base64 storage bounded).
- [ ] **B-11:** Sentry capturing unhandled exceptions on both Vercel & Railway; minimum uptime ping on `/ready` and Supabase; daily DB backups confirmed active in Supabase dashboard.
- [ ] **B-12 (Beta minimum):** Per-user/org daily test-run & campaign hard quota enforced server-side (`HTTP 429`), OpenAI monthly hard budget configured, manual support/deletion contact & SLA stated accurately on `/privacy` and `/terms`.

---

## 14. Public Launch Acceptance Checklist

In addition to **all** Invite-Only Beta gates above:
- [ ] All `55/55` public tables directly covered in `supabase_tenant_isolation.integration.test.ts` (closing the `13`-table direct test gap).
- [ ] Stripe Checkout, Customer Portal, webhook signature verification, `subscriptions`/usage tables, and `/billing` UI fully implemented and matching `/pricing` copy cleanly.
- [ ] Self-service project deletion, organization deletion sync, and user account/data deletion (`GDPR`/`CCPA` export + purge) implemented end-to-end.
- [ ] Credential Vault persisted to `credential_secrets` via server-side KMS/envelope encryption with zero deterministic fallback keys in any environment.
- [ ] Real PDF/HTML downloadable compliance report generation wired to `reports` table, replacing placeholder `testRuns` table on `/reports`.
- [ ] Live telemetry wired on `/status`; PostHog initialized with authenticated ID + logout reset + PII scrubbing.
- [ ] Placeholder pages (`/api-keys`, `/ai-insights`, `/dashboard/profile`, `/dashboard/support`, hardcoded dashboard SVG activity chart) either backed by live data or removed from navigation.
- [ ] Incident response runbook, deployment rollback test, DB restore drill (`RPO`/`RTO`), and API payload/rate limits load-tested.

---

## 15. Post-Launch Improvements

- GitHub App / OAuth repository cloning & PR fix creation hardened via isolated ephemeral sandboxes (network/filesystem isolation beyond `--no-sandbox` container).
- ZIP upload & sandboxed archive extraction (`unzip` bomb / zip-slip limits) if ZIP source type is activated.
- Queue depth autoscaling & multi-region Railway worker pools with per-tenant fair scheduling.
- Customer-configurable webhook signing keys with automatic key rotation UI (`crypto.randomBytes(32)` replacing `Math.random()`).

---

## 16. Evidence and File Paths for Every Finding

| Subject | Primary Verified File Paths & Lines / Outputs |
|---|---|
| **Deployment & Infra Docs** | `railway.json:1-13`, `worker/Dockerfile:1-81`, `.github/workflows/ci.yml:1-72`, `docs/Deployment.md:1-64`, `docs/worker-deployment.md:1-305`, `docs/INFRASTRUCTURE.md:1-52`, `docs/SUPABASE.md:1-66` |
| **Clerk Auth & RBAC** | `frontend/app/layout.tsx:23-58`, `frontend/proxy.ts:1-36`, `frontend/lib/auth.ts:1-120`, `frontend/lib/authz/organization-access.ts:1-83`, `frontend/lib/authz/project-access.ts:1-76`, `frontend/lib/authz/roles.ts:1-119`, `frontend/lib/authz/permissions.ts:1-100`, `frontend/lib/authz/role-permissions.ts:1-100`, `frontend/lib/authz/permission-check.ts:1-59` |
| **Webhooks** | `frontend/app/api/webhooks/clerk/route.ts:31-205`, `frontend/app/api/webhooks/github/route.ts:21-213`, `frontend/app/api/webhooks/signals/[provider]/route.ts:1-130`, `worker/src/signals/webhook-ingestion.ts:80-235`, `frontend/app/api/webhooks/deployments/[provider]/route.ts:1-100` |
| **API Authz & DB Service Gaps** | `frontend/services/db.ts:88-97, 140-340, 380-465, 3260-3450, 4305-4545`, `frontend/app/api/projects/route.ts:1-129`, `frontend/app/api/test-runs/route.ts:1-120`, `frontend/app/api/test-runs/[id]/route.ts:1-65`, `frontend/app/api/test-runs/[id]/cancel/route.ts:1-66`, `frontend/app/api/campaigns/route.ts:1-147`, `frontend/app/api/campaigns/[id]/cancel/route.ts:1-43`, `frontend/app/api/projects/[id]/campaigns/route.ts:1-45`, `frontend/app/api/projects/[id]/cicd/route.ts:1-124`, `frontend/app/api/projects/[id]/release-gates/route.ts:1-127`, `frontend/app/api/projects/[id]/release-gates/evaluate/route.ts:1-119`, `frontend/app/api/projects/[id]/releases/[releaseId]/approve/route.ts:1-141`, `frontend/app/api/projects/[id]/releases/[releaseId]/override/route.ts:1-122`, `frontend/app/api/projects/[id]/deployments/[deploymentId]/gate/route.ts:1-70`, `frontend/app/api/projects/[id]/deployments/[deploymentId]/trigger-qa/route.ts:1-86`, `frontend/app/api/projects/[id]/deployments/[deploymentId]/post-release/route.ts:1-80`, `frontend/app/api/projects/[id]/signals/route.ts:1-80`, `frontend/app/api/projects/[id]/autonomous/approvals/route.ts:1-150`, `frontend/app/api/projects/[id]/autonomous/approvals/[approvalId]/approve/route.ts:1-78`, `frontend/app/api/projects/[id]/fixes/route.ts:1-188`, `frontend/app/api/credentials/route.ts:1-107`, `frontend/app/api/settings/team/members/invite/route.ts:1-79`, `frontend/app/api/settings/team/members/[memberId]/route.ts:1-103`, `frontend/app/api/settings/security/route.ts:1-63` |
| **Worker, Queue, SSRF, Storage** | `worker/src/server.ts:1-245`, `worker/src/config.ts:1-200, 367-466`, `worker/src/health.ts:1-273`, `worker/src/daemon.ts:1-100`, `worker/src/executor.ts:1-100`, `worker/src/execution/job-runner.ts:1-392`, `worker/src/execution/job-finalizer.ts:1-110`, `worker/src/execution/job-acquirer.ts:35-215`, `worker/src/execution/job-heartbeat.ts:1-100`, `worker/src/execution/job-recovery.ts:1-207`, `worker/src/campaign/planner.ts:1-100`, `worker/src/campaign/executor.ts:80-135`, `worker/src/runner.ts:1-300, 960-1058`, `worker/src/security/ssrf.ts:1-172`, `shared/utils/security.ts:1-100`, `worker/src/storage.ts:1-113`, `worker/src/fix-agent/test-runner.ts:1-78`, `worker/src/fix-agent/policy.ts:1-77`, `worker/src/credentials/vault-service.ts:1-90`, `worker/src/credentials/crypto/key-manager.ts:1-112` |
| **UI, Analytics, Legal, Billing** | `frontend/lib/env.ts:1-98`, `frontend/lib/supabase.ts:1-55`, `frontend/lib/analytics.ts:1-98`, `frontend/app/status/page.tsx:1-43`, `frontend/app/privacy/page.tsx:1-41`, `frontend/app/terms/page.tsx:1-41`, `frontend/app/billing/page.tsx:1-45`, `frontend/app/pricing/page.tsx:1-104`, `frontend/app/(authenticated)/dashboard/page.tsx:65-160`, `frontend/app/(authenticated)/projects/new/page.tsx:75-240`, `frontend/app/(authenticated)/projects/[projectId]/page.tsx:75-155, 420-555`, `frontend/app/(authenticated)/test-runs/[testRunId]/page.tsx:1-100`, `frontend/app/(authenticated)/reports/page.tsx:1-99`, `frontend/app/(authenticated)/settings/page.tsx:1-196`, `frontend/app/api-keys/page.tsx:1-62`, `frontend/app/ai-insights/page.tsx:1-48`, `frontend/components/WorkspaceSwitcher.tsx:1-36`, `frontend/components/OrganizationPanel.tsx:1-74` |
| **Migrations & RLS Docs** | `supabase/config.toml:1-35`, `supabase/migrations/20260826000000_initial_schema.sql` .. `20261202000002_critical_worker_rpc_and_tenant_isolation_hardening.sql`, `docs/security/critical-worker-rpc-and-tenant-isolation-remediation-86.md:1-100` |

---

## 17. Tests Actually Executed and Their Results

All checks below were executed cleanly at HEAD `7aca8b565592e1e46d83233268272f359d982816` during this audit:

| Check / Command | Target / Scope | Result | Notes |
|---|---|---|---|
| `pnpm lint` | `frontend` (ESLint) + `worker` (`tsc --noEmit`) | **PASS** (exit 0) | `worker lint: Done`; `frontend lint: 0 errors, 269 warnings` |
| `pnpm typecheck` | `frontend` + `worker` (`tsc --noEmit`) | **PASS** (exit 0) | Both packages cleanly compiled |
| `pnpm test` (`frontend` Vitest) | Unit & mocked API/UI suites (run before Docker start) | **PASS with skips** | `29` files passed, `1` skipped (`347 passed \| 45 skipped` out of `392`; `45` skipped belonged to unstarted local Supabase integration suite, run separately below) |
| `pnpm test` (`worker` Vitest) | Playwright E2E, campaign, execution, security, fix-agent suites | **PASS (`1` live OpenAI skip)** | `97` files passed, `840 passed \| 1 skipped` (`841` total; live OpenAI strategy E2E skipped because `SCULRA_RUN_LIVE_OPENAI_E2E` not enabled) |
| `pnpm run test:rls:isolated -- --local` | Real PostgreSQL `17.6` (`127.0.0.1:54321`, `supabase_db_sculra`) | **PASS (`45/45`)** | `1` file passed, **`45 passed (45)`**, `0 failed`, `0 skipped` (`5484ms`) |
| `npx supabase migration list --local` + PG catalog queries | Local `supabase_db_sculra` (`127.0.0.1:54322`) | **PASS** | `30/30` migrations applied, `55/55` public tables with RLS + >=1 policy, `141` policies, `0` storage buckets, `0` storage policies |
| Read-only `curl` live endpoint probes | `sculra-frontend.vercel.app`, `sculra.com`, `sculra-worker-production.up.railway.app` | **Empirical Defects Observed** | Frontend `pk_test_` Dev Clerk verified; `proxy.ts` protected-route `404` rewrites verified; `sculra.com` NXDOMAIN; worker `/health` & `/ready` HTTP `404` |

*(CI Run `#181` [`48987399886`] and Vercel Deploy `8497038998` were also observed passing in the repository baseline at commit `7aca8b565592e1e46d83233268272f359d982816`.)*

---

## 18. Items That Could Not Be Verified (`NOT VERIFIED`)

1. **Production Supabase Schema & Migration Parity (`vycrimzpywqyjhtvvuax.supabase.co`):** Forbidden from contacting production DB; whether migrations 22–30 (`20260926000000`–`20261202000002`) have been applied in production is unverified.
2. **Production Secrets & Runtime Env Vars (Vercel, Railway, Clerk):** Actual environment secrets in Vercel, Railway, and Clerk Dashboards were not inspected.
3. **Actual Live Railway Worker Hostname / Logs:** The documented domain `sculra-worker-production.up.railway.app` returned HTTP `404`; whether another Railway deployment/URL exists privately is unverified without Railway console access.
4. **Live Authenticated E2E User Journey on Deployed Vercel + Clerk:** No external customer account was registered or tested against live production infrastructure per audit rules.
5. **Live OpenAI Inference Execution (`SCULRA_RUN_LIVE_OPENAI_E2E`):** The `1` OpenAI-gated worker test was skipped locally without live API keys.
6. **Supabase Database PITR / Automated Backup Retention & Restore:** Production project plan tier and restore test health cannot be inspected locally.

---

## 19. Recommended Next Prompt and Remediation Order

### Recommended Prompt 90: **P0 Production Blockers & Core Runtime Repair**

Execute in strict phased order before inviting external beta testers:

1. **Phase 1 — Infrastructure & Identity Truth (Verify & Provision):**
   - Inspect production Supabase migration history safely (read-only) and apply missing forward migrations up to `20261202000002` if lagging.
   - Provision Clerk **Production instance** + custom domain (`sculra.com`), update Vercel env vars and `supabase/config.toml`.
   - Restore/verify live Railway worker service, expose healthy `/ready` + `/health`, and fix `railway.json` healthcheck path to `/ready` (returning non-200 on `/health` while DB or Chromium is unready).
2. **Phase 2 — Broken Auth, Webhooks & Organization Tenancy Fixes:**
   - Fix `requireProjectAccess()` & `getProject()` + `getAuthContext()` (`organization_memberships` status lookup instead of hardcoded `'ACTIVE'`).
   - Fix `frontend/app/api/webhooks/clerk/route.ts` (`req.text()` raw body for Svix HMAC, upsert idempotency, `svix-id` dedup, `organization.deleted` sync, Clerk Backend API integration for team member management, and fix `organization_members` typo in `db.ts:322-329`).
   - Fix GitHub webhook HMAC-before-DB order, Signals webhook `project_id`/tenant-scoped dedup, and enforce `PERMISSIONS.*` RBAC + `getSupabaseUserClient()` across the remaining non-RBAC & unnecessary service-role API routes (`cicd`, `autonomous/approvals`, `release-gates`, `releases/[releaseId]/{approve,override}`, `deployments/[deploymentId]/{gate,trigger-qa}`).
3. **Phase 3 — Core Execution & Persistence Fixes:**
   - Fix `JobRunner` / `JobFinalizer` `overall_score` null overwrite + `.eq('status', 'running')` cancellation guard, plus `JobAcquirer.fallbackAcquire()` CAS guard.
   - Fix `POST /api/campaigns` vs `worker/src/campaign/planner.ts` domain casing (`UPPERCASE` alignment).
   - Provision private `screenshots` bucket + signed URL retrieval + tenant-scoped `storage.objects` RLS policies; wire DB-backed write-only Credential Vault persistence into `credential_secrets`.
4. **Phase 4 — Security Hardening, Abuse Controls & Minimal Beta Observability:**
   - Implement DNS resolution + Playwright `page.route()` SSRF egress checks, remove `.enterprise.internal` exception, and scrub secrets from `TestRunner.runCommand()` env.
   - Initialize real `@sentry/nextjs` + `@sentry/node`, wire PostHog safely, implement server-side run/campaign quotas (`HTTP 429`) + OpenAI spend cap, live `/status` health probe, and fix inaccurate legal claims in `/privacy` & `/terms`.
