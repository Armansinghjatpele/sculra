-- ==============================================================================
-- Migration: 20261202000001_rls_rpc_and_related_table_hardening.sql
-- Description: Forward-only security remediation for Prompt 83A findings:
--   - P83A-FIND-01: Move release_belongs_to_project_and_org into non-exposed
--                   `private` schema, add internal caller authorization, and
--                   revoke PUBLIC/anon schema & function privileges.
--   - P83A-FIND-02: Enforce project/organization alignment, personal NULL-org
--                   semantics, symmetric UPDATE WITH CHECK, and linked FK
--                   alignment on project_environments, project_sources,
--                   fix_remediations, and qa_campaigns.
--   - P83A-FIND-03: Backward-compatible cross-tenant deployment_id alignment
--                   check on post_release_verifications.
--   - P83A-FIND-04: Align deployments SELECT, test_runs SELECT, and
--                   release_scores test_run_id organization checks.
--   - P83A-FIND-05: Scope service-role policies TO service_role and revoke
--                   unnecessary TRUNCATE/TRIGGER/REFERENCES/anon privileges.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. P83A-FIND-01: Dedicated non-exposed `private` schema & authorized helpers
-- ------------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS private;

REVOKE ALL ON SCHEMA private FROM PUBLIC;
REVOKE ALL ON SCHEMA private FROM anon;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

-- Non-recursive helper for public.releases(previous_release_id) self-reference.
-- Moves out of PostgREST-exposed `public` schema AND validates caller access.
CREATE OR REPLACE FUNCTION private.release_belongs_to_project_and_org(
  target_release_id uuid,
  target_project_id uuid,
  target_org_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT (
    (
      (auth.jwt() ->> 'role') = 'service_role'
      OR (
        target_org_id IS NOT NULL
        AND public.is_org_member(target_org_id)
        AND EXISTS (
          SELECT 1
          FROM public.projects p
          WHERE p.id = target_project_id
            AND p.organization_id = target_org_id
        )
      )
      OR (
        target_org_id IS NULL
        AND EXISTS (
          SELECT 1
          FROM public.projects p
          WHERE p.id = target_project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1
      FROM public.releases r
      WHERE r.id = target_release_id
        AND r.project_id = target_project_id
        AND r.organization_id IS NOT DISTINCT FROM target_org_id
    )
  );
$$;

REVOKE ALL ON FUNCTION private.release_belongs_to_project_and_org(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.release_belongs_to_project_and_org(uuid, uuid, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION private.release_belongs_to_project_and_org(uuid, uuid, uuid) TO authenticated, service_role;

-- Update public.releases policies to invoke private.release_belongs_to_project_and_org
DROP POLICY IF EXISTS "Authorized users can insert releases" ON public.releases;
CREATE POLICY "Authorized users can insert releases" ON public.releases
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = releases.project_id
            AND p.organization_id = releases.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = releases.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.project_environments pe
      WHERE pe.id = releases.environment_id
        AND pe.project_id = releases.project_id
        AND pe.organization_id IS NOT DISTINCT FROM releases.organization_id
    )
    AND (
      deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments dep
        WHERE dep.id = releases.deployment_id
          AND dep.project_id = releases.project_id
          AND dep.organization_id IS NOT DISTINCT FROM releases.organization_id
      )
    )
    AND (
      source_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_sources ps
        WHERE ps.id = releases.source_id
          AND ps.project_id = releases.project_id
          AND ps.organization_id IS NOT DISTINCT FROM releases.organization_id
      )
    )
    AND (
      previous_release_id IS NULL
      OR private.release_belongs_to_project_and_org(
        releases.previous_release_id,
        releases.project_id,
        releases.organization_id
      )
    )
  );

DROP POLICY IF EXISTS "Authorized users can update releases" ON public.releases;
CREATE POLICY "Authorized users can update releases" ON public.releases
  FOR UPDATE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = releases.project_id
          AND p.organization_id = releases.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = releases.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  )
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = releases.project_id
            AND p.organization_id = releases.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = releases.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.project_environments pe
      WHERE pe.id = releases.environment_id
        AND pe.project_id = releases.project_id
        AND pe.organization_id IS NOT DISTINCT FROM releases.organization_id
    )
    AND (
      deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments dep
        WHERE dep.id = releases.deployment_id
          AND dep.project_id = releases.project_id
          AND dep.organization_id IS NOT DISTINCT FROM releases.organization_id
      )
    )
    AND (
      source_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_sources ps
        WHERE ps.id = releases.source_id
          AND ps.project_id = releases.project_id
          AND ps.organization_id IS NOT DISTINCT FROM releases.organization_id
      )
    )
    AND (
      previous_release_id IS NULL
      OR private.release_belongs_to_project_and_org(
        releases.previous_release_id,
        releases.project_id,
        releases.organization_id
      )
    )
  );

