# Prompt 92 — Sculra Launch-Critical Implementation: Phase 1

**Date:** 2026-12-17  
**Branch:** `main`  
**Starting Baseline Commit:** `ae323e852869a6b7d7348b62fd27860fd5629b8f` (Prompt 91 Complete)  
**Target Environment Safety:** Zero connections, writes, or migrations applied to production Supabase (`vycrimzpywqyjhtvvuax`), Clerk Production, Vercel Production, Railway Production, or Stripe.

---

## 1. Executive Summary

Prompt 92 implemented all application-code, test-suite, configuration, and forward-only SQL migration deliverables required across **Phases A–E** to resolve Sculra's repository-level production blockers identified in Prompt 91:

- **Phase A (Worker Startup, Vault Validation, `/ready` & Shutdown):** Added fail-fast validation for `SCULRA_VAULT_ENCRYPTION_KEY` / `SCULRA_VAULT_KEYS`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `SENTRY_DSN`; separated `/health` liveness from `/ready` readiness backed by periodic runtime DB monitoring; aligned `railway.json` to probe `/ready`; added CAS predicates (`eq('status', ...)`) to `JobAcquirer.fallbackAcquire()`; and ensured active heartbeat loops are cleared on graceful drain.
- **Phase B (Private `test-evidence` Storage & Signed URLs):** Authored forward-only migration `20261217000000` provisioning private bucket `test-evidence` (`10 MiB` limit, strict MIME allowlist) and tenant-scoped `storage.objects` RLS (`org/<org>/<proj>/<run>/...` & `personal/<proj>/<run>/...`); removed `.getPublicUrl()` and unbounded inline DB blobs in `worker/src/storage.ts`; implemented strict path ownership validation and short-lived (`300s`) signed URL issuance + refresh endpoint (`GET /api/test-runs/[id]/evidence/[evidenceId]`) and UI sanitization blocking untrusted external image URLs.
- **Phase C (Sentry SDKs, PostHog Lifecycle, `/api/health` & Dynamic `/status`):** Installed `@sentry/node@^11.28.0` and `@sentry/nextjs@^11.28.0` with full secret/header/cookie/JWT scrubbing; wired PostHog via `ObservabilityProvider` in `app/layout.tsx` honoring `DNT`, `GPC`, opt-out consent, opaque `userId` identification, and sign-out resets; replaced static `"Express API Server"` `/status` stub with dynamic server-rendered checks powered by `GET /api/health`; added correlation ID propagation across worker logs and Sentry captures.
- **Phase D (Distributed Rate Limits, Concurrency Caps & AI Spend/Token Budgets):** Implemented `IRateLimiterBackend` (`UpstashRedisRateLimiter` -> atomic Postgres `consume_rate_limit` RPC on `private.api_rate_limits` -> non-prod `MemoryRateLimiter`, failing closed `503` in production if no durable backend exists) keyed by `user:<userId>:<scope>` across orgs/projects; enforced per-user active test-run (`3`) and campaign (`2`) concurrency caps and bounded campaign budgets (`maxTasks <= 50`, `maxDurationSeconds <= 1800`); and enforced hard OpenAI token (`50,000`), USD spend (`$0.50`), and `max_completion_tokens` caps across all 4 worker LLM callers plus per-run screenshot caps (`100`).
- **Phase E (Fail-Closed Deletion & Legal Copy Alignment):** Shipped confirmed `DELETE /api/projects/[id]` and `DELETE /api/account` with `409 SOLE_ORG_OWNER` protection, active execution cancellation, fail-closed `test-evidence` Storage purge, credential cleanup, upstream Clerk user removal, `private.account_deletion_audit_logs` traceability (`public.record_deletion_audit`), and truthful `/privacy` & `/terms` documentation.

---

## 2. Phase-by-Phase Technical Implementation Details

