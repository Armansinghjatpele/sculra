# Prompt 94 — Isolated PostgreSQL 17.6 Verification & Database Security Closure

**Date:** 2026-12-19  
**Repository:** `https://github.com/Armansinghjatpele/sculra`  
**Starting Branch & HEAD:** `main` @ `8818e467ef0985f54ea859d6f6ca022f91a957d4`  
**Code Remediation Commit:** `93548bf4d164caa08d75a73bb9534d3ea194a77a` (followed by documentation commit on `main`)  
**Target Environment Safety:** Zero connections, reads, writes, or migrations executed against production Supabase (`vycrimzpywqyjhtvvuax`), Clerk Production, Vercel Production, Railway Production, or Stripe.

---

## 1. Environment Provenance

- **Engine & Image:** `PostgreSQL 17.6 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 15.2.0, 64-bit` (`public.ecr.aws/supabase/postgres:17.6.1.165`)
- **Docker Runtime:** `Docker Desktop 4.90.0` (Engine `29.7.2`, WSL2 `docker-desktop` distro `Running`)
- **Local Supabase API & PG Endpoints:** `http://127.0.0.1:54321` / `127.0.0.1:54322` (started cleanly against existing local Docker volumes without resetting)
- **Status Classifications Used:** `VERIFIED`, `FAILED`, `BLOCKED`, `NOT RUN`, `NOT APPLICABLE`

---

## 2. Migration Execution & Clean-Sequence Parity

| Item | Classification | Observed Evidence |
|---|---|---|
| Local migration `#32` (`20261217000000_launch_critical_storage_rate_limits_and_audit.sql`) | **VERIFIED** | Executed via `npx supabase migration up --local` against `postgres` (`31` -> `32`); recorded in `supabase_migrations.schema_migrations`. |
| Local migration `#33` (`20261219000000_atomic_concurrency_reservations_and_hardening.sql`) | **VERIFIED** | Executed cleanly via `npx supabase migration up --local`; created `private.execution_concurrency_reservations`, `FORCE ROW LEVEL SECURITY`, advisory-lock RPCs, and rate-limit cleanup ordering. |
| Local migration `#34` (`20261220000000_fix_test_evidence_storage_rls_name_qualification.sql`) | **VERIFIED** | Authored and applied cleanly to fix `storage.objects.name` shadowing defect discovered during `#32`/`#33` verification and bind `run_uuid`/`campaign_uuid` segments to `public.projects`. |
| Clean disposable DB sequence (`#01`–`#34`, `sculra_clean_verify`) | **VERIFIED** | Applied all `34` SQL files (`20260826000000`–`20261220000000`) sequentially with `psql -v ON_ERROR_STOP=1` (`public_tables = 56`, `public_policies = 142`, `private_force_rls = 3`, `test_evidence_public = f`); re-ran `#32`, `#33`, and `#34` idempotently cleanly; dropped `sculra_clean_verify` afterwards. |

---

## 3. Schema, Policy & Least-Privilege Verification

| Target / Catalog Check | Classification | Observed Catalog State |
|---|---|---|
| Bucket `storage.buckets` `'test-evidence'` | **VERIFIED** | `public = f`, `file_size_limit = 10485760` (`10 MiB`), `allowed_mime_types = {image/png,image/jpeg,image/webp,application/json,text/plain}`. |
| Policy `"Tenant members can view test-evidence objects"` | **VERIFIED** | Inspected `pg_get_expr(polqual, polrelid)` post-`#34`: all nested `storage.foldername(...)` references explicitly compile to `storage.foldername(objects.name)` (no `p.name` shadowing), checking folder depths `4`/`3`, UUIDs, `public.is_org_member`, personal owner `created_by`, and `test_runs` / `qa_campaigns` matching `p.id`. |
| Private schema tables (`api_rate_limits`, `account_deletion_audit_logs`, `execution_concurrency_reservations`) | **VERIFIED** | `relrowsecurity = true`, `relforcerowsecurity = true`, owner `postgres`, `relacl = {postgres=arwdDxtm/postgres,service_role=arwdDxtm/postgres}`; `service_role`-only `ALL` policy. |
| Security-definer RPCs (`consume_rate_limit`, `record_deletion_audit`, `acquire_execution_concurrency_slot`, `attach_concurrency_slot_resource`, `release_execution_concurrency_slot`) | **VERIFIED** | All `5` have `prosecdef = true`, `proconfig = {"search_path=public, private, pg_temp"}`, `proacl = {postgres=X/postgres,service_role=X/postgres}`, and internal `42501` JWT role guard. |
| `private` schema namespace ACL | **VERIFIED** | `private` ACL `{postgres=UC/postgres,authenticated=U/postgres,service_role=U/postgres}` (`USAGE` present for existing RLS helper functions `private.release_belongs_to_project_and_org` / `private.deployment_matches_project_and_org`; zero table/function privileges exposed on the 3 private operational tables). |