-- Remove the old PostgREST-exposed helper in `public`
DROP FUNCTION IF EXISTS public.release_belongs_to_project_and_org(uuid, uuid, uuid);

-- ------------------------------------------------------------------------------
-- 2. P83A-FIND-02: Harden public.project_environments
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view environments in their workspace" ON public.project_environments;
DROP POLICY IF EXISTS "Authorized users can insert environments" ON public.project_environments;
DROP POLICY IF EXISTS "Authorized users can update environments" ON public.project_environments;
DROP POLICY IF EXISTS "Owners and admins can delete environments" ON public.project_environments;

CREATE POLICY "Users can view environments in their workspace" ON public.project_environments
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_environments.project_id
          AND p.organization_id = project_environments.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_environments.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Authorized users can insert environments" ON public.project_environments
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = project_environments.project_id
            AND p.organization_id = project_environments.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = project_environments.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      source_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_sources ps
        WHERE ps.id = project_environments.source_id
          AND ps.project_id = project_environments.project_id
          AND ps.organization_id IS NOT DISTINCT FROM project_environments.organization_id
      )
    )
    AND (
      credential_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.credential_records cr
        WHERE cr.id = project_environments.credential_id
          AND cr.organization_id IS NOT NULL
          AND cr.organization_id = project_environments.organization_id
          AND (cr.project_id IS NULL OR cr.project_id = project_environments.project_id)
      )
    )
  );

CREATE POLICY "Authorized users can update environments" ON public.project_environments
  FOR UPDATE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_environments.project_id
          AND p.organization_id = project_environments.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_environments.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  )
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = project_environments.project_id
            AND p.organization_id = project_environments.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = project_environments.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      source_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_sources ps
        WHERE ps.id = project_environments.source_id
          AND ps.project_id = project_environments.project_id
          AND ps.organization_id IS NOT DISTINCT FROM project_environments.organization_id
      )
    )
    AND (
      credential_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.credential_records cr
        WHERE cr.id = project_environments.credential_id
          AND cr.organization_id IS NOT NULL
          AND cr.organization_id = project_environments.organization_id
          AND (cr.project_id IS NULL OR cr.project_id = project_environments.project_id)
      )
    )
  );

