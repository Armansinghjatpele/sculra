# Prompt 91 Phase C — Railway Worker Production Readiness & Runtime Audit

**Date:** 2026-12-17  
**Baseline Commit:** `4895316668de6022f944b2ae745488d627bf1a8b` (`main`)  
**Scope Boundary:** Audited from local source configuration (`railway.json`, `worker/Dockerfile`, `worker/src/*`, `pnpm-lock.yaml`, `docs/worker-deployment.md`) and documented live probe observations (`404 Application not found`). Railway production console/CLI was **not** accessed or modified.

---

## 1. Live Endpoint `404 Application not found` Diagnosis

Historical documentation ([docs/worker-deployment.md](../worker-deployment.md#L288-L293)) lists Railway project `b9bc4414-0404-4d74-bbee-6de230756818`, service `5d2dcba1-ea14-43d8-8a60-da8abbb961bc`, and domain `https://sculra-worker-production.up.railway.app`. Prompt 89's live read-only probes to `/health` and `/ready` returned:
- `HTTP/1.1 404 Not Found`
- `Server: railway-hikari`
- `x-railway-fallback: true`
- Body: `Application not found`

**Root Cause Classification (Distinguishing Repo Config vs Unverified Infra):**
1. **Verified Repo Build & Start Config (`PASS` locally):** `railway.json` (`dockerfilePath: "worker/Dockerfile"`) and `worker/Dockerfile` (`CMD ["node", "worker/dist/index.js"]`, `PORT || WORKER_HEALTH_PORT || 8080`) correctly bind an HTTP server exposing `/`, `/health`, and `/ready` (`worker/src/health.ts:169-227`). An HTTP server crash *inside* an active container typically returns Railway `502 Bad Gateway`, whereas `x-railway-fallback: true` / `Application not found` comes from Railway's edge router when **no running deployment is bound to that public domain**.
2. **Exact Infra Causes Requiring Railway Dashboard Inspection (Cannot Be Verified Locally):**
   - The Railway service/deployment on `5d2dcba1-ea14-43d8-8a60-da8abbb961bc` is deleted, paused, stopped, or scaled to 0 replicas.
   - The public domain `sculra-worker-production.up.railway.app` was unlinked or regenerated under a new service hostname.
   - Recent Railway deployments failed startup or target-port detection (`PORT` mismatch vs Railway Target Port) and were never promoted.
3. **Stale Documentation Discrepancies in [docs/worker-deployment.md](../worker-deployment.md):**
   - Claims `21` migrations applied vs `31` current repository migrations.
   - Claims `acquire_execution_jobs` (plural) whereas actual SQL RPC is `public.acquire_execution_job` (singular).
   - Claims public `screenshots` bucket (`getPublicUrl()`), which conflicts with [frontend/app/privacy/page.tsx](../../frontend/app/privacy/page.tsx#L30) and unprovisioned `storage.buckets`.

---

## 2. Build, Container & Playwright Runtime Audit

| Area | Inspected Evidence | Finding & Status |
|---|---|---|
| **Railway Config** | [railway.json](../../railway.json#L1-L13) | Uses `DOCKERFILE` builder -> `worker/Dockerfile`, `restartPolicyType: "ON_FAILURE"` (max `10`), `healthcheckTimeout: 120`, `healthcheckPath: "/health"`. **Gap:** `healthcheckPath` should be `/ready` (or `/health` tightened) so Railway waits for DB + Chromium readiness before marking deployment healthy. |
| **Dockerfile Builder** | [worker/Dockerfile](../../worker/Dockerfile#L1-L81) | Multi-stage: `node:24-bookworm-slim` builds `@sculra/worker` using `pnpm@9.15.4 --frozen-lockfile`. Note `worker/Dockerfile` does NOT copy root `shared/`; repo scan confirmed `worker/src` has **0 imports** from `shared/`. |
| **Playwright Version Alignment** | `pnpm-lock.yaml` & [worker/Dockerfile](../../worker/Dockerfile#L45) | Lockfile resolves `playwright@1.63.0`, matching `FROM mcr.microsoft.com/playwright:v1.63.0-noble AS runner` cleanly (eliminates mismatched browser binary startup errors). |
| **Least-Privilege Container** | [worker/Dockerfile](../../worker/Dockerfile#L70-L81) | Drops to non-root `USER pwuser`, sets `NODE_ENV=production`, `WORKER_HEALTH_PORT=8080`, and runs `node worker/dist/index.js`. |
| **Browser Sandboxing** | [worker/src/runner.ts](../../worker/src/runner.ts#L221-L234) | Prompts 89/90 confirmed Chromium launches with container compatibility flags (`--no-sandbox`) and attaches `attachPlaywrightSsrfGuard()` across all 7 Playwright sites against DNS rebinding and 3xx/subresource SSRF. |

---

## 3. `/health` & `/ready` Endpoint Semantics Audit

Source: [worker/src/health.ts](../../worker/src/health.ts#L169-L250) and [worker/src/server.ts](../../worker/src/server.ts#L114-L244).

1. **Liveness Endpoints (`/health`, `/healthz`, `/live`, `/`):**
   - Return `HTTP 200` when `state` is `STARTING`, `READY`, `BUSY`, or `DRAINING`; return `HTTP 503` ONLY for `UNHEALTHY` or `STOPPED`.
   - Emit safe enumerated diagnostics (`state`, `workerId`, `activeJobs`, `metrics`, `errorCode` — zero stack traces or env secrets).
2. **Readiness Endpoints (`/ready`, `/readiness`):**
   - Return `HTTP 200` strictly when `state` is `READY` or `BUSY`; return `HTTP 503` when `STARTING`, `DRAINING`, `UNHEALTHY`, or `STOPPED`.
3. **Identified Operational Gaps:**
   - **Startup Probe Path:** `railway.json:8` probes `/health` rather than `/ready`. A worker stalling during `STARTING` still answers `200` on `/health`.
   - **Shallow DB Readiness Check:** `verifyDatabaseAccess()` (`server.ts:138-152`) executes a single `SELECT id FROM test_runs LIMIT 1` once at boot. It does **not** verify:
     1. That `SUPABASE_SERVICE_ROLE_KEY` can execute `acquire_execution_job` / `fail_exhausted_stale_jobs()` (which fail with `42501` if misconfigured);
     2. That `SCULRA_VAULT_ENCRYPTION_KEY` (or versioned vault keys) is configured and valid;
     3. Ongoing periodic DB connectivity after startup (an external Supabase outage after boot does not transition `/ready` back to `UNHEALTHY`).

---

## 4. Queue Acquisition, Heartbeat, Recovery & Shutdown Audit

| Mechanism | Implementation | Verified Behavior & Remaining Caveats |
|---|---|---|
| **Atomic Acquisition** | `public.acquire_execution_job(text, integer, text[])` (`20261202000002:37-223`) & `JobAcquirer` (`worker/src/execution/job-acquirer.ts:27-62`) | Claims `CAMPAIGN` (`QUEUED`/stale `RUNNING`) then `TEST_RUN` (`queued`/stale `running`) via `FOR UPDATE SKIP LOCKED`, enforces `(auth.jwt() ->> 'role') = 'service_role'` (`42501`), and revokes `EXECUTE` from `PUBLIC`, `anon`, `authenticated`. **Caveat:** `JobAcquirer.fallbackAcquire()` (`job-acquirer.ts:97-113`) lacks an `.eq('status', 'QUEUED'/'queued')` CAS predicate if RPC fails and multiple replicas run simultaneously. |
| **Heartbeat & Lease Loss** | `public.heartbeat_execution_job(...)` & `JobHeartbeatManager` (`worker/src/execution/job-heartbeat.ts:31-125`) | Default lease `60s`, heartbeat interval `15s` (`execution-policy.ts:8-9`). If heartbeat returns `false`, sets `cancellationToken.isCancelled = true` and records `LEASE_LOST` (`job-runner.ts:373-379`) while skipping `finalizer.finalizeJob()` (`line 415`). |
| **Stale Recovery** | `public.fail_exhausted_stale_jobs()` & `JobRecoveryScanner` (`worker/src/execution/job-recovery.ts:34-120`) | Runs at startup and on a 60s interval (`daemon.ts`), invokes scalar `integer`-returning RPC to fail exhausted jobs (`MAX_ATTEMPTS_EXCEEDED`, default max `3` attempts) and requeues non-exhausted stale jobs. |
| **Finalization Integrity** | `JobRunner` (`job-runner.ts:325-423`) & `JobFinalizer` | Prompt 90 fixed `test_runs.overall_score` preservation (`0..100` or `null`), removed invalid `release_verdict` column write, and added terminal-state atomic guards so late/timed-out workers do not overwrite `cancelled` or completed runs. |
| **Concurrency & Shutdown** | `WorkerDaemon.drain()` (`worker/src/daemon.ts:160-194`) | Handles `SIGTERM`/`SIGINT`; enters `DRAINING` (`503` on `/ready`), awaits active jobs up to `WORKER_SHUTDOWN_GRACE_PERIOD_MS` (`30000`ms default), then triggers cancellation tokens for remaining jobs. Safe with `WORKER_CONCURRENCY=1` on starter Railway sizing. |
| **Structured Logging** | `WorkerLogger` (`worker/src/logger.ts:7-51`) | Redacts bearer tokens, `sk_test_`, `pk_test_`, `sb_secret_`, JWTs (`eyJ...`), cookies, and sensitive object keys before emission. |

---

## 5. Supabase Credentials, Vault Keys & Observability Gaps

1. **Supabase Client Hardening (`PASS`):** `resolveWorkerSupabaseCredentials()` and `validateWorkerConfig()` (`worker/src/config.ts:208-345`) require `SUPABASE_URL` (or `NEXT_PUBLIC_SUPABASE_URL`) + `SUPABASE_SERVICE_ROLE_KEY` when `NODE_ENV === 'production'`, explicitly rejecting anonymous keys or non-`service_role` JWTs (`hasAnonSubstitution`).
2. **Missing Startup Check for Vault Encryption Key (`FAIL` — Deployment Trap):**
   - `worker/src/credentials/crypto/key-manager.ts:74-135` enforces `SCULRA_VAULT_ENCRYPTION_KEY` (or `SCULRA_VAULT_KEYS` / `SCULRA_VAULT_KEY_<VER>`) in production and blocks deterministic test-seed fallback outside `NODE_ENV=test|development`.
   - However, **neither `WORKER_ENV_SCHEMA` nor `validateWorkerConfig()` (`worker/src/config.ts`) checks any `SCULRA_VAULT_*` variable at startup**. If Railway is deployed without `SCULRA_VAULT_ENCRYPTION_KEY` matching Vercel's key, the worker starts `READY` and only fails later when executing credential-authenticated runs (`CREDENTIAL_ENCRYPTION_CONFIG_ERROR`).
   - **Key Rotation Requirement:** To rotate encryption keys cleanly without downtime, configure `SCULRA_VAULT_KEYS` (e.g. `{"v1":"...","v2":"..."}`) or `SCULRA_VAULT_KEY_V1` + `SCULRA_VAULT_KEY_V2` with identical values on **both** Vercel (`frontend/lib/credentials/crypto.ts`) and Railway (`key-manager.ts`) before flipping `SCULRA_ACTIVE_KEY_VERSION`.
3. **Sentry SDK Stub (`NOT IMPLEMENTED`):** `ProductionWorkerServer.initializeSentry()` (`worker/src/server.ts:93-109`) checks `SENTRY_DSN` and logs `sentry_telemetry_configured`, but `@sentry/node` is not listed in `worker/package.json` and no exceptions are forwarded to Sentry.

---

## 6. Required & Optional Worker Environment Variables (Names Only)

| Variable Name | Required in Prod? | Purpose & Validation Notes |
|---|---|---|
| `NODE_ENV` | **Required (`production`)** | Activates fail-closed Supabase `service_role` check and disables vault test seed. |
| `SUPABASE_URL` | **Required** | Production Supabase API URL (`https://vycrimzpywqyjhtvvuax.supabase.co`). |
| `SUPABASE_SERVICE_ROLE_KEY` | **Required** | `service_role` secret key for worker queue RPCs, evidence writes, and `credential_secrets`. |
| `SCULRA_VAULT_ENCRYPTION_KEY` | **Required (operational)** | Master secret (`v1`, >= 32 bytes / 64 hex chars) matching Vercel's vault key (or use `SCULRA_VAULT_KEYS` + `SCULRA_ACTIVE_KEY_VERSION`). **Note:** Also set `SCULRA_REQUIRE_VAULT_KEY=true` as defense-in-depth. |
| `PORT` / `WORKER_HEALTH_PORT` | Auto (`PORT` by Railway; default `8080`) | HTTP health/readiness server bind port. |
| `WORKER_ID` | Optional | Defaults to `worker_<timestamp>_<random>`. |
| `WORKER_CONCURRENCY` | Optional (`1` default) | Keep `1` on 1–2 GB Railway containers executing headless Chromium. |
| `WORKER_POLL_INTERVAL_MS` | Optional (`2000` default) | Queue poll cadence when idle. |
| `WORKER_LEASE_SECONDS` | Optional (`60` default) | DB lease duration claimed by `acquire_execution_job`. |
| `WORKER_HEARTBEAT_SECONDS` | Optional (`15` default) | Lease renewal interval. |
| `WORKER_SHUTDOWN_GRACE_PERIOD_MS` | Optional (`30000` default) | Active-job drain timeout on `SIGTERM`. |
| `OPENAI_API_KEY` | Optional (feature-dependent) | Required for AI-assisted QA planning/strategy/fix analysis; omit/cap spend to bound token costs. |
| `SENTRY_DSN` | Optional (currently inert) | Checked by `server.ts`, but requires adding `@sentry/node` SDK before events send. |

---

## 7. Railway Provisioning & Verification Checklist

1. Confirm Railway Project `b9bc4414-0404-4d74-bbee-6de230756818` / Service `sculra-worker` state, active branch (`main`), root/Dockerfile config (`worker/Dockerfile`), and active public domain in Railway Console.
2. Confirm container memory >= `2 GB` for headless Chromium v1.63.0 (`WORKER_CONCURRENCY=1`).
3. Verify every variable in Section 6 (never printing or copying into Git), ensuring `SCULRA_VAULT_ENCRYPTION_KEY` matches Vercel Production byte-for-byte.
4. Set `NEXT_PUBLIC_SUPABASE_ANON_KEY` **only** if needed or leave unset in worker so `anon` key isn't even present in worker env.
5. After deploy (and after production Supabase migration `31/31`), probe:
   - `GET https://<verified-worker-domain>/health` -> `HTTP 200`
   - `GET https://<verified-worker-domain>/ready` -> `HTTP 200` (`ready: true`, `state: "READY"`)
6. Run an isolated staging/canary test job and inspect Railway structured logs to verify `acquire_execution_job`, Chromium launch, evidence persistence, and return to `READY`.