---

## 4. Storage RLS Positive & Negative Verification (Real PG 17.6 + Storage API)

Executed via Scenario 49 in `frontend/tests/supabase_tenant_isolation.integration.test.ts` and direct SQL `SET LOCAL ROLE authenticated` rollback test:

| Check | Classification | Result |
|---|---|---|
| 1. Org A member reads valid Org A evidence & mints signed URL | **VERIFIED** | `download()` error `null`; `createSignedUrl()` returns signed `/storage/v1/object/sign/test-evidence/...` URL. |
| 2. Org B member cannot read Org A evidence | **VERIFIED** | `download()` returns Storage error cleanly. |
| 3. Personal project owner C reads own valid evidence | **VERIFIED** | `download()` succeeds with matching `test_runs` row owned by C. |
| 4. Personal user D & Tenant B cannot read User C personal evidence | **VERIFIED** | Both return Storage error cleanly. |
| 5. Org member cannot read unrelated Org B or personal User C objects | **VERIFIED** | `tenantAMemberClient` rejected on both. |
| 6. Anonymous cannot read private evidence or use `/object/public/` URL | **VERIFIED** | `anon` download rejected; `fetch(getPublicUrl)` returns non-2xx. |
| 7–8. Authenticated users cannot directly INSERT, UPDATE, or DELETE objects | **VERIFIED** | `tenantAClient` `upload()`, `update()`, `remove()` return error / `0` removed; `adminClient` confirms object remains intact. |
| 9. Authorized `service_role` can upload, download, update, remove | **VERIFIED** | All `adminClient` operations succeed except blocked disallowed MIME types (`image/svg+xml` rejected). |
| 10–15. Invalid UUIDs, shallow depth (`=3` under `org`), deep nesting (`>=5`), traversal (`..` HTTP & SQL), `%5c` & SQL literal `\` | **VERIFIED** | Rejected across Storage API (`download` + `createSignedUrl`) and PG SQL (`SET LOCAL ROLE authenticated` returns strictly `1` valid row and `0` rows for `E'\\'`, `'..'`, and extra depth). |
| 16. Cross-tenant path (`orgA/projB/runB`) & invalid project/run mismatch (`orgA/projA/runB`) | **VERIFIED** | `download()` and `createSignedUrl()` both denied under `#34` `test_runs`/`qa_campaigns` run-project binding. |

---

## 5. Signed Evidence URLs & Persistence Integrity

| Check | Classification | Observed Evidence |
|---|---|---|
| Real Storage signed URL download (`200` + PNG bytes) | **VERIFIED** | Scenario 51 minted signed URL on `127.0.0.1:54321`, fetched HTTP `200`, verified `\x89PNG` magic header bytes. |
| Signed URL expiration & refresh flow | **VERIFIED** | Scenario 51 minted 1s TTL signed URL -> waited `1.5s` -> re-fetch failed (`ok === false`) -> fresh 300s URL returned `200` + valid PNG; Tenant B `createSignedUrl` rejected. |
| Project mismatch, run mismatch & missing evidence route checks | **VERIFIED** | `resolveEvidenceObjectKey()` & `GET /api/test-runs/[id]/evidence/[evidenceId]` return `403` on project/storage-path run mismatch (`runId` binding) and `404` when evidence missing (`phase_b_evidence_storage.test.ts`). |
| Evidence enumeration error safety (`getTestEvidence`) | **VERIFIED** | Verified DB query errors fail closed `500` rather than silently producing `COMPLETE` or `NONE` `evidenceSummary`. |
| Evidence upload/DB failures & upload cancellation separated from test status | **VERIFIED** | `worker/tests/phase_b_executor_persistence.test.ts`: upload failures, partial uploads, DB insert errors, and mid-loop cancellations update `evidenceStatus` (`FAILED`/`DEGRADED`) and record `'Evidence Persistence Degraded'` observation without altering functional test pass/fail verdict. |

