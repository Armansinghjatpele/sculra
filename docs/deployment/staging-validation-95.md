# SCULRA — PROMPT 95: Staging Environment, Deployment & End-to-End Validation Report

**Date:** 2026-12-21  
**Repository:** `https://github.com/Armansinghjatpele/sculra`  
**Starting Branch & Local HEAD:** `main` @ `3618b21c192641c32ba7919ade03f5946f9e1a6a` (upstream `origin/main` advanced 1 maintenance bot commit to `e393043` adding 3 lines to `docs/CHANGELOG.md`; CI run [#50501808835](https://github.com/Armansinghjatpele/sculra/actions/runs/50501808835) and Daily Maintenance [#50605265967](https://github.com/Armansinghjatpele/sculra/actions/runs/50605265967) passed)  
**Target Safety Boundary:** Zero connections, queries, migrations, or deployments were executed against production Supabase (`vycrimzpywqyjhtvvuax`), Vercel Production, Railway Production, Clerk Production, or Stripe. No paid external infrastructure was created without explicit operator approval.

---

## 1. Executive Summary & Overall Readiness Verdict

- **Overall Staging Status:** **`STAGING SETUP REQUIRED`** — Dedicated hosted staging infrastructure does **not** exist in GitHub Environments, Vercel Deployments, Railway, Supabase, or Clerk (`BLOCKED` pending operator approval & external resource provisioning).
- **Local & Code Deployment Readiness:** **`VERIFIED`** — After fixing 5 genuine deployment/config defects (`frontend/vercel.json`, `worker/Dockerfile`, `package.json` `engines.pnpm`, `.gitignore`, `.env.example`) and adding 8 new staging/deployment tests, all lint (`0` errors), typecheck (`0` errors), `@sculra/worker` tests (`102/102` files, `876` passed, `1` skipped), `frontend` unit/route tests (`40/41` files, `419` passed, `51` isolated-PG skipped), Next.js/worker production build (`66/66` static pages), isolated `next start` endpoint/header checks, and fail-closed worker startup checks pass cleanly.
- **Critical Local Hygiene Finding:** `frontend/.env.local` on this workstation currently contains `NEXT_PUBLIC_SUPABASE_URL` pointing to production (`vycrimzpywqyjhtvvuax`) alongside `pk_test_` Clerk dev keys (`FAILED` local dev separation). All verification builds and server boot checks in Prompt 95 explicitly overrode `NEXT_PUBLIC_*` / `SUPABASE_*` to isolated placeholders (`PROD_REF_IN_BUILD=False`). `frontend/.env.local` was left untouched per safety rules and must be re-pointed at `http://127.0.0.1:54321` or staging before any local full-stack execution.

---

## 2. Phase A — Deployment Architecture & Dependency Map

### Implemented vs. Planned Component Reality Check
Inspected `package.json`, `frontend/`, `worker/`, `.github/workflows/`, `supabase/`, `railway.json`, and `frontend/vercel.json`:

| Component | Actual Implemented Stack | Deployment Target | Status in Codebase |
|---|---|---|---|
| **Web Frontend & API** | Next.js `16.3.0` (`proxy.ts`, App Router, `66` routes / `84` API route handlers) | Vercel (`frontend/vercel.json`) | **Implemented** |
| **Autonomous QA Worker** | Node `24` TS service (`@sculra/worker`, Playwright `1.63.0` Chromium, HTTP `/health` & `/ready`) | Railway (`railway.json`, `worker/Dockerfile`) | **Implemented (Railway prod returns `404`)** |
| **Database & Storage** | Supabase PostgreSQL `17.6`, Third-Party Clerk Auth, Private `test-evidence` bucket, `34` migrations (`#01`–`#34`) | Managed Supabase | **Implemented (`34/34` verified locally only)** |
| **Authentication & Webhooks** | `@clerk/nextjs ^6.39.6`, `frontend/proxy.ts`, Svix webhook `POST /api/webhooks/clerk` | Clerk Hosted | **Implemented (Dev instance only)** |
| **Rate Limiting & Quotas** | Upstash Redis REST primary + Postgres `consume_rate_limit()` & `execution_concurrency_reservations` RPC failover | Upstash + Supabase | **Implemented (`503` fail-closed verified)** |
| **Observability** | `@sentry/nextjs`, `@sentry/node`, `posthog-js` (DNT/GPC/opt-out), `GET /api/health`, `/status` | Sentry + PostHog | **Implemented (No live DSNs wired)** |
| **AI QA Provider** | OpenAI SDK (`worker/src/ai-qa/openai-provider.ts`, `factory.ts`, `fix-agent`, `remediation`, `history`) | OpenAI API | **Implemented** (OpenAI only) |
| **CI/Deployment/Signal Webhooks** | `POST /api/webhooks/github`, `/webhooks/deployments/[provider]`, `/webhooks/signals/[provider]` | Vercel API routes | **Implemented** (Token/HMAC verified) |
| **Planned / Non-Implemented Integrations** | Stripe billing, Anthropic & Google AI providers, GitHub OAuth/App installation, ZIP & Desktop project execution, standalone `REDIS_URL`, Cloudflare API | — | **Not Implemented** (`.env.example` placeholders only; `/reports` UI, `/api-keys`, `/ai-insights` remain incomplete/mocked) |

### Six-Point Dependency Map

1. **Services Required for Frontend (`frontend`):**
   - **Mandatory at build time:** Node `>=22` (CI uses `24`), `pnpm@9.15.4`, `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` (required by `<ClerkProvider>` static prerendering).
   - **Mandatory at runtime:** Clerk (`CLERK_SECRET_KEY`, `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, Clerk JWKS reachability), Supabase (`NEXT_PUBLIC_SUPABASE_URL` or `SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`), Vault crypto (`SCULRA_VAULT_ENCRYPTION_KEY`), Durable rate limiter (`UPSTASH_REDIS_REST_*` or migrated Supabase PG `#32`–`#34`), Clerk webhook secret (`CLERK_WEBHOOK_SECRET`).
2. **Services Required for Worker (`@sculra/worker`):**
   - **Mandatory at startup (`NODE_ENV=production`):** `SUPABASE_URL` (or `NEXT_PUBLIC_SUPABASE_URL`), `SUPABASE_SERVICE_ROLE_KEY` (verified non-anon), `SCULRA_VAULT_ENCRYPTION_KEY` (or `SCULRA_VAULT_KEYS` + `SCULRA_ACTIVE_KEY_VERSION`), Chromium browser binary (`playwright` `1.63.0`), `test_runs`/`qa_campaigns` DB tables + worker RPCs (`acquire_execution_job`, `heartbeat_execution_job`, `fail_exhausted_stale_jobs`).
3. **Services Communicating with Supabase:**
   - **Frontend user-scoped RLS client (`getSupabaseUserClient`):** `frontend/services/db.ts` using Clerk session JWT (`accessToken`).
   - **Frontend privileged `service_role` client (`getSupabaseServiceClient`):** Rate limiting (`consume_rate_limit`), atomic concurrency reservations, Clerk/GitHub/deployment/signal webhooks, evidence signed-URL minting (`createSignedEvidenceDownloadUrl`), credential vault read/write/rotate (`credential_secrets`), account deletion ledger & storage cleanup.
   - **Worker privileged client:** Polls `qa_campaigns` / `test_runs` via `acquire_execution_job`, writes findings/scores/evidence rows, uploads binaries to private `test-evidence` bucket, reads encrypted credentials via `vault-service.ts`.
4. **Services Requiring External Credentials:** Clerk, Supabase, OpenAI (`OPENAI_API_KEY`), Upstash Redis (`UPSTASH_REDIS_*`), Sentry (`SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN`, `SENTRY_AUTH_TOKEN`), PostHog (`NEXT_PUBLIC_POSTHOG_KEY`), GitHub API (`GITHUB_TOKEN` optional for private checkouts), Svix/Webhook secrets (`CLERK_WEBHOOK_SECRET`, `GITHUB_WEBHOOK_SECRET`, `DEPLOYMENT_WEBHOOK_SECRET`, `SIGNAL_WEBHOOK_SECRET`, `SENTRY_WEBHOOK_SECRET`).
5. **Optional Integrations:** Upstash Redis (falls back safely to PG `consume_rate_limit()` RPC when Supabase has `#32`–`#34`), Sentry (`initializeServerSentry` / worker `initWorkerSentry` are safe no-ops without DSN), PostHog (respects DNT/GPC and no-ops cleanly without key), `GITHUB_TOKEN`, `SCULRA_WORKER_HEALTH_URL` (`/api/health` & `/status` report `unconfigured` without failing).
6. **Minimum Services Required for an End-to-End Customer Run in Staging:**
   - Deployed Staging Next.js Frontend + Deployed Staging Worker (Chromium + `OPENAI_API_KEY` + shared `SCULRA_VAULT_ENCRYPTION_KEY`) + Staging Clerk Instance (with Svix webhook syncing to Staging DB) + Staging Supabase Project (`34/34` migrations, Third-Party Clerk Auth domain, private `test-evidence` bucket) + reachable Staging Test Target URL (e.g., `/qa-fixture` routes built inside the staging frontend).

---

## 3. Phase B — Staging Environment Inventory & Setup Plan

### Verified Isolation & Availability Inventory

| Service | Classification | Project / Deployment Identifier | Isolated from Production? | Required Configuration | Current Availability | Verification Evidence |
|---|---|---|---|---|---|---|
| **Staging Frontend (Vercel)** | `Missing / Unavailable` | Only `Production` exists (`sculra-frontend-*.vercel.app`) | **No** (Only Prod deployed) | Dedicated `staging` branch / Vercel Preview Env Scope + Staging keys | **UNAVAILABLE** (`BLOCKED`) | GitHub `/deployments?per_page=10` returned `10/10` `environment: Production`; `/environments` returned only `Production` |
| **Staging Worker (Railway)** | `Missing / Unavailable` | Only Prod doc ref `sculra-worker-production.up.railway.app` (`404`) | **No** (No Railway staging svc) | Separate Railway Staging environment linked to `staging` branch + Staging secrets | **UNAVAILABLE** (`BLOCKED`) | `railway` CLI unauthorized; no `staging` branch in `git branch -a`; Railway prod URL `404` in audit |
| **Staging Supabase DB** | `Missing / Unavailable` | Only Local (`127.0.0.1:54321`) & Prod (`vycrimzpywqyjhtvvuax`) exist | **Local:** Yes / **Hosted Staging:** Missing | New isolated Supabase Staging project + migrations `#01`–`#34` + Clerk Third-Party Auth | **UNAVAILABLE** (`BLOCKED`) | `supabase/.temp/project-ref` = `vycrimzpywqyjhtvvuax`; local Docker engine offline (`dockerDesktopLinuxEngine` stopped) |
| **Staging Auth (Clerk)** | `Shared Dev Risk` | `full-lamprey-2789.clerk.accounts.dev` (`pk_test_` in `frontend/.env.local` & Vercel HTML) | **Unsafe** (Shared across Prod HTML & local `.env.local`) | Dedicated Clerk Staging/Dev app strictly bound to Staging Preview URL & Staging webhook | **UNAVAILABLE / UNISOLATED** (`BLOCKED`) | Live Prod Vercel HTML served same `pk_test_`; local `supabase/config.toml` specifies `full-lamprey-2789.clerk.accounts.dev` |
| **Staging Storage Bucket** | `Missing / Unavailable` | `test-evidence` verified locally (`127.0.0.1:54321`) in Prompt 94 | **Local:** Yes / **Hosted Staging:** Missing | Created by migration `#32`–`#34` on Staging Supabase project | **UNAVAILABLE** (`BLOCKED`) | Exists only in local PG `17.6` Docker volume; hosted staging Supabase absent |
| **Staging Rate Limiter** | `Missing / Unavailable` | PG `consume_rate_limit()` verified locally; no hosted Upstash staging DB | **Local:** Yes / **Hosted Staging:** Missing | Staging Upstash Redis DB or PG `#32`–`#34` on Staging Supabase | **UNAVAILABLE** (`BLOCKED`) | `UPSTASH_REDIS_REST_*` unset locally and in templates; no staging infra |
| **Staging Monitoring** | `Missing / Unavailable` | Sentry/PostHog SDKs implemented; zero staging DSN/project configured | N/A | Dedicated Sentry staging env/project + Staging PostHog project | **UNAVAILABLE** (`BLOCKED`) | Local `next start` `/api/health` returned `telemetry: "unconfigured"` |
| **Staging AI Provider** | `Missing / Unavailable` | `OPENAI_API_KEY` absent locally | **Local:** Unset / **Hosted Staging:** Missing | Dedicated low-cap Staging `OPENAI_API_KEY` with hard monthly billing limit | **UNAVAILABLE** (`BLOCKED`) | Worker `strategy_e2e` skipped live OpenAI test due to missing `OPENAI_API_KEY` |

### Staging Setup Checklist, Cost Categories & Required Operator Approvals
*(No external infrastructure was created and zero costs were incurred in Prompt 95.)*

1. **Git Branching (`Requires Operator Action / Push`):** Create long-lived `staging` branch from validated `main` (`.github/workflows/ci.yml` already watches `[ main, staging ]`).
2. **Supabase Staging Project (`Requires Operator Approval — Paid/Managed Tier`):**
   - Create isolated Supabase project `sculra-staging` (NEVER link local `.temp/project-ref` or reuse `vycrimzpywqyjhtvvuax`!).
   - Run `supabase db push` or sequential `#01`–`#34` SQL against `sculra-staging`, configure Clerk Third-Party Auth domain for the Staging Clerk instance, and verify `test-evidence` private bucket (`public = false`).
3. **Clerk Staging Application (`Requires Operator Approval — Auth Instance`):**
   - Provision dedicated Clerk Staging instance (`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`), configure Staging domain/OAuth callbacks + Staging webhook endpoint `https://<staging-frontend-host>/api/webhooks/clerk` across all `8` events (`user.*`, `organization.*`, `organizationMembership.*`) with its own `CLERK_WEBHOOK_SECRET`.
4. **Vercel Preview / Staging Scope (`Requires Operator Approval — Deployment Config`):**
   - Bind Vercel Preview environment (on branch `staging`) to Staging Clerk, Staging Supabase, Staging Upstash Redis, Staging Sentry, Staging PostHog, and a freshly generated `SCULRA_VAULT_ENCRYPTION_KEY` (never shared with Prod or local dev).
5. **Railway Worker Staging Environment (`Requires Operator Approval — Paid Compute`):**
   - Create a separate `staging` environment in Railway tracking branch `staging` with `worker/Dockerfile`, setting identical `SUPABASE_URL` & `SCULRA_VAULT_ENCRYPTION_KEY` to Vercel Staging plus `SCULRA_REQUIRE_VAULT_KEY=true`, `NODE_ENV=production`, `SUPABASE_SERVICE_ROLE_KEY`, `OPENAI_API_KEY` (capped), and `SENTRY_DSN`.
6. **Upstash Redis, Sentry, PostHog & OpenAI Staging (`Requires Operator Approval — Paid/Quota Accounts`):**
   - Provision isolated Staging Upstash Redis (`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`), Staging Sentry DSNs (`SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN`), optional Staging PostHog key (`NEXT_PUBLIC_POSTHOG_KEY`), and spend-capped Staging `OPENAI_API_KEY`.
7. **Local Workstation Hygiene (`Operator Cleanup`):**
   - Replace `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` in `frontend/.env.local` with local Supabase (`http://127.0.0.1:54321`) or Staging URLs so developer shells cannot accidentally query production `vycrimzpywqyjhtvvuax`.

**Cost Categories Involved (No Dollar Estimates):** Hosted Supabase database compute/storage tier; Vercel build minutes & serverless function invocations; Railway container CPU/RAM & Playwright browser egress; Upstash Redis REST command tier; OpenAI API token usage for E2E test runs; Sentry event quota; PostHog event volume; Clerk MAU/enterprise feature tier if Staging uses custom domain/SAML.

---

## 4. Phase C — Environment Variable & Secret Matrix

Verified via source scan across all non-test `.ts`/`.tsx`/`.mjs` files in `frontend/` and `worker/src/` plus `frontend/vercel.json`, `worker/Dockerfile`, `.env.example`, and `.env.local` (existence/metadata only — **zero secret values read or printed**):

| Variable Name | Component(s) | Required / Optional | Scope | Startup / Runtime Validation | Secret? | Browser-Safe (`NEXT_PUBLIC_`)? |
|---|---|---|---|---|---|---|
| `NODE_ENV` | Frontend & Worker | Required (runtime) | Dev / Staging / Prod | Gates prod guards (`isProduction`, vault strictness, SSRF `allowLocalhost`, DB fallback) | No | Implicit build flag |
| `VERCEL_ENV` / `NEXT_PUBLIC_VERCEL_ENV` | Frontend & Worker webhook | Platform (Vercel) | Staging (`preview`) / Prod | Drives Sentry `environment` tag & webhook production checks | No | `NEXT_PUBLIC_VERCEL_ENV` Yes |
| `NEXT_PUBLIC_APP_URL` | Frontend (`robots`, `sitemap`, UI links) | Optional (`sculra.com` default) | Staging / Prod | Fallback string; used for canonical metadata | No | Yes |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Frontend (`<ClerkProvider>`, CI build) | **Required** (build & runtime) | Dev / Staging / Prod | Build fails prerendering if absent; live auth breaks if mismatched | No (Public key) | Yes |
| `CLERK_SECRET_KEY` | Frontend (`@clerk/nextjs/server`, `deletion.ts`) | **Required** (runtime) | Dev / Staging / Prod | Throws at Clerk auth / account deletion when absent | **Yes** | **No** (Server-only verified) |
| `CLERK_WEBHOOK_SECRET` | Frontend (`/api/webhooks/clerk`) | **Required** (Staging/Prod) | Staging / Prod | Returns `500`/`401` on webhook delivery if missing | **Yes** | **No** |
| `NEXT_PUBLIC_SUPABASE_URL` | Frontend + CI build (+ Worker dev fallback) | **Required** (Frontend) | Dev / Staging / Prod | Health checks report `unconfigured`; DB calls fail closed in prod | No (Project URL) | Yes |
| `SUPABASE_URL` | Worker (`config.ts`) + Frontend server helpers | **Required** (Worker prod) | Staging / Prod | Worker fails fast (`exit 1`) in `NODE_ENV=production` when missing; takes precedence over `NEXT_PUBLIC_SUPABASE_URL` | No (Project URL) | **No** |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Frontend browser/user RLS client | **Required** (Frontend) | Dev / Staging / Prod | Health check / user client error when missing | No (RLS-enforced anon) | Yes |
| `SUPABASE_SERVICE_ROLE_KEY` | Worker & Frontend `getSupabaseServiceClient()` | **Required** (Worker + Server APIs) | Staging / Prod | Worker rejects missing/anon JWT at boot; frontend throws if `=== anonKey` in prod; rate-limit/concurrency fail `503` | **Yes** | **No** |
| `SCULRA_VAULT_ENCRYPTION_KEY` | Frontend `crypto.ts` & Worker `key-manager.ts` | **Required** (`v1` default) | Staging / Prod | Strict 32-byte (64-hex or canonical 32B base64) decoded; worker exits `1` in prod if invalid/missing; deterministic seed blocked in prod | **Yes** | **No** |
| `SCULRA_VAULT_KEYS` / `SCULRA_VAULT_KEY_<VER>` | Frontend `crypto.ts` & Worker `key-manager.ts` | Optional (rotation) | Staging / Prod | Parsed JSON map / versioned key decoded identically strictly to 32 bytes | **Yes** | **No** |
| `SCULRA_ACTIVE_KEY_VERSION` | Frontend `crypto.ts` & Worker `key-manager.ts` | Optional (`v1` default) | Staging / Prod | Lowercase normalized; boot fails if active version has no valid key | No | **No** |
| `SCULRA_REQUIRE_VAULT_KEY` | Frontend & Worker | Recommended `true` | Dev / Staging / Prod | Disables deterministic dev seed even in `test`/`development` when `'true'` | No | **No** |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | Frontend (`lib/rate-limit/index.ts`) | Optional (PG RPC failover) | Staging / Prod | Must be paired; falls over to Postgres `consume_rate_limit()`; fails closed `503` if both unavailable | Token: **Yes** | **No** |
| `OPENAI_API_KEY` | Worker AI QA / Fix / History / Remediation | **Required for AI runs** | Dev / Staging / Prod | Non-fatal at worker boot; throws / marks AI step unavailable when missing | **Yes** | **No** |
| `SCULRA_AI_PROVIDER` / `AI_QA_PROVIDER` / `SCULRA_AI_MODEL` | Worker AI QA factory & prompts | Optional (`openai` / `gpt-4o-mini`) | Dev / Staging / Prod | Defaults to OpenAI (`mock` fallback only if selected) | No | **No** |
| `GITHUB_WEBHOOK_SECRET` / `DEPLOYMENT_WEBHOOK_SECRET` / `SIGNAL_WEBHOOK_SECRET` / `SENTRY_WEBHOOK_SECRET` / `<PROVIDER>_WEBHOOK_SECRET` | Frontend `/api/webhooks/*` & `post-release` | Mandatory in Prod for endpoints | Staging / Prod | Ingestion rejects `401` in `NODE_ENV=production` / `VERCEL_ENV=production` when secret missing | **Yes** | **No** |
| `GITHUB_TOKEN` | Frontend `check-connection` & Worker `github-adapter` / `fix-agent` | Optional | Staging / Prod | Enables private repo checks when configured | **Yes** | **No** |
| `NEXT_PUBLIC_SENTRY_DSN` / `SENTRY_DSN` / `SENTRY_AUTH_TOKEN` | Frontend Sentry & Worker Sentry + `post-release` | Optional (Recommended Beta) | Staging / Prod | No-ops safely without DSN; scrubs cookies/tokens/headers via `scrubSentryEvent` | `SENTRY_AUTH_TOKEN`: **Yes** | DSN: Client-safe |
| `NEXT_PUBLIC_POSTHOG_KEY` / `NEXT_PUBLIC_POSTHOG_HOST` | Frontend `lib/analytics.ts` | Optional | Staging / Prod | Respects DNT, GPC, `localStorage` opt-out; scrubs sensitive props; calls `.reset()` on sign-out | No (Project public key) | Yes |
| `SCULRA_WORKER_HEALTH_URL` / `WORKER_HEALTH_URL` / `SCULRA_WORKER_URL` | Frontend `/api/health` & `/status` | Recommended (Staging/Prod) | Staging / Prod | `/api/health` probes `/health` & `/ready`; reports `unconfigured` if unset | No | **No** |
| `PORT` / `WORKER_HEALTH_PORT` | Worker HTTP probe listener | Optional (`PORT` > `WORKER_HEALTH_PORT` > `8080`) | Staging / Prod | Validated integer `1..65535`; rejects invalid port at boot | No | **No** |
| `WORKER_ID` / `WORKER_CONCURRENCY` / `WORKER_POLL_INTERVAL_MS` / `WORKER_LEASE_SECONDS` / `WORKER_RECOVERY_INTERVAL_MS` / `WORKER_SHUTDOWN_GRACE_PERIOD_MS` | Worker daemon & runner | Optional (defaults in `config.ts`) | Dev / Staging / Prod | Bounded integer validation; fails fast on malformed values | No | **No** |
| `SCULRA_MAX_SCREENSHOTS_PER_RUN` / `TEST_BROWSER` / `TEST_NAVIGATION_TIMEOUT_MS` / `TEST_RUN_TIMEOUT_MS` | Worker Playwright runner | Optional | Dev / Staging / Prod | Execution bounds & browser selection | No | **No** |
| `SCULRA_RL_*` (`TEST_RUNS_PER_MIN`, `CAMPAIGNS_PER_MIN`, `CAMPAIGNS_START_PER_MIN`, `CHECK_CONN_PER_MIN`) & `SCULRA_MAX_ACTIVE_*` | Frontend `lib/execution/budgets.ts` | Optional (numeric caps) | Dev / Staging / Prod | Parsed positive integers (`>=1`) with strict production defaults | No | **No** |
| `MOCK_TEST_SERVER_PORT` | Test helpers (`WORKER_ENV_SCHEMA`) | `TEST_ONLY` | Local Test Only | Unused by production runtime | No | **No** |
| Unused `.env.example` keys (`STRIPE_*`, `ANTHROPIC_API_KEY`, `GOOGLE_AI_API_KEY`, `GITHUB_CLIENT_*`, `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `REDIS_URL`, `CLOUDFLARE_*`, `SCULRA_MAX_AI_TOKENS_PER_RUN`, `SCULRA_MAX_AI_SPEND_USD_PER_RUN`, `SENTRY_ORG`, `SENTRY_PROJECT`) | None in runtime source | Planned / Unwired | Future Public Launch | Ignored at runtime today (except Sentry CLI build upload if enabled) | Various | **No** |

### Validation Audit Findings (`Phase C`)
- **`NEXT_PUBLIC_` secret leakage:** **`VERIFIED`** — Zero server secrets use `NEXT_PUBLIC_`.
- **Credential/Production isolation:** **`FAILED` locally** (`frontend/.env.local` contains prod Supabase ref `vycrimzpywqyjhtvvuax` + Clerk `pk_test_`), **`BLOCKED` for staging** (no hosted staging config exists).
- **Worker fail-closed boot:** **`VERIFIED`** — `node worker/dist/index.js` under `NODE_ENV=production` exited with code `1` immediately (`Required configuration variable "SUPABASE_URL" (or "NEXT_PUBLIC_SUPABASE_URL") is missing.`), exposing zero secrets.
- **Vault cross-implementation & active key matching:** **`VERIFIED`** — `frontend/lib/credentials/crypto.ts` and `worker/src/credentials/crypto/key-manager.ts` share strict 32-byte key decoding & lowercase version resolution, and both block the dev deterministic seed when `NODE_ENV=production` (and `VERCEL_ENV=preview`).
- **Vercel Preview staging rate-limit fail-closed:** **`VERIFIED`** — Verified in `phase_d_rate_limits.test.ts` that `VERCEL_ENV=preview` + `NODE_ENV=production` rejects `SCULRA_ALLOW_MEMORY_RATE_LIMIT=true` with `503`.
- **Note on `frontend/lib/env.ts`:** Dead validator (`0` runtime callers across app/worker); does not check `SCULRA_VAULT_ENCRYPTION_KEY` or `CLERK_WEBHOOK_SECRET`. Left as documented defense-in-depth backlog item so CI builds without runtime secrets remain clean.

---

## 5. Phase D — Deployment Configuration Audit & Fixes

| Configuration Area | Status | Findings & Verification |
|---|---|---|
| `frontend/vercel.json` | **FIXED -> VERIFIED** | **Defect found:** `"installCommand"` ran `corepack pnpm install` without `--frozen-lockfile`, risking dependency drift in Vercel Preview/Staging & Prod. **Fixed** to `--frozen-lockfile` + tested in `deployment_config.test.ts`. |
| `worker/Dockerfile` & `railway.json` | **FIXED -> VERIFIED** | **Defect found:** Dockerfile `HEALTHCHECK` probed `localhost:${WORKER_HEALTH_PORT || 8080}/health` (ignoring `PORT`, hitting liveness instead of readiness `/ready`, misaligned with `railway.json` `"healthcheckPath": "/ready"`). **Fixed** to `127.0.0.1:${PORT || WORKER_HEALTH_PORT || 8080}/ready` (`start-period=15s`), matching `config.ts` port precedence and `pwuser` non-root execution. |
| `package.json` `engines` & `.gitignore` | **FIXED -> VERIFIED** | Updated root `engines.pnpm` from `>=8.0.0` to `>=9.15.4` (matching `packageManager: pnpm@9.15.4` & lockfile `9.0`), added `.env.staging` to `.gitignore`, and documented missing active worker/webhook/Supabase URL variables in `.env.example`. |
| GitHub Actions Workflows (`ci.yml`, `daily-maintenance.yml`) | **VERIFIED** | Both workflows consistently pin Node `24`, pnpm `9.15.4`, `pnpm install --frozen-lockfile`, Playwright `1.63.0` Chromium (`with-deps`), Vitest, and Next.js build (`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` checked). |
| Frontend `/api/health` & Security Headers | **VERIFIED (Local Boot)** | Compiled `next start` (with isolated dummy env, DB offline) served `GET /api/health` -> `503` JSON (`checks.api="ok"`, `checks.database="unavailable"`, `checks.worker="unconfigured"`, `checks.telemetry="unconfigured"`), `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `GET /dashboard` -> `307 /sign-in`, `GET /api/projects` -> `401 UNAUTHENTICATED`, `GET /sign-in` -> `200`. |
| Worker `/health`, `/ready`, Graceful Shutdown & Recovery | **VERIFIED (Tests & CLI)** | `production_worker.test.ts` verified `ProductionWorkerServer` dependency failure -> `/ready` `503` + runtime drop -> recovery `200` + `DRAINING` -> `503` + job completion grace period & timeout cancellation. Direct `node worker/dist/index.js` failed closed (`exit 1`) without prod Supabase creds. *Note: Local Docker Desktop engine stopped (`dockerDesktopLinuxEngine`), so live container image build/boot remains `NOT RUN` here.* |
| Request Body Size, Upload, Screenshot & SSRF Limits | **PARTIAL (`VERIFIED` + Minor Gap)** | `webhooks/github` (`MAX_WEBHOOK_PAYLOAD_BYTES` `413`), `webhooks/deployments/[provider]` (`2MB` `413`), and `webhooks/signals/[provider]` (`2MB` `413`) enforce bounds; **`webhooks/clerk/route.ts` lacks an explicit body-byte guard before `req.text()`** (low severity, hosted behind Vercel body limit, backlog item). Evidence uploads enforce `10 MiB` Storage limit, allowlist MIME types, and `128 KiB` non-prod inline fallback cap (`0` inline fallback in prod). SSRF guards block localhost (`allowLocalhost: false` in `NODE_ENV !== 'development'`) and private IPs/DNS rebinding. |

---

## 6. Phase E — Staging Database & Migration Parity

- **Hosted Staging DB Parity Status:** **`BLOCKED`** — No isolated hosted staging Supabase project exists (`vycrimzpywqyjhtvvuax` is strictly untouched).
- **Local PG 17.6 Baseline (from Prompt 94 — `VERIFIED` locally):** Migrations `#01` (`20260826000000`) through `#34` (`20261220000000`) verified sequentially in clean DB `sculra_clean_verify` (`56` public tables with RLS, `142` public policies, `3` private `FORCE ROW LEVEL SECURITY` tables, private `test-evidence` bucket, `5` `service_role`-only RPCs, `51/51` live PG integration scenarios passed).
- **Staging Execution Plan (Pending Approval to Provision `sculra-staging`):**
  1. Confirm `staging` project ref != `vycrimzpywqyjhtvvuax` and unset any prod `.env*`.
  2. Apply `#01`–`#34` sequentially (`supabase migration up` / `db push` to staging ref only).
  3. Execute post-migration verification queries checking: `supabase_migrations.schema_migrations` (`34` rows), `56` RLS-enabled `public` tables, `test-evidence` (`public = false`, `file_size_limit = 10485760`), private schema `FORCE ROW LEVEL SECURITY`, and `proacl` (`service_role` only) on `consume_rate_limit`, `acquire_execution_concurrency_slot`, `attach_concurrency_slot_resource`, `release_execution_concurrency_slot`, `record_deletion_audit`, plus `acquire_execution_job`, `heartbeat_execution_job`, and `fail_exhausted_stale_jobs`.

---

## 7. Phases F–J — Live Hosted Staging Validation Matrices

*(Strict classification rule: local unit/integration tests are reported separately; hosted staging checks are strictly `BLOCKED` because hosted staging infrastructure does not exist yet.)*

### Phase F — Authentication & Account Workflows (`14/14` Hosted Staging `BLOCKED`)

| # | Requirement | Hosted Staging Status | Reason / Existing Local Evidence |
|---|---|---|---|
| 1–7 | Signup, email verify, login, logout, session persistence, expired session, password reset | **`BLOCKED`** | No hosted Clerk Staging instance or Vercel Staging frontend. |
| 8–9 | Protected routes (`/dashboard`, etc.) & Unauthorized API rejection (`401`/`403`) | **`BLOCKED`** (Hosted) / **Local Smoke `VERIFIED`** | Isolated `next start`: `/dashboard` -> `307 /sign-in`, `/api/projects` -> `401`; `phase7_route_rbac.test.ts` verified route RBAC. Live staging cookies/JWT untested. |
| 10 | User account deletion + cascade + audit + Storage cleanup | **`BLOCKED`** (Hosted) / **Local Unit `VERIFIED`** | `phase_e_lifecycle.test.ts` & Prompt 94 PG verification passed locally; live Clerk Staging `user.deleted` untested. |
| 11–14 | Org membership, org switching, personal project isolation, org project isolation | **`BLOCKED`** (Hosted) / **Local PG `VERIFIED`** | Prompt 94 verified `51/51` PG RLS scenarios & `phase1_authorization.test.ts` locally; hosted multi-user browser org switching untested. |

### Phase G — Complete 20-Step Customer Journey (`20/20` Hosted Staging `BLOCKED`)

| Steps | Journey Stage | Hosted Staging Status | Blocker & Planned Execution Notes |
|---|---|---|---|
| **1–5** | Open Sculra staging -> Register/login -> Onboarding -> Create project -> Connect website URL | **`BLOCKED`** | Requires provisioned Staging Vercel + Clerk Staging + Staging Supabase. |
| **6–11** | Configure run -> Start QA execution -> Observe progress -> Worker processing -> Playwright automation -> Capture screenshots & evidence | **`BLOCKED`** | Requires deployed Staging Railway worker sharing Staging Supabase & `SCULRA_VAULT_ENCRYPTION_KEY`. |
| **12–16** | Detect intentional defect (`/qa-fixture`) -> Generate findings -> Open report -> Inspect evidence (signed URL) -> Review release readiness | **`BLOCKED`** | Frontend already bundles `/qa-fixture`, `/qa-fixture/features`, `/qa-fixture/form`, `/qa-fixture/responsive` static fixture pages ready for Steps 12–16 once staging exists. Note: dedicated `/reports` download workflow remains `PARTIAL` in product code. |
| **17–20** | Rerun test -> Cancel active run -> Concurrency & rate-limit enforcement (`429`) -> Delete disposable project & cleanup | **`BLOCKED`** | Local PG verified concurrency race limits & project deletion storage cleanup in Prompt 94; full hosted flow untested. |

### Phase H — AI QA Execution Quality (`7/7` Hosted Cases `BLOCKED`)

| # | AI QA Scenario / Capability | Hosted Staging Status | Product Implementation Status (`Code / Local Tests`) |
|---|---|---|---|
| 1 | Healthy application | **`BLOCKED`** | Local deterministic/Playwright runner tests pass (`execution_unit.test.ts`); live `OPENAI_API_KEY` E2E skipped (`strategy_e2e.test.ts`). |
| 2–4 | Broken navigation link, broken form, responsive layout defect | **`BLOCKED`** | Worker navigation, form, and responsive discovery/comparison assertions covered locally (`discovery.test.ts`, `responsive_*`, `/qa-fixture/*` target exists). Live staging AI inference untested. |
| 5–7 | Target unreachable mid-run, user cancellation during run, AI provider timeout/transient failure | **`BLOCKED`** | Worker cancellation, lease timeout, error classification, and non-false-success / separated `evidenceStatus` behavior verified in `job-runner` & `phase_b_executor_persistence.test.ts`; live staging recovery untested. |
| Capabilities | Model selection (`SCULRA_AI_MODEL`), screenshot caps (`SCULRA_MAX_SCREENSHOTS_PER_RUN`), OpenAI provider | **`BLOCKED`** (Hosted) | **Implemented** (`OpenAI` only; token/spend hard budgets & Anthropic/Google providers are **not** yet implemented). |

### Phase I & Phase J — Observability, Recovery & Performance (`BLOCKED` in Hosted Staging)

| Check Area | Hosted Staging Status | Local Verification Available |
|---|---|---|
| Frontend/Worker errors reach Sentry (`scrubSentryEvent` redacting PII/tokens) | **`BLOCKED`** | **Unit Verified** (`phase_c_observability.test.ts`); live Sentry DSNs not provisioned. |
| Correlation IDs across logs + failed run diagnostics | **`BLOCKED`** (Hosted) | **Local Worker Tests Verified** (`[corr:...]` structured logger tested across worker suites). |
| DB outage affects readiness (`503`), worker restart & concurrency reservation cleanup | **`BLOCKED`** (Hosted) | **Unit/Local Verified** (`production_worker.test.ts` DB outage/recovery + Prompt 94 expired reservation reaping + local `next start` `/api/health` -> `503`). |
| PostHog DNT / GPC / opt-out / sign-out reset | **`BLOCKED`** (Hosted) | **Unit Verified** (`phase_c_observability.test.ts`). |
| Latency / load / memory measurements (dashboard load, queue delay, upload duration, error rate) | **`BLOCKED`** | Cannot measure hosted network, Vercel cold starts, or Railway container RAM without staging infra (`NOT RUN`). |

---

## 8. Phase K — Defects Fixed & Post-Fix Regression Counts

### Defects Identified & Fixed in Prompt 95
1. **Unpinned Vercel install (`frontend/vercel.json`):** Added `--frozen-lockfile` to `installCommand` so preview/staging and production builds strictly match `pnpm-lock.yaml`.
2. **Dockerfile readiness/port mismatch (`worker/Dockerfile`):** Changed `HEALTHCHECK` from `http://localhost:${WORKER_HEALTH_PORT || 8080}/health` to `http://127.0.0.1:${PORT || WORKER_HEALTH_PORT || 8080}/ready` (`start-period=15s`), aligning container health checks with Railway `/ready` semantics and `config.ts` `PORT` precedence.
3. **Engine constraint drift (`package.json`):** Updated `engines.pnpm` from `>=8.0.0` to `>=9.15.4` matching `packageManager: pnpm@9.15.4`.
4. **Missing gitignore rule & template gaps (`.gitignore`, `.env.example`):** Ignored `.env.staging` cleanly and documented missing active worker/Supabase/vault-key-rotation/webhook env names in `.env.example`.
5. **Regression tests added (`frontend/tests/deployment_config.test.ts`, `frontend/tests/phase_d_rate_limits.test.ts`):** Added `7` manifest/security-header/staging-vault/health tests plus `1` explicit Vercel Preview (`VERCEL_ENV=preview`, `NODE_ENV=production`) fail-closed rate-limit/concurrency test (`8` new tests total).

### Observed Post-Edit Verification Results (2026-12-21)

| Verification Command | Result | Exact Observed Counts / Evidence |
|---|---|---|
| `pnpm lint` | **VERIFIED** | `@sculra/worker`: `tsc --noEmit` `0` errors; `frontend`: ESLint **`0` errors**, `271` pre-existing warnings (`0` new warnings). |
| `pnpm typecheck` | **VERIFIED** | `frontend` & `@sculra/worker` `tsc --noEmit` exited `0` (`0` errors). |
| `pnpm --filter @sculra/worker test` | **VERIFIED** | **`102 / 102` files passed**, **`876` passed**, **`1` skipped** (`strategy_e2e.test.ts` live OpenAI call skipped without `OPENAI_API_KEY`), `0` failed (`585.26s`). |
| `pnpm --filter frontend test` | **VERIFIED** | **`40` passed, `1` skipped (`41` files)**; **`419` tests passed**, **`51` skipped** (`supabase_tenant_isolation.integration.test.ts` gated by `RUN_SUPABASE_INTEGRATION_TESTS=true`, previously verified `51/51` live against local PG 17.6 in Prompt 94), `0` failed (`12.68s`). |
| `pnpm build` (isolated env override) | **VERIFIED** | `@sculra/worker` `tsc` + Next.js `16.3.0` Turbopack (`66/66` static routes) built exit `0`; `PROD_REF_IN_BUILD=False`. |
| Isolated runtime boot (`next start` + `worker/dist/index.js`) | **VERIFIED** | Worker exited `1` fail-closed on missing `SUPABASE_URL`; Next.js `16.3.0` returned `503` JSON on `/api/health` (`database: "unavailable"`), `200` on `/sign-in`, `307` on `/dashboard`, `401` JSON on `/api/projects`, and mandatory security headers. |

---

## 9. Production-Only Checks Still Outstanding

All hosted staging checks must finish first; afterwards production cutover additionally requires:
- Migrations `#22`–`#34` on production Supabase (`vycrimzpywqyjhtvvuax`) following PITR backup verification (`docs/deployment/production-migration-review-91.md`).
- Clerk Production (`pk_live_`/`sk_live_`) & DNS (`sculra.com`, `clerk.sculra.com`), production OAuth apps, and production webhook registration.
- Production Railway service restoration, production Sentry/PostHog/Upstash keys, identical production `SCULRA_VAULT_ENCRYPTION_KEY`, and Stripe billing completion prior to unrestricted self-serve launch.
