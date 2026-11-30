-- ==============================================================================
-- Migration: 20261130000000_rls_tenant_boundary_remediation.sql
-- Description: Targeted RLS policy remediations & tenant boundary hardening (Prompt 81)
-- Targets:
--   - SEC-VULN-01: notification_incidents cross-tenant reassignment fix
--   - SEC-VULN-02: projects organization-to-personal ownership transition trigger
--   - SEC-GAP-01: test_runs and deployments project/organization foreign alignment
--   - SEC-GAP-02: release_gate_policies organization/project alignment
--   - SEC-GAP-03: test_runs creator identity spoofing fix
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. SEC-VULN-01: Fix notification_incidents UPDATE Policy
-- ------------------------------------------------------------------------------
-- Eliminate the compound OR vulnerability that allowed project creators to move
-- organization incidents to arbitrary foreign organizations.
-- Enforce that organization incidents remain within active membership organizations,
-- and that project_id remains aligned with organization_id.

DROP POLICY IF EXISTS "Org members with permissions can mutate incidents" ON public.notification_incidents;

CREATE POLICY "Org members with permissions can mutate incidents" ON public.notification_incidents
  FOR UPDATE TO public
  USING (
    -- If organization-owned incident:
    (
      organization_id IS NOT NULL AND (
        organization_id IN (
          SELECT m.organization_id
          FROM public.organization_memberships m
          WHERE m.clerk_user_id = (auth.jwt() ->> 'sub')
            AND m.status = 'active'
            AND m.role = ANY (ARRAY['owner', 'admin', 'qa_lead', 'developer'])
        )
      )
    )
    OR
    -- If personal workspace incident (organization_id IS NULL):
    (
      organization_id IS NULL AND (
        EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = notification_incidents.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
  )
  WITH CHECK (
    -- Enforce resulting row consistency:
    (
      organization_id IS NOT NULL AND (
        organization_id IN (
          SELECT m.organization_id
          FROM public.organization_memberships m
          WHERE m.clerk_user_id = (auth.jwt() ->> 'sub')
            AND m.status = 'active'
            AND m.role = ANY (ARRAY['owner', 'admin', 'qa_lead', 'developer'])
        )
      ) AND (
        EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = notification_incidents.project_id
            AND p.organization_id = notification_incidents.organization_id
        )
      )
    )
    OR
    (
      organization_id IS NULL AND (
        EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = notification_incidents.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
  );

-- ------------------------------------------------------------------------------
-- 2. SEC-VULN-02: Fix projects Ownership Transition
-- ------------------------------------------------------------------------------
-- Ensure organization projects cannot be transitioned into personal workspace projects
-- (organization_id -> NULL). Also prevent cross-tenant transfers unless caller is
-- owner/admin of both organizations, and keep created_by immutable.

DROP POLICY IF EXISTS "Members can update own projects" ON public.projects;

CREATE POLICY "Members can update own projects" ON public.projects
  FOR UPDATE TO public
  USING (
    ((organization_id IS NOT NULL) AND is_org_member(organization_id))
    OR
    ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub')))
  )
  WITH CHECK (
    ((organization_id IS NOT NULL) AND is_org_member(organization_id))
    OR
    ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub')))
  );

CREATE OR REPLACE FUNCTION public.check_project_ownership_transition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  -- Service role can bypass for administrative operations
  IF (auth.jwt() ->> 'role') = 'service_role' THEN
    RETURN NEW;
  END IF;

  -- Disallow transitioning an organization-owned project to a personal workspace (organization_id -> NULL)
  IF OLD.organization_id IS NOT NULL AND NEW.organization_id IS NULL THEN
    RAISE EXCEPTION 'Organization projects cannot be transitioned to personal workspaces'
      USING ERRCODE = '42501';
  END IF;

  -- Disallow cross-tenant organization reassignment unless caller is owner or admin in both organizations
  IF OLD.organization_id IS NOT NULL AND NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
    IF NOT (is_org_owner_or_admin(OLD.organization_id) AND is_org_owner_or_admin(NEW.organization_id)) THEN
      RAISE EXCEPTION 'Cross-tenant project transfer requires owner or admin permissions in both organizations'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Disallow personal project reassignment to an organization where caller is not owner/admin
  IF OLD.organization_id IS NULL AND NEW.organization_id IS NOT NULL THEN
    IF NOT is_org_owner_or_admin(NEW.organization_id) THEN
      RAISE EXCEPTION 'Transferring a personal project to an organization requires owner or admin permissions in the target organization'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- created_by is immutable through ordinary updates
  IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'Project creator (created_by) cannot be changed'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_check_project_ownership_transition ON public.projects;
CREATE TRIGGER trg_check_project_ownership_transition
  BEFORE UPDATE ON public.projects
  FOR EACH ROW
  EXECUTE FUNCTION public.check_project_ownership_transition();

-- ------------------------------------------------------------------------------
-- 3. SEC-GAP-01 & SEC-GAP-03: Fix test_runs Policies
-- ------------------------------------------------------------------------------
-- Enforce creator identity binding (created_by = auth.jwt()->>'sub') on INSERT.
-- Enforce project and organization alignment on both INSERT and UPDATE.

DROP POLICY IF EXISTS "Members can insert test runs" ON public.test_runs;
DROP POLICY IF EXISTS "Members can update test runs" ON public.test_runs;

CREATE POLICY "Members can insert test runs" ON public.test_runs
  FOR INSERT TO public
  WITH CHECK (
    -- Authenticated client must be the recorded creator
    created_by = (auth.jwt() ->> 'sub')
    AND
    (
      -- Organization test run:
      (
        organization_id IS NOT NULL
        AND is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = test_runs.project_id
            AND p.organization_id = test_runs.organization_id
        )
      )
      OR
      -- Personal workspace test run:
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = test_runs.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
  );

CREATE POLICY "Members can update test runs" ON public.test_runs
  FOR UPDATE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND is_org_member(organization_id)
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
  )
  WITH CHECK (
    (
      organization_id IS NOT NULL
      AND is_org_member(organization_id)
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

-- ------------------------------------------------------------------------------
-- 4. SEC-GAP-01: Fix deployments Policies
-- ------------------------------------------------------------------------------
-- Enforce project and organization alignment on INSERT and UPDATE for deployments.

DROP POLICY IF EXISTS "Authorized users can insert deployments" ON public.deployments;
DROP POLICY IF EXISTS "Authorized users can update deployments" ON public.deployments;

CREATE POLICY "Authorized users can insert deployments" ON public.deployments
  FOR INSERT TO public
  WITH CHECK (
    (
      organization_id IS NOT NULL
      AND is_org_member(organization_id)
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

CREATE POLICY "Authorized users can update deployments" ON public.deployments
  FOR UPDATE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND is_org_member(organization_id)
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
  )
  WITH CHECK (
    (
      organization_id IS NOT NULL
      AND is_org_member(organization_id)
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

-- ------------------------------------------------------------------------------
-- 5. SEC-GAP-02: Fix release_gate_policies Policies
-- ------------------------------------------------------------------------------
-- Ensure organization_id is validated and co-located with project ownership.

DROP POLICY IF EXISTS "Members can insert release gate policies" ON public.release_gate_policies;
DROP POLICY IF EXISTS "Members can update release gate policies" ON public.release_gate_policies;
DROP POLICY IF EXISTS "Users can view release gate policies for their organization" ON public.release_gate_policies;

CREATE POLICY "Users can view release gate policies for their organization" ON public.release_gate_policies
  FOR SELECT TO public
  USING (
    EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_gate_policies.project_id
        AND (
          (p.organization_id IS NOT NULL AND is_org_member(p.organization_id))
          OR
          (p.organization_id IS NULL AND p.created_by = (auth.jwt() ->> 'sub'))
        )
    )
  );

CREATE POLICY "Members can insert release gate policies" ON public.release_gate_policies
  FOR INSERT TO public
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_gate_policies.project_id
        AND (
          (
            p.organization_id IS NOT NULL
            AND is_org_member(p.organization_id)
            AND (release_gate_policies.organization_id IS NULL OR release_gate_policies.organization_id = p.organization_id)
          )
          OR
          (
            p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
            AND release_gate_policies.organization_id IS NULL
          )
        )
    )
  );

CREATE POLICY "Members can update release gate policies" ON public.release_gate_policies
  FOR UPDATE TO public
  USING (
    EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_gate_policies.project_id
        AND (
          (p.organization_id IS NOT NULL AND is_org_member(p.organization_id))
          OR
          (p.organization_id IS NULL AND p.created_by = (auth.jwt() ->> 'sub'))
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.projects p
      WHERE p.id = release_gate_policies.project_id
        AND (
          (
            p.organization_id IS NOT NULL
            AND is_org_member(p.organization_id)
            AND (release_gate_policies.organization_id IS NULL OR release_gate_policies.organization_id = p.organization_id)
          )
          OR
          (
            p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
            AND release_gate_policies.organization_id IS NULL
          )
        )
    )
  );
