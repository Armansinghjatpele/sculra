# Prompt 93 — Independent Security Review, Prompt 92 Hardening & Integration Verification

**Date:** 2026-12-19  
**Repository:** `https://github.com/Armansinghjatpele/sculra` (`main`)  
**Audited Baseline Commit:** `fb11f9c7b037eacec0c673c0e6d2ffb7a539bc4b` (Prompt 92 Complete; CI Run `50085490095` Green)  
**Target Safety Boundary:** Zero connections, reads, writes, or migrations applied to production Supabase (`vycrimzpywqyjhtvvuax`), Clerk Production, Vercel Production, Railway Production, or Stripe.

---

## 1. Executive Summary

An independent security review of Prompt 92's implementation confirmed baseline CI passing (`50085490095`) and uncovered concrete cryptographic, storage-persistence, distributed concurrency, AI-budget, and deletion-lifecycle hardening gaps. All code-level defects and regressions have been fixed and verified across unit, route, worker E2E, and Next.js build suites, alongside a new forward-only migration **#33** (`supabase/migrations/20261219000000_atomic_concurrency_reservations_and_hardening.sql`) and expanded isolated PostgreSQL integration coverage (Scenarios 49–50).

**Local PostgreSQL 17.6 Execution Blocker (Documented Honestly):** Applying migrations `#32`–`#33` and running the 50 live PostgreSQL integration scenarios against `http://127.0.0.1:54321` remained **BLOCKED** on this Windows host because Docker Desktop Linux Engine daemon pipe (`\\.\pipe\dockerDesktopLinuxEngine`) was unavailable (blocked by a lingering `com.docker.backend.exe` UI confirmation modal; no host processes were terminated per safety constraints). Consequently, unit/route/mocked verification and TypeScript/ESLint/Next.js builds ran completely after all edits, while live SQL execution of `#32`–`#33` requires running on an active local Docker/Supabase stack.

---

## 2. Phase-by-Phase Independent Audit Findings & Remediations

### Phase A — Vault Encryption Review & Key Derivation Alignment
- **Confirmed Defects Found:**
  1. `frontend/lib/credentials/crypto.ts`, `worker/src/credentials/crypto/key-manager.ts`, and `worker/src/config.ts` previously accepted arbitrary `>= 16`-character strings (compressing them via SHA-256) and failed to decode canonical 32-byte base64 strings directly into raw 32-byte AES-256 keys, risking frontend/worker key divergence or weak key acceptance.
  2. `SecretEncryptor` did not normalize mixed-case `keyVersion` (`trim().toLowerCase()`).
  3. `rotateCredentialRecordKey()` (`frontend/services/db.ts`) created `'PENDING'` rotation records before confirming availability of the source decryption key version.
- **Hardening Implemented:**
  - Updated `decodeVaultKeyMaterial()` (`frontend/lib/credentials/crypto.ts`), `decodeStrictVaultKeyMaterial()` (`worker/src/credentials/crypto/key-manager.ts`), and `validateWorkerVaultConfig()` (`worker/src/config.ts`) to accept strictly **64-character hex** OR **canonical 32-byte base64 / base64url** strings decoding to `Buffer.byteLength === 32` with round-trip canonical encoding validation.
  - Enforced normalized lowercase `keyVersion`, deterministic validation of `SCULRA_ACTIVE_KEY_VERSION`, and fail-fast startup rejection of ambiguous/weak key material.
  - Updated `rotateCredentialRecordKey()` (`frontend/services/db.ts`) to verify target decryption key presence cleanly prior to recording `'PENDING'` rotation metadata.
  - Added cross-compatible encryption/decryption and rotation tests in `worker/tests/phase_a_vault_hardening.test.ts` and `frontend/tests/phase_a_vault_hardening.test.ts`.