CREATE POLICY "Owners and admins can delete environments" ON public.project_environments
  FOR DELETE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_owner_or_admin(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_environments.project_id
          AND p.organization_id = project_environments.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_environments.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

-- ------------------------------------------------------------------------------
-- 3. P83A-FIND-02 & FIND-05: Harden public.project_sources
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Project sources read by org members or owners" ON public.project_sources;
DROP POLICY IF EXISTS "Project sources insert by org members or owners" ON public.project_sources;
DROP POLICY IF EXISTS "Project sources update by org members or owners" ON public.project_sources;
DROP POLICY IF EXISTS "Project sources delete by org members or owners" ON public.project_sources;
DROP POLICY IF EXISTS "Project sources service role full access" ON public.project_sources;

CREATE POLICY "Project sources read by org members or owners" ON public.project_sources
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_sources.project_id
          AND p.organization_id = project_sources.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_sources.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Project sources insert by org members or owners" ON public.project_sources
  FOR INSERT TO public
  WITH CHECK (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_sources.project_id
          AND p.organization_id = project_sources.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_sources.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Project sources update by org members or owners" ON public.project_sources
  FOR UPDATE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_sources.project_id
          AND p.organization_id = project_sources.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_sources.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  )
  WITH CHECK (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_sources.project_id
          AND p.organization_id = project_sources.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_sources.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Project sources delete by org members or owners" ON public.project_sources
  FOR DELETE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_sources.project_id
          AND p.organization_id = project_sources.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = project_sources.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Project sources service role full access" ON public.project_sources
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

-- ------------------------------------------------------------------------------
-- 4. P83A-FIND-02 & FIND-05: Harden public.qa_campaigns
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Campaigns read by organization members or owners" ON public.qa_campaigns;
DROP POLICY IF EXISTS "Campaigns insert by organization members or owners" ON public.qa_campaigns;
DROP POLICY IF EXISTS "Campaigns update by organization members or owners" ON public.qa_campaigns;
DROP POLICY IF EXISTS "Service role full access on qa_campaigns" ON public.qa_campaigns;

CREATE POLICY "Campaigns read by organization members or owners" ON public.qa_campaigns
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = qa_campaigns.project_id
          AND p.organization_id = qa_campaigns.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = qa_campaigns.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Campaigns insert by organization members or owners" ON public.qa_campaigns
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = qa_campaigns.project_id
            AND p.organization_id = qa_campaigns.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = qa_campaigns.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      test_run_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.test_runs tr
        WHERE tr.id = qa_campaigns.test_run_id
          AND tr.project_id = qa_campaigns.project_id
          AND tr.organization_id IS NOT DISTINCT FROM qa_campaigns.organization_id
      )
    )
  );

CREATE POLICY "Campaigns update by organization members or owners" ON public.qa_campaigns
  FOR UPDATE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = qa_campaigns.project_id
          AND p.organization_id = qa_campaigns.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = qa_campaigns.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  )
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = qa_campaigns.project_id
            AND p.organization_id = qa_campaigns.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = qa_campaigns.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      test_run_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.test_runs tr
        WHERE tr.id = qa_campaigns.test_run_id
          AND tr.project_id = qa_campaigns.project_id
          AND tr.organization_id IS NOT DISTINCT FROM qa_campaigns.organization_id
      )
    )
  );

CREATE POLICY "Service role full access on qa_campaigns" ON public.qa_campaigns
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

-- ------------------------------------------------------------------------------
-- 5. P83A-FIND-02 & FIND-05: Harden public.fix_remediations
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Fix remediations read by org members or owners" ON public.fix_remediations;
DROP POLICY IF EXISTS "Fix remediations insert by org members or owners" ON public.fix_remediations;
DROP POLICY IF EXISTS "Fix remediations update by org members or owners" ON public.fix_remediations;
DROP POLICY IF EXISTS "Fix remediations service role full access" ON public.fix_remediations;

CREATE POLICY "Fix remediations read by org members or owners" ON public.fix_remediations
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = fix_remediations.project_id
          AND p.organization_id = fix_remediations.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = fix_remediations.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Fix remediations insert by org members or owners" ON public.fix_remediations
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = fix_remediations.project_id
            AND p.organization_id = fix_remediations.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = fix_remediations.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.issues iss
      WHERE iss.id = fix_remediations.issue_id
        AND iss.project_id = fix_remediations.project_id
        AND iss.organization_id IS NOT DISTINCT FROM fix_remediations.organization_id
    )
    AND (
      test_run_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.test_runs tr
        WHERE tr.id = fix_remediations.test_run_id
          AND tr.project_id = fix_remediations.project_id
          AND tr.organization_id IS NOT DISTINCT FROM fix_remediations.organization_id
      )
    )
    AND (
      campaign_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.qa_campaigns qc
        WHERE qc.id = fix_remediations.campaign_id
          AND qc.project_id = fix_remediations.project_id
          AND qc.organization_id IS NOT DISTINCT FROM fix_remediations.organization_id
      )
    )
    AND (
      diagnosis_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.issue_remediation_analyses ira
        WHERE ira.id = fix_remediations.diagnosis_id
          AND ira.project_id = fix_remediations.project_id
          AND ira.organization_id IS NOT DISTINCT FROM fix_remediations.organization_id
      )
    )
  );

