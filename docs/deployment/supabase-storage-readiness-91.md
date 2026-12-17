# Prompt 91 Phase D — Supabase Storage Production Readiness & Private `test-evidence` Design

**Date:** 2026-12-17  
**Baseline Commit:** `4895316668de6022f944b2ae745488d627bf1a8b` (`main`)  
**Local Catalog Verification (`supabase_db_sculra`):** `0` rows in `storage.buckets`; `0` rows in `pg_policies` where `schemaname = 'storage'`.

---

## 1. Current Evidence Storage Pipeline Audit (Verified Defects & Mismatches)

1. **Zero Provisioned Buckets or Storage Policies (`FAIL`):**
   - None of the 31 SQL migrations create any row in `storage.buckets` or any RLS policy on `storage.objects` / `storage.buckets`.
   - `supabase/config.toml` enables Storage (`file_size_limit = "50MB"`), and [docs/SUPABASE.md](../SUPABASE.md#L51-L60) describes 6 buckets (`screenshots`, `videos`, `reports`, `avatars`, `attachments`, `exports`), **none** of which exist in migrations or local PostgreSQL.
2. **Worker Storage Target & Public URL Assumption (`FAIL`):**
   - `SupabaseEvidenceStorage` ([worker/src/storage.ts](../../worker/src/storage.ts#L24-L74)) defaults `bucketName = 'screenshots'` (not `'test-evidence'`), uploads objects to `${testRunId}/${Date.now()}_${filename}` (missing `organization_id` and `project_id` path segments), and immediately calls `.getPublicUrl(storagePath)` (`lines 51-57`).
   - `JobExecutor` ([worker/src/executor.ts](../../worker/src/executor.ts#L135-L155)) writes `storage_path: upload.storagePath` and `message: upload.publicUrl` + `metadata.publicUrl` into `public.test_evidence`.
   - Using `.getPublicUrl()` only works on **public** buckets (allowing anyone with the predictable URL to fetch potentially sensitive target-app screenshots without auth/RLS) and fails on a **private** bucket unless signed URLs are minted per authorized session.
3. **Unbounded Base64 Database Fallback (`FAIL` — DB Bloat Risk):**
   - Whenever Storage upload fails (which happens 100% of the time today because `screenshots` bucket does not exist), `SupabaseEvidenceStorage` (`worker/src/storage.ts:66-72`) encodes the full PNG buffer as `data:${contentType};base64,${base64}`, returning `storagePath: inline://${storagePath}` and saving megabytes of base64 PNG strings directly into `public.test_evidence` (`message` + `metadata.publicUrl`). There is no payload size cap on the inline fallback.
4. **Frontend Direct Rendering Without Signed URLs (`FAIL` for Private Bucket):**
   - [frontend/app/(authenticated)/test-runs/[testRunId]/page.tsx](../../frontend/app/(authenticated)/test-runs/[testRunId]/page.tsx#L2094-L2107) renders `<img src={s.message} />` directly; repo-wide search found `0` calls to `createSignedUrl()` anywhere in `frontend/`.
5. **Privacy Policy Misrepresentation (`FAIL` — Legal/Compliance Gap):**
   - [frontend/app/privacy/page.tsx](../../frontend/app/privacy/page.tsx#L30) states: *"Static test outputs (such as browser screenshots and video screencasts) are stored in private Supabase Storage buckets, secured by RLS policies."* Currently that claim is false in practice because no private buckets or Storage RLS policies exist and screenshots degrade into inline PostgreSQL base64 strings.

---

## 2. Target Private Bucket & Storage RLS Architecture (Recommended Remediation Spec)

> **Audit Boundary Notice:** Per Prompt 91 safety constraints, this SQL specification was **NOT** applied to local or production databases. Schedule it as a reviewed forward-only migration in the pre-launch remediation milestone before opening to external users.

### 2.1 Private Bucket Specification (`test-evidence`)
- **Bucket ID & Name:** `test-evidence`
- **Public Access:** `false` (strictly private; `getPublicUrl()` prohibited)
- **Per-Object File Size Limit:** `10485760` bytes (`10 MiB` — prevents single-artifact abuse while comfortably covering full-page PNGs, JSON DOM snapshots, and small traces; increase only if Playwright trace ZIPs are enabled)
- **Allowed MIME Types:**
  - `image/png` (viewport/full-page screenshots)
  - `image/jpeg`, `image/webp` (optional compressed captures)
  - `application/json` (accessibility/network JSON artifacts if externalized)
  - `text/plain` (structured log extracts)

### 2.2 Required Tenant-Scoped Object Path Hierarchy
Replace un-scoped `${testRunId}/${ts}_${filename}` with a deterministic 4-segment hierarchy so Storage RLS policies can authorize objects in O(1) index lookups without relying on client-supplied path prefixes:

```text
org/<organization_uuid>/<project_uuid>/<test_run_uuid>/<timestamp>_<sanitized_filename>
personal/<project_uuid>/<test_run_uuid>/<timestamp>_<sanitized_filename>
```

- **Path Segment Rules:**
  - Segment 1 (`(storage.foldername(name))[1]`): strictly `'org'` or `'personal'`.
  - Segment 2: `organization_id` (UUID) for org projects, OR `project_id` (UUID) for personal projects.
  - Segment 3/4: `project_id` + `test_run_id` + timestamped sanitized basename (alphanumeric, `_`, `-`, `.`; reject `..` traversal).
  - Persist **only** the object key (`org/.../screenshot_1.png`) in `public.test_evidence.storage_path`; never persist stale signed URLs or raw `data:image/png;base64` blobs into `message`/`metadata`.

### 2.3 Proposed Forward-Only Storage Migration SQL (Review & Test Locally Before Pushing)

```sql
-- Create private test-evidence bucket (idempotent)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'test-evidence',
  'test-evidence',
  false,
  10485760, -- 10 MiB per object
  ARRAY['image/png', 'image/jpeg', 'image/webp', 'application/json', 'text/plain']
)
ON CONFLICT (id) DO UPDATE
SET
  public = false,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Ensure RLS is active on storage.objects (enabled by default in Supabase Storage)
-- Strictly scope READ to active org members or personal project owner matching path hierarchy
DROP POLICY IF EXISTS "Tenant members can view test-evidence objects" ON storage.objects;
CREATE POLICY "Tenant members can view test-evidence objects"
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'test-evidence'
    AND (
      (
        (storage.foldername(name))[1] = 'org'
        AND (storage.foldername(name))[2] ~* '^[0-9a-f-]{36}$'
        AND (storage.foldername(name))[3] ~* '^[0-9a-f-]{36}$'
        AND EXISTS (
          SELECT 1
          FROM public.projects p
          WHERE p.id = ((storage.foldername(name))[3])::uuid
            AND p.organization_id = ((storage.foldername(name))[2])::uuid
            AND public.is_org_member(p.organization_id)
        )
      )
      OR
      (
        (storage.foldername(name))[1] = 'personal'
        AND (storage.foldername(name))[2] ~* '^[0-9a-f-]{36}$'
        AND EXISTS (
          SELECT 1
          FROM public.projects p
          WHERE p.id = ((storage.foldername(name))[2])::uuid
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
  );

-- Restrict direct object writes/deletes exclusively to trusted backend service_role workers
DROP POLICY IF EXISTS "Service role can manage test-evidence objects" ON storage.objects;
CREATE POLICY "Service role can manage test-evidence objects"
  ON storage.objects
  FOR ALL
  TO service_role
  USING (
    bucket_id = 'test-evidence'
    AND (auth.jwt() ->> 'role') = 'service_role'
  )
  WITH CHECK (
    bucket_id = 'test-evidence'
    AND (auth.jwt() ->> 'role') = 'service_role'
  );
```

*(Note: Verify ownership/permissions on `storage.objects` in hosted Supabase SQL editor / CLI before running `DROP POLICY`/`CREATE POLICY`, as `storage.objects` is owned by `supabase_storage_admin` on managed Supabase; if CLI role lacks ownership, create Storage policies via Supabase Dashboard / Storage API or a dedicated Supabase-approved role setup.)*

---

## 3. Application Upload, Signed URL & Fallback Remediation Plan

1. **Worker Upload (`worker/src/storage.ts` & `executor.ts`):**
   - Switch default bucket from `'screenshots'` to `'test-evidence'`.
   - Pass `(organizationId, projectId, testRunId, filename)` into `uploadScreenshot()` so object keys conform to `org/<org_id>/<project_id>/<run_id>/...` or `personal/<project_id>/<run_id>/...`.
   - Remove `.getPublicUrl()`. Return `{ storagePath, bucket: 'test-evidence' }` and leave `public.test_evidence.message` free of raw data URLs (store a clean caption/status or `null`, not a megabyte base64 string).
   - **Bound/Remove Inline Base64 Fallback:** In `NODE_ENV === 'production'`, log an operational error / mark evidence upload failed rather than inserting unbounded `data:image/png;base64,...` blobs into PostgreSQL (or cap development-only fallback strictly, e.g., `<= 128 KB`).
2. **Signed URL Generation (`frontend/app/api/test-runs/[id]/route.ts` or dedicated evidence route):**
   - After `requireProjectPermission(req, run.projectId, PERMISSIONS.TESTS_READ)` succeeds, generate short-lived signed URLs (`supabase.storage.from('test-evidence').createSignedUrl(objectKey, 300)` — **300s TTL**) on the server for `test_evidence` rows whose `storage_path` points to `test-evidence`.
   - Prefer `getSupabaseUserClient(authContext.clerkToken)` if `storage.objects` `SELECT` policy authorizes the Clerk JWT directly, OR mint via server client strictly **after** `requireProjectPermission` + `test_evidence` project-ownership verification (`test_evidence.project_id === project.id`).
   - Update [test-runs/[testRunId]/page.tsx](../../frontend/app/(authenticated)/test-runs/[testRunId]/page.tsx#L2094-L2107) to read the short-lived `signedUrl` (with fallback support only during local dev if `inline://` test fixtures exist) and strip `data:image/*` rendering from untrusted inputs if not needed.
3. **Retention & Orphan Cleanup:**
   - Because PostgreSQL `ON DELETE CASCADE` on `projects` / `test_runs` deletes rows in `test_evidence` **without** removing underlying binaries in `storage.objects`, any future project/run/account deletion workflow **must** list and `.storage.from('test-evidence').remove(paths)` before deleting DB rows, plus schedule a retention TTL purge (e.g., `30` days Developer / `90` days Paid) matching `/privacy` disclosures.
