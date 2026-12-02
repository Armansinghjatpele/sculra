-- ==============================================================================
-- Migration: 20261202000000_rls_project_organization_alignment_remediation.sql
-- Description: Forward-only RLS remediation for Prompt 82 confirmed gaps and
--              adjacent security risks (Prompt 83).
-- Targets:
--   - P82-VULN-01: credential_records project/org alignment & active membership
--   - P82-VULN-02: human_approvals project/org alignment & NULL-org personal check
--   - P82-VULN-03: release_gate_approvals org/project/decision/release alignment
--   - P82-VULN-04: release_impacts org/project alignment & SELECT leak elimination
--   - P82-VULN-05: release_gate_decisions org/project/policy/release alignment
--   - P82-VULN-06: releases project/org/env/deployment/source alignment & NULL-org
--   - P82-VULN-07: release_checks project/org/release/campaign alignment & NULL-org
--   - P82-VULN-08: release_decisions project/org/release alignment & NULL-org
--   - Adjacent A:  post_release_verifications org/project/campaign alignment
--   - Adjacent B:  release_scores project/org/test_run alignment & NULL-org check
--   - Adjacent C:  Active membership status='active' enforcement in credential_rotations
--                  and credential_access_logs (plus all tables above via is_org_*)
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. P82-VULN-01 & 11C: public.credential_records
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view credential records for their organization" ON public.credential_records;
DROP POLICY IF EXISTS "Owners and Admins can create credential records" ON public.credential_records;
DROP POLICY IF EXISTS "Owners and Admins can update credential records" ON public.credential_records;
DROP POLICY IF EXISTS "Owners and Admins can delete credential records" ON public.credential_records;

CREATE POLICY "Users can view credential records for their organization" ON public.credential_records
  FOR SELECT TO public
  USING (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND (
      project_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = credential_records.project_id
          AND p.organization_id = credential_records.organization_id
      )
    )
  );

CREATE POLICY "Owners and Admins can create credential records" ON public.credential_records
  FOR INSERT TO public
  WITH CHECK (
    organization_id IS NOT NULL
    AND public.is_org_owner_or_admin(organization_id)
    AND (
      project_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = credential_records.project_id
          AND p.organization_id = credential_records.organization_id
      )
    )
  );

CREATE POLICY "Owners and Admins can update credential records" ON public.credential_records
  FOR UPDATE TO public
  USING (
    organization_id IS NOT NULL
    AND public.is_org_owner_or_admin(organization_id)
    AND (
      project_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = credential_records.project_id
          AND p.organization_id = credential_records.organization_id
      )
    )
  )
  WITH CHECK (
    organization_id IS NOT NULL
    AND public.is_org_owner_or_admin(organization_id)
    AND (
      project_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = credential_records.project_id
          AND p.organization_id = credential_records.organization_id
      )
    )
  );

CREATE POLICY "Owners and Admins can delete credential records" ON public.credential_records
  FOR DELETE TO public
  USING (
    organization_id IS NOT NULL
    AND public.is_org_owner_or_admin(organization_id)
    AND (
      project_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = credential_records.project_id
          AND p.organization_id = credential_records.organization_id
      )
    )
  );

-- ------------------------------------------------------------------------------
-- 2. 11C: public.credential_rotations & public.credential_access_logs
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Admins and Owners can view credential rotations" ON public.credential_rotations;
CREATE POLICY "Admins and Owners can view credential rotations" ON public.credential_rotations
  FOR SELECT TO public
  USING (
    EXISTS (
      SELECT 1 FROM public.credential_records cr
      WHERE cr.id = credential_rotations.credential_id
        AND cr.organization_id IS NOT NULL
        AND public.is_org_owner_or_admin(cr.organization_id)
    )
  );

DROP POLICY IF EXISTS "Admins and Owners can view credential access logs" ON public.credential_access_logs;
CREATE POLICY "Admins and Owners can view credential access logs" ON public.credential_access_logs
  FOR SELECT TO public
  USING (
    EXISTS (
      SELECT 1 FROM public.credential_records cr
      WHERE cr.id = credential_access_logs.credential_id
        AND cr.organization_id IS NOT NULL
        AND public.is_org_owner_or_admin(cr.organization_id)
    )
  );

-- ------------------------------------------------------------------------------
-- 3. P82-VULN-02: public.human_approvals
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Human approvals read by org members or owners" ON public.human_approvals;
DROP POLICY IF EXISTS "Human approvals insert by org members or owners" ON public.human_approvals;
DROP POLICY IF EXISTS "Human approvals update by org members or owners" ON public.human_approvals;