---

## 6. Atomic Rate Limiting & Concurrency Reservation Verification

### Rate-Limit Fallback (`Phase F`)
- **Upstash Redis normal path:** **VERIFIED** (Scenario 51 & `phase_d_rate_limits.test.ts` -> returns `backend: 'upstash-redis'`). *(Simulated HTTP 200 Upstash response over `fetch`; no local Redis container used.)*
- **Transient Redis failure -> Real PostgreSQL `consume_rate_limit()` failover:** **VERIFIED** (Scenario 51 against `127.0.0.1:54321`: Redis HTTP rejection transparently switched to `backend: 'postgres-rpc'`, allowing requests 1–2 and rejecting request 3 at `limit = 2`).
- **Postgres failure / both Redis & PG unavailable in production:** **VERIFIED** (`phase_d_rate_limits.test.ts` & Scenario 51 -> throws `503 DURABLE_RATE_LIMITER_UNAVAILABLE`).
- **Production with `SCULRA_ALLOW_MEMORY_RATE_LIMIT=true`:** **VERIFIED** (still rejects with `503 DURABLE_RATE_LIMITER_UNAVAILABLE`; in-memory fallback impossible in `production`).
- **Non-production memory fallback:** **VERIFIED** (`MemoryRateLimiter` allowed in dev/test when durable stores unconfigured).
- **Rate-limit cleanup ordering (`ORDER BY expires_at ASC LIMIT 50`):** **VERIFIED** (PG SQL test inserted `60` expired rows; single `consume_rate_limit()` removed strictly the `50` oldest and kept `10` newest expired rows).
- **Cross-org / cross-project isolation:** **VERIFIED** (`sculra:rl:user:<userId>:<scope>` blocks multi-org / multi-project bursts in `phase_d_rate_limits.test.ts`).

### Concurrency Reservations (`Phase E`)
- **Unauthorized RPC rejection (`42501`):** **VERIFIED** (`anon` and `authenticated` denied across `acquire_execution_concurrency_slot`, `attach_concurrency_slot_resource`, `release_execution_concurrency_slot`, `consume_rate_limit`, and `record_deletion_audit`).
- **8-request burst competing for `limit = 3`:** **VERIFIED** in live PG Scenario 50 (strictly `3` acquired, `5` rejected).
- **5-way race competing for final open slot:** **VERIFIED** in live PG Scenario 50 (strictly `1` acquired, `4` rejected).
- **Attach resource + completed/cancelled run reaping + duplicate release safety:** **VERIFIED** in live PG Scenario 50 (`attach_concurrency_slot_resource` binds `testRunId`, cancelling run frees slot for next acquire, duplicate `release` succeeds without error).
- **Expired reservation TTL cleanup:** **VERIFIED** in live PG SQL test (expired `expires_at < now()` row automatically reaped so acquire succeeds at `limit = 1`).
- **Failed attachment & DB interruption during production acquisition:** **VERIFIED** (`phase_d_rate_limits.test.ts`: attach RPC failure absorbed cleanly with TTL fallback; DB error during `acquireExecutionConcurrencySlot` in prod fails closed `503 ConcurrencyLimiterUnavailableError`).

---

## 7. Complete Verification Matrix & Test Counts