### Phase A — Worker Startup, Readiness, CAS Fallback & Drain
- **Vault & Config Validation (`worker/src/config.ts`):** Extended `WORKER_ENV_SCHEMA` with `SCULRA_VAULT_ENCRYPTION_KEY`, `SCULRA_VAULT_KEYS`, `SCULRA_ACTIVE_KEY_VERSION`, and `SCULRA_REQUIRE_VAULT_KEY`. `validateWorkerVaultConfig()` validates hex (64-char) or base64 (32+ bytes) key formatting cleanly without printing key material, requiring a valid key in production (`NODE_ENV=production`) or whenever `SCULRA_REQUIRE_VAULT_KEY=true`. `validateWorkerConfig()` also validates optional `SENTRY_DSN` HTTP/HTTPS format.
- **Runtime Readiness & `railway.json` (`worker/src/server.ts`, `railway.json`):** Updated `railway.json` `healthcheckPath` from `"/health"` to `"/ready"`. `ProductionWorkerServer` runs periodic runtime readiness probes (`startReadinessMonitor()`), transitioning `/ready` to `503 UNHEALTHY` if PostgreSQL becomes unreachable and recovering automatically to `READY` when connectivity returns; critical boot config/DB failures stop before starting `WorkerDaemon`.
- **Queue CAS & Drain (`worker/src/execution/job-acquirer.ts`, `job-runner.ts`, `daemon.ts`):** Added `.eq('status', c.status)` / `.eq('status', r.status)` compare-and-set filters on `fallbackAcquire()` update paths when chained `.eq` is supported; `JobRunner.stopAllHeartbeats()` cancels any active lease timers cleanly during `WorkerDaemon.drain()`.

### Phase B — Private Evidence Storage & Signed URL Delivery
- **Bucket & Storage RLS (`supabase/migrations/20261217000000_launch_critical_storage_rate_limits_and_audit.sql`):**
  - Provisions private `storage.buckets` `'test-evidence'` (`public = false`, `file_size_limit = 10485760`, MIME types: `image/png`, `image/jpeg`, `image/webp`, `application/json`, `text/plain`).
  - Creates `"Tenant members can view test-evidence objects"` (`FOR SELECT TO authenticated`) validating non-traversal path structure (`org/<org_uuid>/<project_uuid>/<run_uuid>/...` with `public.is_org_member(...)` or `personal/<project_uuid>/<run_uuid>/...` owned by `created_by = auth.jwt() ->> 'sub'`) and `"Service role can manage test-evidence objects"` (`FOR ALL TO service_role`).
- **Worker Adapter (`worker/src/storage.ts`, `worker/src/executor.ts`):** Defaults to `'test-evidence'`, enforces `10 MiB` size ceiling and strict MIME allowlist, removes `.getPublicUrl()`, disables inline base64 fallback in `NODE_ENV=production` (`unavailable://storage_upload_failed`), and caps dev/test inline fallback strictly at `128 KiB`.
- **Frontend Signing & Sanitization (`frontend/lib/storage/evidence.ts`, `evidence-url.ts`, routes & UI):**
  - `resolveEvidenceObjectKey()` checks project ownership (`project.organizationId`, `project.id`) and rejects traversal or mismatched org/project keys before calling `.createSignedUrl(..., 300)`.
  - `attachSignedEvidenceUrls()` enriches `GET /api/test-runs/[id]` and `GET /api/campaigns/[id]/evidence`; `GET /api/test-runs/[id]/evidence/[evidenceId]` validates `PERMISSIONS.TESTS_READ` + project ownership + object key prefix before refreshing expired signed URLs.
  - `sanitizeEvidenceImageUrl()` in `test-runs/[testRunId]/page.tsx` rejects untrusted external image origins, `javascript:`, SVG data URIs, and oversized base64 strings, with automatic one-shot signed-URL refresh on image expiry error.