CREATE POLICY "Human approvals read by org members or owners" ON public.human_approvals
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = human_approvals.project_id
          AND p.organization_id = human_approvals.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = human_approvals.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Human approvals insert by org members or owners" ON public.human_approvals
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = human_approvals.project_id
            AND p.organization_id = human_approvals.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = human_approvals.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      remediation_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.fix_remediations fr
        WHERE fr.id = human_approvals.remediation_id
          AND fr.project_id = human_approvals.project_id
          AND fr.organization_id IS NOT DISTINCT FROM human_approvals.organization_id
      )
    )
  );

CREATE POLICY "Human approvals update by org members or owners" ON public.human_approvals
  FOR UPDATE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = human_approvals.project_id
          AND p.organization_id = human_approvals.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = human_approvals.project_id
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
          WHERE p.id = human_approvals.project_id
            AND p.organization_id = human_approvals.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = human_approvals.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      remediation_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.fix_remediations fr
        WHERE fr.id = human_approvals.remediation_id
          AND fr.project_id = human_approvals.project_id
          AND fr.organization_id IS NOT DISTINCT FROM human_approvals.organization_id
      )
    )
  );

-- ------------------------------------------------------------------------------
-- 4. P82-VULN-03 & 11C: public.release_gate_approvals
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view release gate approvals for their organization" ON public.release_gate_approvals;
DROP POLICY IF EXISTS "Members can insert release gate approvals" ON public.release_gate_approvals;
DROP POLICY IF EXISTS "Members can update release gate approvals" ON public.release_gate_approvals;

CREATE POLICY "Users can view release gate approvals for their organization" ON public.release_gate_approvals
  FOR SELECT TO public
  USING (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_gate_approvals.project_id
        AND p.organization_id = release_gate_approvals.organization_id
    )
  );

CREATE POLICY "Members can insert release gate approvals" ON public.release_gate_approvals
  FOR INSERT TO public
  WITH CHECK (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_gate_approvals.project_id
        AND p.organization_id = release_gate_approvals.organization_id
    )
    AND EXISTS (
      SELECT 1 FROM public.release_gate_decisions d
      WHERE d.id = release_gate_approvals.decision_id
        AND d.project_id = release_gate_approvals.project_id
        AND d.organization_id = release_gate_approvals.organization_id
    )
    AND (
      release_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.releases r
        WHERE r.id = release_gate_approvals.release_id
          AND r.project_id = release_gate_approvals.project_id
          AND r.organization_id = release_gate_approvals.organization_id
      )
    )
    AND (
      deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments dep
        WHERE dep.id = release_gate_approvals.deployment_id
          AND dep.project_id = release_gate_approvals.project_id
          AND dep.organization_id = release_gate_approvals.organization_id
      )
    )
  );

CREATE POLICY "Members can update release gate approvals" ON public.release_gate_approvals
  FOR UPDATE TO public
  USING (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_gate_approvals.project_id
        AND p.organization_id = release_gate_approvals.organization_id
    )
  )
  WITH CHECK (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_gate_approvals.project_id
        AND p.organization_id = release_gate_approvals.organization_id
    )
    AND EXISTS (
      SELECT 1 FROM public.release_gate_decisions d
      WHERE d.id = release_gate_approvals.decision_id
        AND d.project_id = release_gate_approvals.project_id
        AND d.organization_id = release_gate_approvals.organization_id
    )
    AND (
      release_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.releases r
        WHERE r.id = release_gate_approvals.release_id
          AND r.project_id = release_gate_approvals.project_id
          AND r.organization_id = release_gate_approvals.organization_id
      )
    )
    AND (
      deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments dep
        WHERE dep.id = release_gate_approvals.deployment_id
          AND dep.project_id = release_gate_approvals.project_id
          AND dep.organization_id = release_gate_approvals.organization_id
      )
    )
  );

-- ------------------------------------------------------------------------------
-- 5. P82-VULN-04 & 11C: public.release_impacts
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view release impacts for their organization" ON public.release_impacts;
DROP POLICY IF EXISTS "Members can create release impacts" ON public.release_impacts;
DROP POLICY IF EXISTS "Members can update release impacts" ON public.release_impacts;

CREATE POLICY "Users can view release impacts for their organization" ON public.release_impacts
  FOR SELECT TO public
  USING (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_impacts.project_id
        AND p.organization_id = release_impacts.organization_id
    )
  );

CREATE POLICY "Members can create release impacts" ON public.release_impacts
  FOR INSERT TO public
  WITH CHECK (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_impacts.project_id
        AND p.organization_id = release_impacts.organization_id
    )
    AND (
      release_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.releases r
        WHERE r.id = release_impacts.release_id
          AND r.project_id = release_impacts.project_id
          AND r.organization_id = release_impacts.organization_id
      )
    )
    AND (
      deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments dep
        WHERE dep.id = release_impacts.deployment_id
          AND dep.project_id = release_impacts.project_id
          AND dep.organization_id = release_impacts.organization_id
      )
    )
    AND (
      environment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_environments pe
        WHERE pe.id = release_impacts.environment_id
          AND pe.project_id = release_impacts.project_id
          AND pe.organization_id = release_impacts.organization_id
      )
    )
  );