CREATE POLICY "Fix remediations update by org members or owners" ON public.fix_remediations
  FOR UPDATE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = fix_remediations.project_id
          AND p.organization_id = fix_remediations.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = fix_remediations.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  )
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = fix_remediations.project_id
            AND p.organization_id = fix_remediations.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = fix_remediations.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.issues iss
      WHERE iss.id = fix_remediations.issue_id
        AND iss.project_id = fix_remediations.project_id
        AND iss.organization_id IS NOT DISTINCT FROM fix_remediations.organization_id
    )
    AND (
      test_run_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.test_runs tr
        WHERE tr.id = fix_remediations.test_run_id
          AND tr.project_id = fix_remediations.project_id
          AND tr.organization_id IS NOT DISTINCT FROM fix_remediations.organization_id
      )
    )
    AND (
      campaign_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.qa_campaigns qc
        WHERE qc.id = fix_remediations.campaign_id
          AND qc.project_id = fix_remediations.project_id
          AND qc.organization_id IS NOT DISTINCT FROM fix_remediations.organization_id
      )
    )
    AND (
      diagnosis_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.issue_remediation_analyses ira
        WHERE ira.id = fix_remediations.diagnosis_id
          AND ira.project_id = fix_remediations.project_id
          AND ira.organization_id IS NOT DISTINCT FROM fix_remediations.organization_id
      )
    )
  );

CREATE POLICY "Fix remediations service role full access" ON public.fix_remediations
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

-- ------------------------------------------------------------------------------
-- 6. P83A-FIND-03: post_release_verifications.deployment_id integrity check
-- ------------------------------------------------------------------------------
-- Backward-compatible helper: allows non-UUID external deployment identifiers
-- (e.g. 'dep_a_1'), and when a UUID string matches a row in public.deployments,
-- strictly requires matching project_id and organization_id.
CREATE OR REPLACE FUNCTION private.deployment_matches_project_and_org(
  target_deployment_id text,
  target_project_id uuid,
  target_org_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT (
    (
      (auth.jwt() ->> 'role') = 'service_role'
      OR (
        target_org_id IS NOT NULL
        AND public.is_org_member(target_org_id)
        AND EXISTS (
          SELECT 1
          FROM public.projects p
          WHERE p.id = target_project_id
            AND p.organization_id = target_org_id
        )
      )
    )
    AND (
      target_deployment_id IS NOT NULL
      AND (
        target_deployment_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        OR NOT EXISTS (
          SELECT 1
          FROM public.deployments dep
          WHERE dep.id = target_deployment_id::uuid
            AND (
              dep.project_id IS DISTINCT FROM target_project_id
              OR dep.organization_id IS DISTINCT FROM target_org_id
            )
        )
      )
    )
  );
$$;

REVOKE ALL ON FUNCTION private.deployment_matches_project_and_org(text, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.deployment_matches_project_and_org(text, uuid, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION private.deployment_matches_project_and_org(text, uuid, uuid) TO authenticated, service_role;

DROP POLICY IF EXISTS "Members can insert post release verifications" ON public.post_release_verifications;
CREATE POLICY "Members can insert post release verifications" ON public.post_release_verifications
  FOR INSERT TO public
  WITH CHECK (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = post_release_verifications.project_id
        AND p.organization_id = post_release_verifications.organization_id
    )
    AND (
      campaign_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.qa_campaigns qc
        WHERE qc.id = post_release_verifications.campaign_id
          AND qc.project_id = post_release_verifications.project_id
          AND qc.organization_id = post_release_verifications.organization_id
      )
    )
    AND private.deployment_matches_project_and_org(
      post_release_verifications.deployment_id,
      post_release_verifications.project_id,
      post_release_verifications.organization_id
    )
  );

DROP POLICY IF EXISTS "Members can update post release verifications" ON public.post_release_verifications;
CREATE POLICY "Members can update post release verifications" ON public.post_release_verifications
  FOR UPDATE TO public
  USING (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = post_release_verifications.project_id
        AND p.organization_id = post_release_verifications.organization_id
    )
  )
  WITH CHECK (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = post_release_verifications.project_id
        AND p.organization_id = post_release_verifications.organization_id
    )
    AND (
      campaign_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.qa_campaigns qc
        WHERE qc.id = post_release_verifications.campaign_id
          AND qc.project_id = post_release_verifications.project_id
          AND qc.organization_id = post_release_verifications.organization_id
      )
    )
    AND private.deployment_matches_project_and_org(
      post_release_verifications.deployment_id,
      post_release_verifications.project_id,
      post_release_verifications.organization_id
    )
  );

