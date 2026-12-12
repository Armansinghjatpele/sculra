# Prompt 87 / 88 — CI Playwright Setup, Worker Runtime Hardening & Supabase Node Compatibility Recovery

**Date:** 2026-12-12  
**Milestones Covered:** Prompt 87 & Prompt 88 (`a770752a74` -> `a1b2402e83` -> `09641b65a6` + documentation commit)  
**Starting Baseline Commit (Prompt 87):** `0fce20b3ae167a2d8f5bf3c457019740f7caaab7` (following Prompt 86 `57990691c45a709e5a6a42389b19ccfccef6cc29`)  
**Prompt 88 Starting Commit:** `a770752a74abe8019837e6a7b5d174d79dc04106`  
**Verified Green CI Code/Workflow Commit:** `09641b65a6d29e193de461717613449052e0f2e5`  
**Isolated Local Database Verified:** `http://127.0.0.1:54321` / `127.0.0.1:54322` (PostgreSQL `17.6`, container `supabase_db_sculra`, image `public.ecr.aws/supabase/postgres:17.6.1.165`)

> **Production Safety Confirmation:** No connections, queries, schema changes, or migrations were executed against production Supabase (`vycrimzpywqyjhtvvuax.supabase.co`). All database verification targeted the dedicated local Supabase stack only (`30/30` migrations in `supabase migration list --local`). Existing Clerk configuration and credentials were left completely untouched.

---

## 1. Executive Summary

Resolving Sculra's CI failures across Prompt 87 and Prompt 88 required fixing three distinct, sequentially exposed root causes without weakening any tests or security assertions:

1. **Missing Playwright Chromium in GitHub Actions (`Run #177` / `46950454164`):** Neither `.github/workflows/ci.yml` nor `.github/workflows/daily-maintenance.yml` installed Playwright browsers, causing browser tests (`auth_login.test.ts`, `production_worker.test.ts`) to fail looking for `chromium_headless_shell-1243`. Added Playwright browser caching (`~/.cache/ms-playwright` keyed on `pnpm-lock.yaml`) and `pnpm --filter @sculra/worker exec playwright install --with-deps chromium` matching locked `playwright@1.63.0`.
2. **Node 20 vs. Supabase Realtime Native `WebSocket` Requirement (`Run #178` / `47117708936`):** GitHub Actions ran `node-version: 20` (`20.20.2`), where `globalThis.WebSocket` is undefined, whereas `@supabase/supabase-js@2.112.4` unconditionally initializes `@supabase/realtime-js@2.112.4`, throwing `Node.js detected but native WebSocket not found.` on `WorkerDaemon` and `JobExecutor` client construction. Upgraded CI, `daily-maintenance.yml`, and the `worker/Dockerfile` builder stage to **Node 24** (matching Railway's `mcr.microsoft.com/playwright:v1.63.0-noble` runtime which already uses `NODE_VERSION=24`) and raised root `package.json` `engines.node` to `>=22.0.0` (matching installed `@supabase/*@2.112.4` and `openai@7.10.0`).
3. **Missing `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` During CI `Build Packages` (`Run #179` / `47132573218`):** Once Node 24 fixed `Run Vitest Checks` (`conclusion: success`), Next.js `next build` failed during static page prerendering (`/_not-found`, `/about`, `/blog`) because `<ClerkProvider>` in `frontend/app/layout.tsx` requires `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` when `NODE_ENV=production`. Wired `${{ secrets.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || vars.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY }}` (and optional public Supabase env vars) into `.github/workflows/ci.yml` `Build Packages` using the user-configured repository variable, without adding hardcoded keys or modifying Clerk configuration.

GitHub Actions Run [`#180` (`48986446786`)](https://github.com/Armansinghjatpele/sculra/actions/runs/48986446786) passed every step end-to-end (`Install Dependencies`, `Run ESLint`, `Run Type Check`, `Setup Playwright browser cache`, `Install Playwright Chromium`, `Run Vitest Checks`, and `Build Packages`), and Vercel deployment [`64ej9DXxqJK7RV7eAjrCh2xm5jEp`](https://vercel.com/varunfighter411-2976s-projects/sculra-frontend/64ej9DXxqJK7RV7eAjrCh2xm5jEp) succeeded.

---

## 2. Commit History & Exact Files Changed

### Commits from Baseline `0fce20b3ae167a2d8f5bf3c457019740f7caaab7`

| Commit | Summary | Files Touched |
|---|---|---|
| `a770752a74abe8019837e6a7b5d174d79dc04106` | Prompt 87: Playwright CI install/cache, worker Supabase credential hardening, `JobRecoveryScanner` scalar RPC alignment, E2E test stability | `.github/workflows/ci.yml`, `worker/src/config.ts`, `worker/src/daemon.ts`, `worker/src/executor.ts`, `worker/src/execution/job-recovery.ts`, `worker/tests/accessibility_e2e.test.ts`, `worker/tests/campaign_e2e.test.ts`, `worker/tests/execution_unit.test.ts`, `worker/tests/fixtures/app.ts`, `worker/tests/multi_worker_e2e.test.ts`, `worker/tests/production_worker.test.ts`, `worker/tests/visual_e2e.test.ts` (`12` files) |
| `a1b2402e838526f8cedae1bcec0f022f6d292495` | Prompt 88: Align CI, daily-maintenance, `worker/Dockerfile` builder to Node 24; set root `engines.node >= 22.0.0`; separate worker credential tests | `.github/workflows/ci.yml`, `.github/workflows/daily-maintenance.yml`, `package.json`, `worker/Dockerfile`, `worker/tests/execution_unit.test.ts` (`5` files) |
| `09641b65a6d29e193de461717613449052e0f2e5` | Prompt 88: Wire `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` (and optional public Supabase env) into CI `Build Packages` | `.github/workflows/ci.yml` (`1` file) |
| Documentation commit (this file) | Add Prompt 87/88 security and CI hardening report | `docs/security/ci-and-worker-hardening-87.md` (`1` file) |

Net diff from `0fce20b3ae` through `09641b65a6`: `15` files changed (`588` insertions, `104` deletions), plus this report.

---

## 3. Chronology & Root Causes of CI Failures

1. **Run `#177` (`46950454164`, commit `0fce20b3`):**
   - `Run Vitest Checks` failed after `61s`.
   - Local reproduction with `PLAYWRIGHT_BROWSERS_PATH` pointing to an empty directory confirmed the exact Chromium launch error (`Executable doesn't exist at ...\chromium_headless_shell-1243\...`).
   - `.github/workflows/ci.yml` ran `pnpm test` (which executes Playwright tests across `@sculra/worker`) without running `playwright install --with-deps chromium`.
2. **Run `#178` (`47117708936`, commit `a770752a`):**
   - Steps `1`–`11` passed (`Install Playwright Chromium` completed in `21s`).
   - `Run Vitest Checks` ran `5m 20s` and failed with exit code `1` on two tests in `worker/tests/execution_unit.test.ts`:
     - `WorkerDaemon honors SUPABASE_URL in production and rejects anon fallback or anon JWT substitution`
     - `JobExecutor honors SUPABASE_URL in production and rejects anon fallback or anon JWT substitution`
   - Failure message: `Node.js detected but native WebSocket not found.`
   - Verified locally on Node `v24.16.0` by deleting `globalThis.WebSocket` prior to `new WorkerDaemon()` in `production` mode: `createClient()` -> `new SupabaseClient()` -> `_initRealtimeClient()` -> `new RealtimeClient()` -> `RealtimeClient._initializeOptions()` -> `WebSocketFactory.getWebSocketConstructor()` threw the identical error.
3. **Run `#179` (`47132573218`, commit `a1b2402e`):**
   - **All verification steps through Step 12 (`Run Vitest Checks`, `4m 54s`) passed** after switching CI to `node-version: 24`.
   - Step 13 (`Build Packages`, `25s`, log line `53`) failed.
   - Local reproduction (`next build` with Clerk/Supabase env vars cleared) confirmed `@clerk/nextjs@6.39.6` disables keyless dev mode in production builds and throws `Error: @clerk/clerk-react: Missing publishableKey` while statically prerendering `/_not-found`, `/about`, and `/blog` inside `<ClerkProvider>` (`frontend/app/layout.tsx`). Passing a valid `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` resolved all `66` routes cleanly even with Supabase/analytics secrets omitted.

---

## 4. Playwright Installation Changes

In `.github/workflows/ci.yml`:
- Added `Setup Playwright browser cache` (`actions/cache@v4`, path `~/.cache/ms-playwright`, key `${{ runner.os }}-playwright-${{ hashFiles('pnpm-lock.yaml') }}`).
- Added `Install Playwright Chromium` running `pnpm --filter @sculra/worker exec playwright install --with-deps chromium` (Chromium only, matching `@sculra/worker` tests; zero tests use Firefox or WebKit).
- In `worker/tests/fixtures/app.ts`, added `server.closeAllConnections?.()` in `close()` and gave explicit Vitest timeouts to `worker/tests/accessibility_e2e.test.ts` (`afterAll`: `30000`), `worker/tests/campaign_e2e.test.ts` (`30000`), and `worker/tests/visual_e2e.test.ts` (`90000`).

---

## 5. Worker Supabase Configuration Audit & Hardening

### Findings on `a770752a` Baseline Entry (`0fce20b3`)
- `WorkerDaemon` (`worker/src/daemon.ts`) and `JobExecutor` (`worker/src/executor.ts`) duplicated inline Supabase client setup, ignored `process.env.SUPABASE_URL` (inspecting only `NEXT_PUBLIC_SUPABASE_URL`), and lacked an explicit guard blocking `NEXT_PUBLIC_SUPABASE_ANON_KEY` or non-`service_role` JWT substitution in `production`.
- `validateWorkerConfig()` (`worker/src/config.ts`) checked explicit key equality (`===`) with `NEXT_PUBLIC_SUPABASE_ANON_KEY` but did not inspect JWT `role` claims when `NEXT_PUBLIC_SUPABASE_ANON_KEY` was unset.

### Remediations Implemented (`worker/src/config.ts`, `daemon.ts`, `executor.ts`)
- Added `isAnonOrClientSupabaseKey(candidateKey, envAnonKey)` to reject both explicit `NEXT_PUBLIC_SUPABASE_ANON_KEY` matches and JWTs whose `role` claim is present and not `'service_role'`.
- Added `resolveWorkerSupabaseCredentials(options)` prioritizing `SUPABASE_URL` over `NEXT_PUBLIC_SUPABASE_URL`, trimming URLs/keys, allowing `NEXT_PUBLIC_SUPABASE_ANON_KEY` fallback only when `NODE_ENV !== 'production'`, and failing closed in `production`.
- Added `createConfiguredSupabaseClient(options)` enforcing production checks (`!creds.serviceRoleKey || creds.hasAnonSubstitution`, `!creds.supabaseUrl`, `creds.effectiveKey.length < 20`) **before** calling `createClient(...)`, and shared it across `WorkerDaemon` and `JobExecutor` while preserving injected `supabaseClient` overrides (`ProductionWorkerServer`).
- Added `validateWorkerConfig` JWT-role + `SUPABASE_URL` precedence regression coverage in `worker/tests/production_worker.test.ts`.
- Separated pure credential-resolution tests (`resolveWorkerSupabaseCredentials`, `isAnonOrClientSupabaseKey`), pre-Realtime anonymous-key rejection tests (verified with `globalThis.WebSocket` deleted), and real production `SupabaseClient` construction tests in `worker/tests/execution_unit.test.ts`.

---

## 6. Stale-Job Recovery RPC Contract Audit & Fix

### SQL Contract Verification
Inspected `public.fail_exhausted_stale_jobs()` in `supabase/migrations/20260910000000_execution_reliability.sql` (lines `279`–`318`) and `supabase/migrations/20261202000002_critical_worker_rpc_and_tenant_isolation_hardening.sql`:
- **PostgreSQL Return Type:** `RETURNS INT` (`integer`) — PostgREST returns a **scalar integer** (the count of exhausted `qa_campaigns` and `test_runs` where `attempt >= max_attempts`), **not** `{ recovered_count, failed_count }`.
- **Scope:** `fail_exhausted_stale_jobs()` fails only exhausted stale jobs (`attempt >= max_attempts`) and does **not** requeue recoverable stale jobs (`attempt < max_attempts`).

### Consumer & Test Updates
- Updated `JobRecoveryScanner.scanAndRecoverStaleJobs()` in `worker/src/execution/job-recovery.ts` to accept valid non-negative integer RPC responses (`result.failedCount += rpcData`), continue into the Step 2 SQL scan so recoverable stale jobs (`attempt < max_attempts`) are still requeued, and safely ignore/log `null`, negative numbers, non-integer/object responses, or RPC errors (falling back to the Step 2 SQL scan).
- Corrected the stale object-returning mock in `worker/tests/multi_worker_e2e.test.ts` to match the real PostgreSQL `RETURNS INT` behavior and support the Step 2 `.select()` scan.
- Added 7 unit test scenarios in `worker/tests/execution_unit.test.ts` covering scalar `0`, positive scalar integer alongside recoverable job requeuing, `null`, unexpected object shape, negative integer, and `42501` RPC error fallback.

---

## 7. Node.js & Supabase Realtime Compatibility Evaluation

### Runtime & Dependency Inspection (`pnpm-lock.yaml` & `node_modules`)
- **Zero** source files in `worker/src`, `frontend/`, or `scripts/` use Supabase Realtime channels (`.channel()`, `.subscribe()`, `removeChannel`, etc.); worker execution uses PostgREST (`from()`, `rpc()`) and Storage (`storage.from()`).
- Both `frontend/package.json` and `worker/package.json` specify `"@supabase/supabase-js": "^2.45.0"`, locked at **`2.112.4`** in `pnpm-lock.yaml` (along with `@supabase/realtime-js@2.112.4`, `@supabase/auth-js@2.112.4`, `@supabase/postgrest-js@2.112.4`, `@supabase/storage-js@2.112.4`, and `@supabase/functions-js@2.112.4`).
- Installed `@supabase/supabase-js@2.112.4` and `@supabase/realtime-js@2.112.4` declare `"engines": { "node": ">=22.0.0" }`, and `@supabase/supabase-js/README.md` documents that Node 20 reached EOL on April 30, 2026 and support was dropped in `2.110.0`.
- `openai@7.10.0` in `worker/package.json` also declares `"engines": { "node": ">=22.0.0" }`.
- Inspected MCR OCI manifest/config history for `mcr.microsoft.com/playwright:v1.63.0-noble` (the Stage 2 `runner` in `worker/Dockerfile` referenced by `railway.json`): Railway production **already** builds and runs on **`NODE_VERSION=24`**.

### Compatibility Options Evaluated
- **Option C (Disable Realtime on worker clients):** Not supported by `@supabase/supabase-js@2.112.4` / `@supabase/realtime-js@2.112.4`. `SupabaseClient` unconditionally calls `_initRealtimeClient()` -> `new RealtimeClient()` -> `WebSocketFactory.getWebSocketConstructor()`. No documented option exists to disable Realtime initialization.
- **Option B (`realtime.transport` with `ws`):** `RealtimeClientOptions.transport` is documented, but `ws` is not a dependency in `worker/package.json` or installed in `node_modules/.pnpm`, and adding `ws` solely to keep EOL Node 20 would leave `openai@7.10.0` / `@supabase/supabase-js@2.112.4` engine mismatches intact and leave non-mocked SSR paths (`frontend/lib/supabase.ts`) exposed on Node 20.
- **Option A (Selected — Upgrade CI & builder Node to Node 24):** Aligns `.github/workflows/ci.yml` (`node-version: 24`), `.github/workflows/daily-maintenance.yml` (`node-version: 24`), and `worker/Dockerfile` Stage 1 (`node:24-bookworm-slim`) with Railway's existing Stage 2 runtime (`NODE_VERSION=24`), local Node (`v24.16.0`), and native `WebSocket` support, with `package.json` `"engines": { "node": ">=22.0.0" }`.

---

## 8. Security & Validation Results

### Local Validation on Final Code/Test Commit (`a1b2402e838526f8cedae1bcec0f022f6d292495`, Node `v24.16.0`)
*(Note: commit `09641b65a6` modified only `.github/workflows/ci.yml` and did not alter any application, worker, or test code.)*

- **`pnpm --filter @sculra/worker test tests/execution_unit.test.ts`:** `31 passed (31)` (`10.83s`).
- **`pnpm test` (`pnpm -r run test`):**
  - `frontend`: `29 passed | 1 skipped (30)` test files; **`347 passed | 45 skipped (392)`** tests (`10.96s`). The `45` skipped tests in `pnpm test` are `frontend/tests/supabase_tenant_isolation.integration.test.ts` when run without local isolated Supabase env vars; all `45` execute and pass via `test:rls:isolated`.
  - `@sculra/worker`: `97 passed (97)` test files; **`840 passed | 1 skipped (841)`** tests (`600.34s`). The `1` skipped test is the live-key gate in `worker/tests/openai_provider_live_e2e.test.ts`.
- **`pnpm run test:rls:isolated -- --local` (PostgreSQL `17.6` at `127.0.0.1:54321`):** **`45 passed (45)`**, `0 failed`, `0 skipped` (`10.80s`).
- **`pnpm --filter frontend test tests/supabase_rls_preflight.test.ts`:** **`49 passed (49)`**, `0 failed`, `0 skipped` (`2.17s`).
- **`npx supabase migration list --local`:** `30/30` migrations synced (`20260826000000`–`20261202000002`).
- **`pnpm lint`:** Passed (`worker`: `Done`; `frontend`: `0` errors, `269` pre-existing warnings).
- **`pnpm typecheck`:** Passed (`frontend`: `Done`; `worker`: `Done`).
- **`pnpm build`:** Passed (`worker build`: `Done`; `frontend build`: `Done`, `66` routes generated).

### GitHub Actions & Vercel Verification (`09641b65a6d29e193de461717613449052e0f2e5`)
- **GitHub Actions Run `#180`:** <https://github.com/Armansinghjatpele/sculra/actions/runs/48986446786> — **`conclusion: success`** (all steps `1`–`13` and `22`–`27` completed `success`):
  - `Install Dependencies`: `success` (`14:37:13Z`–`14:37:16Z`)
  - `Run ESLint`: `success` (`14:37:16Z`–`14:37:29Z`)
  - `Run Type Check`: `success` (`14:37:29Z`–`14:37:38Z`)
  - `Setup Playwright browser cache` / `Install Playwright Chromium`: `success` (`14:37:38Z`–`14:37:55Z`)
  - `Run Vitest Checks`: **`success`** (`14:37:55Z`–`14:42:45Z`)
  - `Build Packages`: **`success`** (`14:42:45Z`–`14:43:05Z`), check-run notice confirmed: `"Verified NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is available to Build Packages (value hidden)."`
- **Vercel Deployment:** <https://vercel.com/varunfighter411-2976s-projects/sculra-frontend/64ej9DXxqJK7RV7eAjrCh2xm5jEp> — **`state: success`** (`Deployment has completed`).

---

## 9. Remaining Operational Notes & Recommendations

- **No Blocking Issues Remain:** CI, Vercel production builds, worker configuration fail-closed security, stale-job RPC alignment, and all `45` PostgreSQL `17.6` RLS isolation scenarios are green.
- **Optional Clean-Up:** Adding public repository variables `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` in GitHub Actions will silence the non-fatal `[Supabase Client Initialization]` stderr messages during CI static builds, though `next build` succeeds cleanly without them. Updating GitHub Actions `actions/*` (`v4`) and `pnpm/action-setup` (`v3`) to Node 24-native action majors is recommended separately to eliminate GitHub's Node 20 runner deprecation warning annotation.