### Phase B — Storage Tenant Isolation & Evidence Persistence Integrity
- **Confirmed Defects Found:**
  1. Prompt 92 migration `#32` (`20261217000000`) used open-ended folder depth (`>= 4` / `>= 3`) without enforcing exact folder depth bounds (`= 4` / `= 3`) or rejecting backslash (`\`) separators inside Storage RLS.
  2. `JobExecutor.executeTestRun()` (`worker/src/executor.ts`) ignored `upload.uploaded === false` return status and `{ error }` results from `test_evidence.insert()`, had no cancellation check inside the screenshot upload loop, and returned only run test status without `evidenceStatus` distinction.
  3. `GET /api/test-runs/[id]` (`frontend/app/api/test-runs/[id]/route.ts`) did not compute an authoritative `evidenceSummary` distinguishing missing signed URLs from healthy screenshots.
- **Hardening Implemented:**
  - Migration **#33** replaces `"Tenant members can view test-evidence objects"` on `storage.objects` (`FOR SELECT TO authenticated`) with exact folder depth (`= 4` for `org/<org_uuid>/<project_uuid>/<run_uuid>/file`, `= 3` for `personal/<project_uuid>/<run_uuid>/file`), strict UUID regex validation, `name !~ '[\\]'`, and path traversal (`..`) rejection.
  - Updated `worker/src/executor.ts` to track `evidenceUploadSucceededCount`, `evidenceUploadFailedCount`, `evidenceDbFailedCount`, and mid-loop `cancellationToken?.isCancelled`, persist an `'observation'` record (`'Evidence Persistence Degraded'`) when persistence fails or degrades, and return `evidenceStatus: 'COMPLETE' | 'DEGRADED' | 'FAILED' | 'NONE'` independently of test pass/fail status.
  - Updated `frontend/app/api/test-runs/[id]/route.ts` to compute `evidenceSummary: { totalScreenshots, availableScreenshots, unavailableScreenshots, persistenceStatus }`.
  - Added `worker/tests/phase_b_executor_persistence.test.ts` (4 tests) and expanded `frontend/tests/phase_b_evidence_storage.test.ts` (5 tests).

### Phase C — Distributed Rate Limits & Atomic Concurrency Reservations
- **Confirmed Defects Found:**
  1. Setting `SCULRA_ALLOW_MEMORY_RATE_LIMIT === 'true'` could bypass fail-closed durable storage checks in `NODE_ENV=production`.
  2. Transient Upstash Redis failures did not transparently fail over to durable Postgres `consume_rate_limit()` when Postgres service credentials were configured.
  3. Execution concurrency checks (`test-runs`, `campaigns`, `campaigns/[id]/start`) used non-atomic count-then-create checks vulnerable to TOCTOU bursts, and `EXECUTION_CONCURRENCY_LIMITS` froze env variables at module import time.
  4. `POST /api/campaigns` acquired rate limits / concurrency slots before validating domain inputs (`normalizeCampaignDomains`), returning `429` before `400` validation errors.
  5. `consume_rate_limit()` SQL window cleanup lacked deterministic ordering before `LIMIT`.
- **Hardening Implemented:**
  - Migration **#33** creates `private.execution_concurrency_reservations` (`FORCE ROW LEVEL SECURITY`, `REVOKE ALL FROM PUBLIC, anon, authenticated`) backed by `pg_catalog.pg_advisory_xact_lock` and three `service_role`-only (`42501`-guarded) RPCs: `acquire_execution_concurrency_slot()`, `attach_concurrency_slot_resource()`, and `release_execution_concurrency_slot()`. Also adds deterministic `ORDER BY rl.expires_at ASC LIMIT 50` expired window pruning in `public.consume_rate_limit()`.
  - Updated `frontend/lib/rate-limit/index.ts` so `isProductionEnvironment()` strictly prevents memory fallback regardless of `SCULRA_ALLOW_MEMORY_RATE_LIMIT`, and Upstash errors fail over cleanly to `PostgresRpcRateLimiter`.
  - Updated `frontend/lib/execution/budgets.ts`, `frontend/app/api/test-runs/route.ts`, `frontend/app/api/campaigns/route.ts`, and `frontend/app/api/campaigns/[id]/start/route.ts` to use dynamic `getExecutionConcurrencyLimits()`, atomic slot acquire/attach/release rollback on create errors, and pre-quota domain schema validation (`POST /api/campaigns`).
  - Expanded `frontend/tests/phase_d_rate_limits.test.ts` (6 tests) proving concurrent TOCTOU prevention, rollback slot release, Redis->Postgres failover, and impossible memory fallback in production.

### Phase D — AI Budgets, Retry Token Accounting & Parallel Screenshot Caps
- **Confirmed Defects Found:**
  1. `JobExecutor`, `BrowserRunner` (`AIQAOrchestrator`), and `OpenAIQAProvider` created separate `AIQABudgetTracker` instances rather than enforcing a single shared per-run cap across planning, release analysis, and historical interpretation.
  2. `OpenAIQAProvider.generatePlan()` retry paths (`429`, `5xx`, timeout) and responses omitting `usage` bypassed token/spend accounting; furthermore, `MODEL_PRICING_PER_1K` silently applied fallback pricing to unallowlisted model strings instead of failing fast.
  3. `BrowserRunner` and `CampaignStateManager.mergeScreenshots()` pushed unbounded screenshot buffers before upload slicing.
- **Hardening Implemented:**
  - Updated `worker/src/ai-qa/budget.ts` & `worker/src/ai-qa/types.ts` with `SUPPORTED_AI_MODELS`, `resolveSupportedAIModelKey()`, `assertSupportedAIModel()`, `estimateTokensFromText()`, `recordEstimatedAttemptUsage()`, `isEstimatedSpend: true`, and explicit local guardrail disclaimers.
  - Updated `worker/src/ai-qa/openai-provider.ts` across all 4 OpenAI call sites (`generatePlan`, `analyzeRelease`, `analyzeTestStrategy`, `analyzeProductUnderstanding`) to fail fast on unallowlisted models, deduct estimated prompt tokens before retries, and charge estimated tokens if `response.usage` is absent.
  - Wired ONE shared `runAiBudgetTracker` from `JobExecutor.executeTestRun()` through `BrowserRunner` -> `AIQAOrchestrator` (deduplicating mock vs provider call counting and syncing `finalState.remainingBudget` on `BUDGET_EXHAUSTED`) -> `createAIQAProvider()` -> `ReleaseAnalyzer` -> `HistoricalAnalyzer`.
  - Enforced `SCULRA_MAX_SCREENSHOTS_PER_RUN` eagerly in `pushBoundedScreenshot()` (`worker/src/runner.ts`) and `CampaignStateManager.mergeScreenshots()` (`worker/src/campaign/state.ts`).
  - Expanded `worker/tests/phase_d_ai_budgets.test.ts` (7 tests) verifying retry token accounting, shared multi-stage tracking, unsupported model/provider rejection, `BUDGET_EXHAUSTED` orchestrator state sync, and parallel screenshot buffer limits.

### Phase E — Deletion Lifecycle Partial-Failure & Audit Metadata Safety
- **Confirmed Defects Found:**
  1. `purgeProjectStorageObjects()` and `executeAccountDeletion()` ignored DB errors returned from `test_evidence` enumeration and `notifications` deletion.
  2. Retry recovery after transient Clerk upstream failures or partial personal-project purge lacked explicit error-code hygiene and concurrent delete idempotency (`PROJECT_ALREADY_DELETED` `404`), and `recordDeletionAuditSafe()` passed raw `metadata` without PII filtering.
- **Hardening Implemented:**
  - Updated `frontend/lib/lifecycle/deletion.ts` to add `sanitizeAuditMetadata()` (numeric counts, booleans, and uppercase code enums only — blocking emails/URLs/tokens/freeform PII), check DB errors on `test_evidence` enumeration and `notifications` delete, preserve retry idempotency cleanly before upstream Clerk deletion, and return `PROJECT_ALREADY_DELETED` (`404`) when concurrent delete already removed the row.
  - Expanded `frontend/tests/phase_e_lifecycle.test.ts` (7 tests) covering Clerk API transient error retry, partial personal project purge retry, concurrent `404` race handling, and PII exclusion in audit RPC calls.

### Integration Suite Expansion
- Added Scenarios **49** & **50** in `frontend/tests/supabase_tenant_isolation.integration.test.ts` (`50` total live PostgreSQL scenarios) testing private `test-evidence` Storage bucket RLS (Org A, Org B, Personal C, Personal D, `anon` denial, direct `authenticated` write/delete denial, traversal/depth denial) and `service_role`-only enforcement + advisory-lock concurrency semantics on `consume_rate_limit`, `acquire_execution_concurrency_slot`, `release_execution_concurrency_slot`, and `record_deletion_audit`.

---

## 3. Complete Verification Matrix (Post-Final-Edit Execution)

| Check / Command | Status | Exact Observed Counts & Scope |
|---|---|---|
| `pnpm lint` | **PASS** | `@sculra/worker`: `tsc --noEmit` done (`0` errors); `frontend`: ESLint **`0` errors**, `271` pre-existing warnings |
| `pnpm typecheck` | **PASS** | Both `frontend` & `@sculra/worker` `tsc --noEmit` clean (`0` errors) |
| `pnpm --filter @sculra/worker test` | **PASS** | **`102 / 102` files passed**, **`876` tests passed**, `1` skipped (`strategy_e2e` live OpenAI call skipped without `OPENAI_API_KEY`) |
| `pnpm --filter frontend test` | **PASS (Units) / SKIPPED (PG Live)** | **`39` passed, `1` skipped (`40` files)**; **`410` unit/route tests passed**, **`50` PG live scenarios skipped** (`supabase_tenant_isolation.integration.test.ts`) |
| `pnpm build` | **PASS** | `worker` `tsc` Done; `frontend` Next.js 16.3.0 Turbopack compiled & prerendered `66/66` static pages clean |
| `docker info` / `supabase migration up --local` / `test:rls:isolated -- --local` | **BLOCKED (Host Docker)** | Local `dockerDesktopLinuxEngine` pipe unavailable on Windows host due to un-dismissed lingering `com.docker.backend.exe` confirmation modal (`pid` termination prohibited without authorization) |
| CI Workflow Run (`50085490095`, `ci.yml` baseline) | **PASS** | `Verify & Build` succeeded on baseline `fb11f9c7b037eacec0c673c0e6d2ffb7a539bc4b` |
| Scheduled Run (`50264178501`, `daily-maintenance.yml` on `fb11f9c7`) | **FAIL (Investigated)** | Step 9 (`Execute Daily Maintenance`) exited `1` (`2026-12-18T09:14:08Z`). Raw runner stderr requires GitHub Actions auth (`gh` CLI absent), while workflow inspection confirmed `.github/workflows/daily-maintenance.yml` ran `daily-maintenance.ts` (`pnpm test` with Playwright E2E) without `Install Playwright Chromium`. Added Playwright cache & Chromium install to `daily-maintenance.yml`. |

---

## 4. Residual Infrastructure Actions Before Customer Access

1. Start Docker Desktop cleanly on a clean local or CI Linux PostgreSQL 17.6 host, apply `#32` (`20261217000000`) + `#33` (`20261219000000`), and execute `pnpm run test:rls:isolated -- --local` across all **50 scenarios**.
2. Execute the Prompt 91 production cutover sequence (`docs/deployment/sculra-launch-gate-91.md`): Clerk Production (`sculra.com`), Supabase `vycrimzpywqyjhtvvuax` verified forward migrations (`#22`–`#33`) after PITR check, Railway worker deploy + `/ready` verification, identical 32-byte `SCULRA_VAULT_ENCRYPTION_KEY` across Vercel & Railway, Sentry/PostHog/Upstash keys, and full 20-step Staging E2E validation.