### Phase C — Sentry, PostHog Consent Lifecycle, `/api/health` & `/status`
- **Sentry SDKs (`worker/src/observability/sentry.ts`, `frontend/lib/observability/sentry.ts`, `redact.ts`):**
  - Wired `@sentry/node` in worker and `@sentry/nextjs` across `instrumentation.ts`, `instrumentation-client.ts`, `sentry.server.config.ts`, `sentry.edge.config.ts`, `app/global-error.tsx`, and `lib/authz/route-error.ts`.
  - All events, exceptions, breadcrumbs, request headers, cookies, query strings, JWTs, `sk_*`/`pk_*`/`sb_secret_*`/`whsec_*` tokens, and vault ciphertexts are scrubbed pre-dispatch; `NODE_ENV` or missing DSN degrades silently without throwing.
- **Worker Logger Fix (`worker/src/logger.ts`):** Preserved token/secret redaction and correlation ID tags (`[corr:<id>]`), while correcting `'iv'` key matching to exact `lowerKey === 'iv'` instead of substring `.includes('iv')` (avoiding accidental redaction of benign counters such as `activeJobs`).
- **PostHog Analytics (`frontend/lib/analytics.ts`, `frontend/components/ObservabilityProvider.tsx`, `app/layout.tsx`):** Deduplicated single initialization, DNT/GPC/`sculra_analytics_consent` opt-out enforcement, property scrubbing via `redactUnknown`, opaque `userId` identification only when signed in, and `resetAnalytics()` on sign-out.
- **Live Health & Status (`frontend/lib/observability/health.ts`, `app/api/health/route.ts`, `app/status/page.tsx`, `DashboardWidgets.tsx`):** `GET /api/health` probes Supabase connectivity and optional `SCULRA_WORKER_HEALTH_URL`, returning `200`/`503` cleanly without leaking secrets or URLs; `/status` renders live state cleanly (including `'unconfigured'` badge when telemetry/worker URLs are not configured).

### Phase D — Distributed Rate Limits, Concurrency Caps & AI Spend Protection
- **Distributed Rate Limiter (`frontend/lib/rate-limit/index.ts`, `20261217000000`):** Implements `UpstashRedisRateLimiter` -> `PostgresRpcRateLimiter` (`public.consume_rate_limit` atomic upsert on `private.api_rate_limits` locked strictly `TO service_role` with `42501` check) -> non-prod `MemoryRateLimiter`. Fails closed (`503 DURABLE_RATE_LIMITER_UNAVAILABLE`) in `NODE_ENV=production` if no durable store is configured. Bucket keys (`sculra:rl:user:<userId>:<scope>`) prevent bypassing limits across newly created organizations/projects.
- **Route Quotas & Concurrency (`frontend/lib/execution/budgets.ts`):** Enforced on `POST /api/test-runs`, `POST /api/campaigns`, `POST /api/campaigns/[id]/start`, and `POST /api/projects/check-connection`, enforcing per-user concurrency caps (`3` active runs, `2` active campaigns) and clamping client campaign budgets (`maxDurationSeconds <= 1800`, `maxTasks <= 50`, `maxParallelStages <= 4`, `maxRetriesPerTask <= 3`).
- **Worker AI & Screenshot Ceilings (`worker/src/ai-qa/budget.ts`, `openai-provider.ts`, `orchestrator.ts`, `remediation/ai-analyzer.ts`, `history/ai-interpreter.ts`, `fix-agent/patch-generator.ts`, `executor.ts`):** Added token (`50,000` default / `SCULRA_MAX_AI_TOKENS_PER_RUN`), USD cost (`$0.50` default / `SCULRA_MAX_AI_SPEND_USD_PER_RUN`), and explicit `max_completion_tokens` caps across all OpenAI calls, degrading cleanly (`AI_BUDGET_EXHAUSTED` / deterministic fallbacks) when exhausted, plus per-run screenshot cap (`SCULRA_MAX_SCREENSHOTS_PER_RUN=100`).