CREATE POLICY "Members can update release impacts" ON public.release_impacts
  FOR UPDATE TO public
  USING (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_impacts.project_id
        AND p.organization_id = release_impacts.organization_id
    )
  )
  WITH CHECK (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_impacts.project_id
        AND p.organization_id = release_impacts.organization_id
    )
    AND (
      release_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.releases r
        WHERE r.id = release_impacts.release_id
          AND r.project_id = release_impacts.project_id
          AND r.organization_id = release_impacts.organization_id
      )
    )
    AND (
      deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments dep
        WHERE dep.id = release_impacts.deployment_id
          AND dep.project_id = release_impacts.project_id
          AND dep.organization_id = release_impacts.organization_id
      )
    )
    AND (
      environment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_environments pe
        WHERE pe.id = release_impacts.environment_id
          AND pe.project_id = release_impacts.project_id
          AND pe.organization_id = release_impacts.organization_id
      )
    )
  );

-- ------------------------------------------------------------------------------
-- 6. P82-VULN-05 & 11C: public.release_gate_decisions
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view release gate decisions for their organization" ON public.release_gate_decisions;
DROP POLICY IF EXISTS "Members can insert release gate decisions" ON public.release_gate_decisions;
DROP POLICY IF EXISTS "Members can update release gate decisions" ON public.release_gate_decisions;

CREATE POLICY "Users can view release gate decisions for their organization" ON public.release_gate_decisions
  FOR SELECT TO public
  USING (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_gate_decisions.project_id
        AND p.organization_id = release_gate_decisions.organization_id
    )
  );

CREATE POLICY "Members can insert release gate decisions" ON public.release_gate_decisions
  FOR INSERT TO public
  WITH CHECK (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_gate_decisions.project_id
        AND p.organization_id = release_gate_decisions.organization_id
    )
    AND (
      release_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.releases r
        WHERE r.id = release_gate_decisions.release_id
          AND r.project_id = release_gate_decisions.project_id
          AND r.organization_id = release_gate_decisions.organization_id
      )
    )
    AND (
      deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments dep
        WHERE dep.id = release_gate_decisions.deployment_id
          AND dep.project_id = release_gate_decisions.project_id
          AND dep.organization_id = release_gate_decisions.organization_id
      )
    )
    AND (
      environment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_environments pe
        WHERE pe.id = release_gate_decisions.environment_id
          AND pe.project_id = release_gate_decisions.project_id
          AND pe.organization_id = release_gate_decisions.organization_id
      )
    )
    AND (
      policy_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.release_gate_policies pol
        WHERE pol.id = release_gate_decisions.policy_id
          AND pol.project_id = release_gate_decisions.project_id
          AND (pol.organization_id IS NULL OR pol.organization_id = release_gate_decisions.organization_id)
      )
    )
  );

CREATE POLICY "Members can update release gate decisions" ON public.release_gate_decisions
  FOR UPDATE TO public
  USING (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_gate_decisions.project_id
        AND p.organization_id = release_gate_decisions.organization_id
    )
  )
  WITH CHECK (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_gate_decisions.project_id
        AND p.organization_id = release_gate_decisions.organization_id
    )
    AND (
      release_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.releases r
        WHERE r.id = release_gate_decisions.release_id
          AND r.project_id = release_gate_decisions.project_id
          AND r.organization_id = release_gate_decisions.organization_id
      )
    )
    AND (
      deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments dep
        WHERE dep.id = release_gate_decisions.deployment_id
          AND dep.project_id = release_gate_decisions.project_id
          AND dep.organization_id = release_gate_decisions.organization_id
      )
    )
    AND (
      environment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_environments pe
        WHERE pe.id = release_gate_decisions.environment_id
          AND pe.project_id = release_gate_decisions.project_id
          AND pe.organization_id = release_gate_decisions.organization_id
      )
    )
    AND (
      policy_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.release_gate_policies pol
        WHERE pol.id = release_gate_decisions.policy_id
          AND pol.project_id = release_gate_decisions.project_id
          AND (pol.organization_id IS NULL OR pol.organization_id = release_gate_decisions.organization_id)
      )
    )
  );