| Check / Suite | Classification | Observed Results |
|---|---|---|
| `pnpm run test:rls:isolated -- --local` | **VERIFIED** | **`1/1` file passed, `51 / 51` live PG 17.6 scenarios passed, `0` failed, `0` skipped** (after final edits; DB left with `0` leftover objects/reservations). |
| `pnpm lint` | **VERIFIED** | `@sculra/worker`: `tsc --noEmit` (`0` errors); `frontend`: ESLint **`0` errors**, `271` pre-existing warnings (`0` new warnings). |
| `pnpm typecheck` | **VERIFIED** | `frontend` & `@sculra/worker` `tsc --noEmit` clean (`0` errors). |
| `pnpm --filter @sculra/worker test` (Run 1 — concurrent with 12 live Docker containers) | **FAILED (Host Contention Flakes)** | `99 passed | 3 failed` files (`discovery.test.ts`, `visual_integration.test.ts` hook timeouts `30s`/`10s`, `ai_qa_e2e.test.ts` `45s` timeout); isolated 3-file re-run passed `3/3` files (`10/10` tests). |
| `pnpm --filter @sculra/worker test` (Run 2 — after graceful `npx supabase stop` preserving volumes) | **VERIFIED** | **`102 / 102` files passed, `876` tests passed, `1` skipped** (`strategy_e2e` live OpenAI call skipped without `OPENAI_API_KEY`). |
| `pnpm --filter frontend test` | **VERIFIED** | **`39` passed, `1` skipped (`40` files); `411` unit/route tests passed, `51` skipped** (standalone PG integration file verified separately above via `test:rls:isolated -- --local`). |
| `pnpm build` | **VERIFIED** | `@sculra/worker` `tsc` & `frontend` Next.js 16.3.0 Turbopack (`66/66` static pages) built exit code `0`. |

---

## 8. Defects Discovered & Fixed in Prompt 94

1. **Critical Storage RLS Column Shadowing (`storage.foldername(p.name)`) — Fixed via Forward-Only Migration `#34` (`20261220000000`):** In `#32` and `#33`, unqualified `name` inside `EXISTS (SELECT 1 FROM public.projects p ...)` shadowed `storage.objects.name` with `public.projects.name` (the project display string), breaking all authenticated `test-evidence` Storage reads (`Object not found`). Qualified all references explicitly as `storage.objects.name` and added run/campaign ownership binding (`test_runs` / `qa_campaigns` matching `p.id` and `p.organization_id`) so mismatched project/run paths are denied.
2. **Run-ID Mismatch Check on Signed URL Helper & Route — Fixed in App Layer:** Added optional `runId` verification to `EvidenceProjectOwnership` / `resolveEvidenceObjectKey()` (`frontend/lib/storage/evidence.ts`), passed `runId` from `GET /api/test-runs/[id]` and `GET /api/test-runs/[id]/evidence/[evidenceId]`, and enforced explicit `403` when `evidence.testRunId !== testRunId`.
3. **Storage RLS Integration Test Fixture & `%5c` Assertion — Fixed in `supabase_tenant_isolation.integration.test.ts`:** Supplied required `trigger_type: 'manual'` on temporary `test_runs` fixtures in Scenarios 49–50 and separated raw URL normalization behavior (Node WHATWG `URL` normalizes raw `\` -> `/`) by testing both `%5c` at the Storage HTTP client and literal SQL `E'\\'` directly via `SET LOCAL ROLE authenticated`.

---

## 9. Remaining Unverified Behavior & Environment Limitations

- **Unverified / Blocked Outside Local Stack:** Production Supabase (`vycrimzpywqyjhtvvuax`) schema/migration parity (`#22`–`#34`) and live PITR backups, Clerk Production & `sculra.com` DNS cutover, live Railway worker deployment & `/ready`, live Sentry/PostHog/Upstash production credentials, and the 20-step Staging E2E walkthrough remain **NOT VERIFIED** pending operator cutover.
- **Environment Limitations:** Live `UpstashRedisRateLimiter` HTTP responses used a deterministic fetch stub because no local Redis instance runs in `supabase start` (while actual Redis outage -> Postgres `consume_rate_limit()` failover exercised real local PG 17.6); `strategy_e2e.test.ts` live OpenAI call skipped without `OPENAI_API_KEY`; `13` legacy lower-risk public tables noted in Prompt 85 remain without dedicated per-table RLS scenarios beyond catalog checks.

---

## 10. Launch Gate Status

- **Prompt 94 Decision:** **READY FOR STAGING VALIDATION**  
  Local PostgreSQL 17.6 security controls (migrations `#01`–`#34`, clean DB parity, private `test-evidence` Storage RLS, signed URL lifecycle, atomic advisory-locked concurrency reservations, and fail-closed distributed rate limiting) are empirically verified with `51/51` live integration scenarios passing and `0` regression failures. Controlled Beta and Unrestricted Public Launch remain blocked on production infrastructure cutover and 20-step Staging E2E execution ([sculra-launch-gate-91.md](../deployment/sculra-launch-gate-91.md)).