### Phase E — Safe Project & Account Deletion + Legal Pages
- **Deletion Engine (`frontend/lib/lifecycle/deletion.ts`):**
  - `DELETE /api/projects/[id]` (`app/api/projects/[id]/route.ts`): Enforces `PERMISSIONS.PROJECTS_DELETE`, requires explicit body confirmation, cancels active runs/campaigns, purges referenced and prefix-listed `test-evidence` Storage objects (failing closed `502` on removal errors), removes credentials/project rows, and records `public.record_deletion_audit`.
  - `DELETE /api/account` (`app/api/account/route.ts`): Requires explicit body confirmation, enforces `409 SOLE_ORG_OWNER` if user is the sole active `owner` of any org, deletes all personal projects + `personal/` Storage objects, revokes memberships, deletes notifications/profile, and calls Clerk `users.deleteUser()` (failing closed `503` in prod if `CLERK_SECRET_KEY` is absent).
- **Privacy & Terms (`frontend/app/privacy/page.tsx`, `frontend/app/terms/page.tsx`):** Updated both legal pages to accurately reflect `test-evidence` private Storage, signed URLs, bounded production fallback, OpenAI subprocessor behavior, privacy-preserving telemetry controls, and self-service deletion constraints.

---

## 3. Repository & Migration Inventory Created/Modified

- **New SQL Migration (`#32`):**
  - `supabase/migrations/20261217000000_launch_critical_storage_rate_limits_and_audit.sql`
- **Config / Deps:**
  - `railway.json`, `.env.example`, `pnpm-lock.yaml`, `worker/package.json` (`@sentry/node`), `frontend/package.json` (`@sentry/nextjs`)
- **Worker Core:**
  - `worker/src/observability/sentry.ts`, `worker/src/config.ts`, `worker/src/server.ts`, `worker/src/logger.ts`, `worker/src/storage.ts`, `worker/src/executor.ts`, `worker/src/daemon.ts`, `worker/src/execution/job-acquirer.ts`, `worker/src/execution/job-runner.ts`
  - `worker/src/ai-qa/budget.ts`, `worker/src/ai-qa/types.ts`, `worker/src/ai-qa/errors.ts`, `worker/src/ai-qa/openai-provider.ts`, `worker/src/ai-qa/orchestrator.ts`, `worker/src/remediation/ai-analyzer.ts`, `worker/src/history/ai-interpreter.ts`, `worker/src/fix-agent/patch-generator.ts`
- **Frontend Core, Routes & UI:**
  - `frontend/sentry.server.config.ts`, `frontend/sentry.edge.config.ts`, `frontend/instrumentation.ts`, `frontend/instrumentation-client.ts`, `frontend/app/global-error.tsx`
  - `frontend/lib/observability/redact.ts`, `frontend/lib/observability/sentry.ts`, `frontend/lib/observability/health.ts`
  - `frontend/lib/storage/evidence-url.ts`, `frontend/lib/storage/evidence.ts`, `frontend/lib/rate-limit/index.ts`, `frontend/lib/execution/budgets.ts`, `frontend/lib/lifecycle/deletion.ts`
  - `frontend/lib/analytics.ts`, `frontend/components/ObservabilityProvider.tsx`, `frontend/components/DashboardWidgets.tsx`, `frontend/lib/authz/route-error.ts`, `frontend/lib/demoData.ts`, `frontend/services/db.ts`
  - `frontend/app/layout.tsx`, `frontend/app/status/page.tsx`, `frontend/app/privacy/page.tsx`, `frontend/app/terms/page.tsx`, `frontend/app/(authenticated)/test-runs/[testRunId]/page.tsx`
  - `frontend/app/api/health/route.ts`, `frontend/app/api/test-runs/route.ts`, `frontend/app/api/test-runs/[id]/route.ts`, `frontend/app/api/test-runs/[id]/evidence/[evidenceId]/route.ts`, `frontend/app/api/campaigns/route.ts`, `frontend/app/api/campaigns/[id]/start/route.ts`, `frontend/app/api/campaigns/[id]/evidence/route.ts`, `frontend/app/api/projects/check-connection/route.ts`, `frontend/app/api/projects/[id]/route.ts`, `frontend/app/api/account/route.ts`