-- ------------------------------------------------------------------------------
-- 7. P82-VULN-06: public.releases
-- ------------------------------------------------------------------------------
-- Helper required to avoid PostgreSQL RLS self-recursion (42P17) when checking
-- previous_release_id on the same public.releases table inside INSERT/UPDATE WITH CHECK.
CREATE OR REPLACE FUNCTION public.release_belongs_to_project_and_org(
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
  SELECT EXISTS (
    SELECT 1
    FROM public.releases r
    WHERE r.id = target_release_id
      AND r.project_id = target_project_id
      AND r.organization_id IS NOT DISTINCT FROM target_org_id
  );
$$;

REVOKE ALL ON FUNCTION public.release_belongs_to_project_and_org(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_belongs_to_project_and_org(uuid, uuid, uuid) TO authenticated, service_role;

DROP POLICY IF EXISTS "Users can view releases in their workspace" ON public.releases;
DROP POLICY IF EXISTS "Authorized users can insert releases" ON public.releases;
DROP POLICY IF EXISTS "Authorized users can update releases" ON public.releases;

CREATE POLICY "Users can view releases in their workspace" ON public.releases
  FOR SELECT TO public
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
  );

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
      OR public.release_belongs_to_project_and_org(
        releases.previous_release_id,
        releases.project_id,
        releases.organization_id
      )
    )
  );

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
      OR public.release_belongs_to_project_and_org(
        releases.previous_release_id,
        releases.project_id,
        releases.organization_id
      )
    )
  );

-- ------------------------------------------------------------------------------
-- 8. P82-VULN-07: public.release_checks
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view release checks in their workspace" ON public.release_checks;
DROP POLICY IF EXISTS "Authorized users can insert release checks" ON public.release_checks;
DROP POLICY IF EXISTS "Authorized users can update release checks" ON public.release_checks;

CREATE POLICY "Users can view release checks in their workspace" ON public.release_checks
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = release_checks.project_id
          AND p.organization_id = release_checks.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = release_checks.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Authorized users can insert release checks" ON public.release_checks
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = release_checks.project_id
            AND p.organization_id = release_checks.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = release_checks.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.releases r
      WHERE r.id = release_checks.release_id
        AND r.project_id = release_checks.project_id
        AND r.organization_id IS NOT DISTINCT FROM release_checks.organization_id
    )
    AND (
      campaign_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.qa_campaigns qc
        WHERE qc.id = release_checks.campaign_id
          AND qc.project_id = release_checks.project_id
          AND qc.organization_id IS NOT DISTINCT FROM release_checks.organization_id
      )
    )
  );

CREATE POLICY "Authorized users can update release checks" ON public.release_checks
  FOR UPDATE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = release_checks.project_id
          AND p.organization_id = release_checks.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = release_checks.project_id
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
          WHERE p.id = release_checks.project_id
            AND p.organization_id = release_checks.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = release_checks.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.releases r
      WHERE r.id = release_checks.release_id
        AND r.project_id = release_checks.project_id
        AND r.organization_id IS NOT DISTINCT FROM release_checks.organization_id
    )
    AND (
      campaign_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.qa_campaigns qc
        WHERE qc.id = release_checks.campaign_id
          AND qc.project_id = release_checks.project_id
          AND qc.organization_id IS NOT DISTINCT FROM release_checks.organization_id
      )
    )
  );

-- ------------------------------------------------------------------------------
-- 9. P82-VULN-08: public.release_decisions
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view release decisions in their workspace" ON public.release_decisions;
DROP POLICY IF EXISTS "Authorized users can record release decisions" ON public.release_decisions;

CREATE POLICY "Users can view release decisions in their workspace" ON public.release_decisions
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = release_decisions.project_id
          AND p.organization_id = release_decisions.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = release_decisions.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Authorized users can record release decisions" ON public.release_decisions
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = release_decisions.project_id
            AND p.organization_id = release_decisions.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = release_decisions.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.releases r
      WHERE r.id = release_decisions.release_id
        AND r.project_id = release_decisions.project_id
        AND r.organization_id IS NOT DISTINCT FROM release_decisions.organization_id
    )
  );

-- ------------------------------------------------------------------------------
-- 10. Adjacent 11A & 11C: public.post_release_verifications
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view post release verifications for their organization" ON public.post_release_verifications;
DROP POLICY IF EXISTS "Users can view post release verifications for their organizatio" ON public.post_release_verifications;
DROP POLICY IF EXISTS "Users can view post release verifications for their org" ON public.post_release_verifications;
DROP POLICY IF EXISTS "Members can insert post release verifications" ON public.post_release_verifications;
DROP POLICY IF EXISTS "Members can update post release verifications" ON public.post_release_verifications;

CREATE POLICY "Users can view post release verifications for their org" ON public.post_release_verifications
  FOR SELECT TO public
  USING (
    organization_id IS NOT NULL
    AND public.is_org_member(organization_id)
    AND EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = post_release_verifications.project_id
        AND p.organization_id = post_release_verifications.organization_id
    )
  );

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
  );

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
  );

-- ------------------------------------------------------------------------------
-- 11. Adjacent 11B: public.release_scores
-- ------------------------------------------------------------------------------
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
    )
  );

COMMIT;