-- ------------------------------------------------------------------------------
-- 7. P83A-FIND-04: deployments SELECT, test_runs SELECT, release_scores SELECT
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view deployments in their workspace" ON public.deployments;
CREATE POLICY "Users can view deployments in their workspace" ON public.deployments
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = deployments.project_id
          AND p.organization_id = deployments.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = deployments.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

DROP POLICY IF EXISTS "Members can view test runs" ON public.test_runs;
CREATE POLICY "Members can view test runs" ON public.test_runs
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = test_runs.project_id
          AND p.organization_id = test_runs.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND (created_by = (auth.jwt() ->> 'sub'))
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = test_runs.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

DROP POLICY IF EXISTS "Members can view scores" ON public.release_scores;
CREATE POLICY "Members can view scores" ON public.release_scores
  FOR SELECT TO public
  USING (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = release_scores.project_id
            AND p.organization_id = release_scores.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = release_scores.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.test_runs tr
      WHERE tr.id = release_scores.test_run_id
        AND tr.project_id = release_scores.project_id
        AND tr.organization_id IS NOT DISTINCT FROM release_scores.organization_id
    )
  );

-- ------------------------------------------------------------------------------
-- 8. P83A-FIND-05: Remaining service-role policy scoping & privilege tightening
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Service role only access for credential secrets" ON public.credential_secrets;
CREATE POLICY "Service role only access for credential secrets" ON public.credential_secrets
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role can manage credential rotations" ON public.credential_rotations;
CREATE POLICY "Service role can manage credential rotations" ON public.credential_rotations
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Human approvals service role full access" ON public.human_approvals;
CREATE POLICY "Human approvals service role full access" ON public.human_approvals
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

-- Revoke dangerous/unnecessary DDL & bulk table privileges from client roles
REVOKE TRUNCATE, TRIGGER, REFERENCES ON TABLE
  public.credential_records,
  public.credential_secrets,
  public.credential_rotations,
  public.credential_access_logs,
  public.human_approvals,
  public.release_gate_approvals,
  public.release_impacts,
  public.release_gate_decisions,
  public.releases,
  public.release_checks,
  public.release_decisions,
  public.post_release_verifications,
  public.release_scores,
  public.project_environments,
  public.project_sources,
  public.fix_remediations,
  public.qa_campaigns,
  public.deployments,
  public.test_runs
FROM PUBLIC, anon, authenticated;

-- Revoke unauthenticated write privileges on append-only / backend-only tables
REVOKE INSERT, UPDATE, DELETE ON TABLE
  public.credential_secrets,
  public.credential_rotations,
  public.credential_access_logs,
  public.release_scores,
  public.release_decisions
FROM PUBLIC, anon;

-- Trigger functions are invoked by the trigger executor and never need direct anon/PUBLIC RPC execution
REVOKE ALL ON FUNCTION public.check_project_ownership_transition() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_updated_at() FROM PUBLIC, anon;

COMMIT;