- **Tests:**
  - Updated: `worker/tests/production_worker.test.ts`
  - Added: `worker/tests/phase_b_storage.test.ts`, `worker/tests/phase_d_ai_budgets.test.ts`, `frontend/tests/phase_b_evidence_storage.test.ts`, `frontend/tests/phase_c_observability.test.ts`, `frontend/tests/phase_d_rate_limits.test.ts`, `frontend/tests/phase_e_lifecycle.test.ts`

---

## 4. Verification Results & Local Infra Scope Notice

Executed cleanly after all source changes:

| Command / Check | Result | Scope & Exact Observed Counts |
|---|---|---|
| `pnpm lint` | **PASS** | `@sculra/worker` `tsc --noEmit` done; `frontend` ESLint **`0` errors** (`269` pre-existing warnings) |
| `pnpm typecheck` | **PASS** | `frontend` & `@sculra/worker` `tsc --noEmit` clean (`0` errors) |
| `pnpm --filter @sculra/worker test` | **PASS** | **100 / 100 files passed**, **864 passed**, `1` skipped (`strategy_e2e` live OpenAI test skipped without `OPENAI_API_KEY`) |
| `pnpm --filter frontend test` | **PASS** | **38 / 38 unit/route files passed (`403` passed)**; `1` standalone file (`supabase_tenant_isolation.integration.test.ts`, `48` scenarios) skipped because local DB is unavailable |
| `pnpm build` | **PASS** | `@sculra/worker` `tsc` build + Next.js App Router production build compiled cleanly (`✓ Compiled successfully in 4.5s`) |
| `npx supabase start` (local PG `17.6`) | **BLOCKED (Host Env)** | Failed with `ContainerStartError`: Windows host Docker TCP port `54322` socket bind permission denied (`listen tcp 0.0.0.0:54322: bind: An attempt was made to access a socket in a way forbidden by its access permissions`). Live migration application of `#32` (`20261217000000`) and HTTP Storage RLS tests require an unblocked local PostgreSQL/Docker port or isolated staging target. |

---

## 5. Remaining Operator Actions Before Beta & Public Launch

1. **Local Windows Docker / Supabase Check (Dev Only):** Restart `winnat` / Docker networking or bind an available port to apply `#32` locally and verify `storage.objects` RLS + `consume_rate_limit` + `record_deletion_audit` end-to-end against PostgreSQL 17.6.
2. **Production Supabase (`vycrimzpywqyjhtvvuax`):** Verify PITR & backups first, execute Prompt 91 Phase A read-only discovery queries, drain worker, and apply migrations `#22`–`#32` safely in sequence.
3. **Clerk Production & `sculra.com` DNS:** Configure Clerk Production instance, DNS records (`sculra.com`, `clerk.sculra.com`), Production OAuth apps, Supabase Third-Party Auth domain, and webhook `https://sculra.com/api/webhooks/clerk`.
4. **Railway Worker & Environment Alignment:** Restore active Railway service deploying `main` (`worker/Dockerfile` / `railway.json`), set identical `SCULRA_VAULT_ENCRYPTION_KEY` + `SCULRA_REQUIRE_VAULT_KEY=true` across Vercel & Railway, set `SUPABASE_SERVICE_ROLE_KEY`, optional `UPSTASH_REDIS_REST_*`, `SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN`, `NEXT_PUBLIC_POSTHOG_KEY`, `SCULRA_WORKER_HEALTH_URL`, and `CLERK_SECRET_KEY`.
5. **External Monitoring & Alerts:** Monitor `GET /api/health`, worker `GET /ready`, queued-job age (`> 5m`), `clerk_webhook_events.status = 'FAILED'`, and Sentry error rates.
6. **Public Launch Additions (Prompt 93 Scope):** Implement Stripe Checkout/Customer Portal/verified billing webhook + consistent `/billing` vs `/pricing`, automated retention cleanup cron, and full 20-step isolated staging E2E run before opening to public signups.
