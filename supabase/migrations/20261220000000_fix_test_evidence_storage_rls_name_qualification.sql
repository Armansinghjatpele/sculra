-- ==============================================================================
-- Migration: 20261220000000_fix_test_evidence_storage_rls_name_qualification.sql
-- Description: Prompt 94 Database Security Closure:
--   - Qualifies `storage.objects.name` explicitly inside `EXISTS (SELECT 1 FROM
--     public.projects p ...)` so unqualified `name` is never shadowed by `p.name`.
--   - Enforces run/campaign ownership binding for folder segments (`test_runs`
--     or `qa_campaigns` matching `p.id` and `p.organization_id`) so invalid
--     project/run combinations cannot bypass Storage RLS.
-- ==============================================================================

BEGIN;

DROP POLICY IF EXISTS "Tenant members can view test-evidence objects" ON storage.objects;
CREATE POLICY "Tenant members can view test-evidence objects"
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'test-evidence'
    AND storage.objects.name !~ '[\\]'
    AND storage.objects.name !~ '(^|/)\.\.(/|$)'
    AND (
      (
        array_length(storage.foldername(storage.objects.name), 1) = 4
        AND (storage.foldername(storage.objects.name))[1] = 'org'
        AND (storage.foldername(storage.objects.name))[2] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND (storage.foldername(storage.objects.name))[3] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND (storage.foldername(storage.objects.name))[4] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND EXISTS (
          SELECT 1
          FROM public.projects p
          WHERE p.id = ((storage.foldername(storage.objects.name))[3])::uuid
            AND p.organization_id = ((storage.foldername(storage.objects.name))[2])::uuid
            AND public.is_org_member(p.organization_id)
            AND (
              EXISTS (
                SELECT 1
                FROM public.test_runs tr
                WHERE tr.id = ((storage.foldername(storage.objects.name))[4])::uuid
                  AND tr.project_id = p.id
                  AND (tr.organization_id IS NOT DISTINCT FROM p.organization_id)
              )
              OR EXISTS (
                SELECT 1
                FROM public.qa_campaigns c
                WHERE c.id = ((storage.foldername(storage.objects.name))[4])::uuid
                  AND c.project_id = p.id
                  AND (c.organization_id IS NOT DISTINCT FROM p.organization_id)
              )
            )
        )
      )
      OR
      (
        array_length(storage.foldername(storage.objects.name), 1) = 3
        AND (storage.foldername(storage.objects.name))[1] = 'personal'
        AND (storage.foldername(storage.objects.name))[2] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND (storage.foldername(storage.objects.name))[3] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND EXISTS (
          SELECT 1
          FROM public.projects p
          WHERE p.id = ((storage.foldername(storage.objects.name))[2])::uuid
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
            AND (
              EXISTS (
                SELECT 1
                FROM public.test_runs tr
                WHERE tr.id = ((storage.foldername(storage.objects.name))[3])::uuid
                  AND tr.project_id = p.id
                  AND tr.organization_id IS NULL
              )
              OR EXISTS (
                SELECT 1
                FROM public.qa_campaigns c
                WHERE c.id = ((storage.foldername(storage.objects.name))[3])::uuid
                  AND c.project_id = p.id
                  AND c.organization_id IS NULL
              )
            )
        )
      )
    )
  );

COMMIT;
