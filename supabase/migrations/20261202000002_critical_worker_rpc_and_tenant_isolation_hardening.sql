-- ==============================================================================
-- Migration: 20261202000002_critical_worker_rpc_and_tenant_isolation_hardening.sql
-- Description: Forward-only security remediation for Prompt 85 verified findings:
--   - P85-FIND-01 (Critical): Lock down worker queue RPCs (acquire_execution_job,
--     heartbeat_execution_job, fail_exhausted_stale_jobs) via privilege
--     revocation and explicit 42501 service_role JWT runtime guards.
--   - P85-FIND-02 (Critical): Eliminate deployment_events anonymous & cross-tenant
--     INSERT bypasses (OR organization_id IS NULL / OR project_id IS NULL).
--   - P85-FIND-03 (High): Align deployment_snapshots INSERT, UPDATE, and SELECT
--     with project organization/personal ownership and linked FKs.
--   - P85-FIND-04 (High): Enforce project/organization/FK alignment across
--     issue_remediation_analyses, autonomous_decisions, autonomous_events,
--     source_snapshots, and notification_subscriptions.
--   - P85-FIND-05 (Medium): Prevent organization_id metadata spoofing across
--     production_signals, signal_correlations, qa_feedback_memory, and
--     qa_trigger_decisions.
--   - P85-FIND-06 (Medium): Enforce test_run_id/project alignment on
--     test_evidence and harden SELECT personal/org branch hygiene on
--     notification_incidents, notification_incident_events, and remaining
--     read-only / child operational tables.
--   - P85-FIND-07 (Medium): Restrict all 19 remaining service-role ALL policies
--     strictly TO service_role.
--   - P85-FIND-08/09/10 (Low): Enforce active membership via is_org_member(),
--     revoke TRUNCATE/TRIGGER/REFERENCES/anon-DML & unnecessary authenticated
--     write privileges, and harden schema `public` default privileges.
-- ==============================================================================

BEGIN;

-- ==============================================================================
-- 1. P85-FIND-01: Worker Execution Queue RPC Lockdown
-- ==============================================================================
-- Preserves exact signatures, defaults, return types, SECURITY DEFINER, and
-- search_path = public, pg_temp while enforcing strict service_role JWT authz
-- and revoking EXECUTE from PUBLIC, anon, and authenticated.

CREATE OR REPLACE FUNCTION public.acquire_execution_job(
  p_worker_id text,
  p_lease_seconds integer DEFAULT 60,
  p_supported_types text[] DEFAULT ARRAY['CAMPAIGN'::text, 'TEST_RUN'::text]
)
RETURNS TABLE(
  job_id uuid,
  job_type text,
  project_id uuid,
  organization_id uuid,
  status text,
  attempt integer,
  max_attempts integer,
  worker_id text,
  lease_expires_at timestamp with time zone,
  target_url text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_job_id UUID;
  v_lease_interval INTERVAL := (COALESCE(p_lease_seconds, 60) || ' seconds')::INTERVAL;
BEGIN
  IF COALESCE(auth.jwt() ->> 'role', '') IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'permission denied: acquire_execution_job requires service_role authorization'
      USING ERRCODE = '42501';
  END IF;

  -- 1. Try to acquire CAMPAIGN if supported (higher priority)
  IF 'CAMPAIGN' = ANY(p_supported_types) THEN
    -- A. Check for stale recoverable campaigns
    SELECT c.id INTO v_job_id
    FROM public.qa_campaigns c
    WHERE c.status = 'RUNNING'
      AND c.lease_expires_at IS NOT NULL
      AND c.lease_expires_at < pg_catalog.now()
      AND c.attempt < c.max_attempts
    ORDER BY c.created_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED;

    IF v_job_id IS NOT NULL THEN
      RETURN QUERY
      UPDATE public.qa_campaigns c
      SET
        previous_worker_id = c.worker_id,
        worker_id = p_worker_id,
        attempt = c.attempt + 1,
        recovery_count = c.recovery_count + 1,
        status = 'RUNNING',
        started_at = COALESCE(c.started_at, pg_catalog.now()),
        last_heartbeat_at = pg_catalog.now(),
        lease_expires_at = pg_catalog.now() + v_lease_interval,
        updated_at = pg_catalog.now()
      WHERE c.id = v_job_id
      RETURNING
        c.id AS job_id,
        'CAMPAIGN'::TEXT AS job_type,
        c.project_id,
        c.organization_id,
        c.status,
        c.attempt,
        c.max_attempts,
        c.worker_id,
        c.lease_expires_at,
        (c.configuration ->> 'targetUrl')::TEXT AS target_url;
      RETURN;
    END IF;

    -- B. Check for queued campaigns
    SELECT c.id INTO v_job_id
    FROM public.qa_campaigns c
    WHERE c.status = 'QUEUED'
    ORDER BY c.created_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED;

    IF v_job_id IS NOT NULL THEN
      RETURN QUERY
      UPDATE public.qa_campaigns c
      SET
        worker_id = p_worker_id,
        attempt = c.attempt + 1,
        status = 'RUNNING',
        started_at = pg_catalog.now(),
        last_heartbeat_at = pg_catalog.now(),
        lease_expires_at = pg_catalog.now() + v_lease_interval,
        updated_at = pg_catalog.now()
      WHERE c.id = v_job_id
      RETURNING
        c.id AS job_id,
        'CAMPAIGN'::TEXT AS job_type,
        c.project_id,
        c.organization_id,
        c.status,
        c.attempt,
        c.max_attempts,
        c.worker_id,
        c.lease_expires_at,
        (c.configuration ->> 'targetUrl')::TEXT AS target_url;
      RETURN;
    END IF;
  END IF;

  -- 2. Try to acquire TEST_RUN if supported
  IF 'TEST_RUN' = ANY(p_supported_types) THEN
    -- A. Check for stale recoverable test runs
    SELECT tr.id INTO v_job_id
    FROM public.test_runs tr
    WHERE tr.status = 'running'
      AND tr.lease_expires_at IS NOT NULL
      AND tr.lease_expires_at < pg_catalog.now()
      AND tr.attempt < tr.max_attempts
    ORDER BY tr.created_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED;

    IF v_job_id IS NOT NULL THEN
      RETURN QUERY
      UPDATE public.test_runs tr
      SET
        previous_worker_id = tr.worker_id,
        worker_id = p_worker_id,
        attempt = tr.attempt + 1,
        recovery_count = tr.recovery_count + 1,
        status = 'running',
        started_at = COALESCE(tr.started_at, pg_catalog.now()),
        last_heartbeat_at = pg_catalog.now(),
        lease_expires_at = pg_catalog.now() + v_lease_interval,
        updated_at = pg_catalog.now()
      FROM public.projects p
      WHERE tr.id = v_job_id AND tr.project_id = p.id
      RETURNING
        tr.id AS job_id,
        'TEST_RUN'::TEXT AS job_type,
        tr.project_id,
        tr.organization_id,
        tr.status,
        tr.attempt,
        tr.max_attempts,
        tr.worker_id,
        tr.lease_expires_at,
        p.source_url AS target_url;
      RETURN;
    END IF;

    -- B. Check for queued test runs
    SELECT tr.id INTO v_job_id
    FROM public.test_runs tr
    WHERE tr.status = 'queued'
    ORDER BY tr.created_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED;

    IF v_job_id IS NOT NULL THEN
      RETURN QUERY
      UPDATE public.test_runs tr
      SET
        worker_id = p_worker_id,
        attempt = tr.attempt + 1,
        status = 'running',
        started_at = pg_catalog.now(),
        last_heartbeat_at = pg_catalog.now(),
        lease_expires_at = pg_catalog.now() + v_lease_interval,
        updated_at = pg_catalog.now()
      FROM public.projects p
      WHERE tr.id = v_job_id AND tr.project_id = p.id
      RETURNING
        tr.id AS job_id,
        'TEST_RUN'::TEXT AS job_type,
        tr.project_id,
        tr.organization_id,
        tr.status,
        tr.attempt,
        tr.max_attempts,
        tr.worker_id,
        tr.lease_expires_at,
        p.source_url AS target_url;
      RETURN;
    END IF;
  END IF;

  RETURN;
END;
$function$;

CREATE OR REPLACE FUNCTION public.heartbeat_execution_job(
  p_job_id uuid,
  p_job_type text,
  p_worker_id text,
  p_lease_seconds integer DEFAULT 60
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_updated INT := 0;
  v_lease_interval INTERVAL := (COALESCE(p_lease_seconds, 60) || ' seconds')::INTERVAL;
BEGIN
  IF COALESCE(auth.jwt() ->> 'role', '') IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'permission denied: heartbeat_execution_job requires service_role authorization'
      USING ERRCODE = '42501';
  END IF;

  IF p_job_type = 'CAMPAIGN' THEN
    UPDATE public.qa_campaigns
    SET
      last_heartbeat_at = pg_catalog.now(),
      lease_expires_at = pg_catalog.now() + v_lease_interval,
      updated_at = pg_catalog.now()
    WHERE id = p_job_id
      AND worker_id = p_worker_id
      AND status = 'RUNNING';
    GET DIAGNOSTICS v_updated = ROW_COUNT;
  ELSE
    UPDATE public.test_runs
    SET
      last_heartbeat_at = pg_catalog.now(),
      lease_expires_at = pg_catalog.now() + v_lease_interval,
      updated_at = pg_catalog.now()
    WHERE id = p_job_id
      AND worker_id = p_worker_id
      AND status = 'running';
    GET DIAGNOSTICS v_updated = ROW_COUNT;
  END IF;

  RETURN v_updated > 0;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fail_exhausted_stale_jobs()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_failed_campaigns INT := 0;
  v_failed_runs INT := 0;
BEGIN
  IF COALESCE(auth.jwt() ->> 'role', '') IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'permission denied: fail_exhausted_stale_jobs requires service_role authorization'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.qa_campaigns
  SET
    status = 'FAILED',
    error_code = 'MAX_ATTEMPTS_EXCEEDED',
    error_message = 'Job execution lease expired repeatedly and exceeded maximum retry attempts.',
    lease_expires_at = NULL,
    completed_at = pg_catalog.now(),
    updated_at = pg_catalog.now()
  WHERE status = 'RUNNING'
    AND lease_expires_at IS NOT NULL
    AND lease_expires_at < pg_catalog.now()
    AND attempt >= max_attempts;
  GET DIAGNOSTICS v_failed_campaigns = ROW_COUNT;

  UPDATE public.test_runs
  SET
    status = 'failed',
    error_code = 'MAX_ATTEMPTS_EXCEEDED',
    error_message = 'Job execution lease expired repeatedly and exceeded maximum retry attempts.',
    lease_expires_at = NULL,
    completed_at = pg_catalog.now(),
    updated_at = pg_catalog.now()
  WHERE status = 'running'
    AND lease_expires_at IS NOT NULL
    AND lease_expires_at < pg_catalog.now()
    AND attempt >= max_attempts;
  GET DIAGNOSTICS v_failed_runs = ROW_COUNT;

  RETURN v_failed_campaigns + v_failed_runs;
END;
$function$;

REVOKE ALL ON FUNCTION public.acquire_execution_job(text, integer, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_execution_job(text, integer, text[]) TO service_role;

REVOKE ALL ON FUNCTION public.heartbeat_execution_job(uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.heartbeat_execution_job(uuid, text, text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.fail_exhausted_stale_jobs() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_exhausted_stale_jobs() TO service_role;

-- ==============================================================================
-- 2. P85-FIND-02: public.deployment_events Tenant Isolation
-- ==============================================================================
-- Removes unsafe OR organization_id IS NULL OR project_id IS NULL from INSERT
-- and removes mismatched OR organization_id IN (...) bypass from SELECT.
-- Service-role webhook handlers bypass RLS and continue supporting unmatched
-- events (project_id IS NULL).

DROP POLICY IF EXISTS "Users can view deployment events for their organization" ON public.deployment_events;
DROP POLICY IF EXISTS "Members can create deployment events" ON public.deployment_events;

CREATE POLICY "Users can view deployment events for their organization" ON public.deployment_events
  FOR SELECT TO public
  USING (
    project_id IS NOT NULL
    AND (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = deployment_events.project_id
            AND p.organization_id = deployment_events.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = deployment_events.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
  );

CREATE POLICY "Members can create deployment events" ON public.deployment_events
  FOR INSERT TO public
  WITH CHECK (
    project_id IS NOT NULL
    AND (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = deployment_events.project_id
            AND p.organization_id = deployment_events.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = deployment_events.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments dep
        WHERE dep.id = deployment_events.deployment_id
          AND dep.project_id = deployment_events.project_id
          AND dep.organization_id IS NOT DISTINCT FROM deployment_events.organization_id
      )
    )
    AND (
      environment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_environments pe
        WHERE pe.id = deployment_events.environment_id
          AND pe.project_id = deployment_events.project_id
          AND pe.organization_id IS NOT DISTINCT FROM deployment_events.organization_id
      )
    )
    AND (
      release_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.releases r
        WHERE r.id = deployment_events.release_id
          AND r.project_id = deployment_events.project_id
          AND r.organization_id IS NOT DISTINCT FROM deployment_events.organization_id
      )
    )
    AND (
      campaign_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.qa_campaigns qc
        WHERE qc.id = deployment_events.campaign_id
          AND qc.project_id = deployment_events.project_id
          AND qc.organization_id IS NOT DISTINCT FROM deployment_events.organization_id
      )
    )
    AND (
      gate_decision_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.release_gate_decisions rgd
        WHERE rgd.id = deployment_events.gate_decision_id
          AND rgd.project_id = deployment_events.project_id
          AND rgd.organization_id IS NOT DISTINCT FROM deployment_events.organization_id
      )
    )
  );

-- ==============================================================================
-- 3. P85-FIND-03: public.deployment_snapshots Alignment & SELECT Leak Fix
-- ==============================================================================

DROP POLICY IF EXISTS "Users can view deployment snapshots for their organization" ON public.deployment_snapshots;
DROP POLICY IF EXISTS "Members can create deployment snapshots" ON public.deployment_snapshots;
DROP POLICY IF EXISTS "Members can update deployment snapshots" ON public.deployment_snapshots;

CREATE POLICY "Users can view deployment snapshots for their organization" ON public.deployment_snapshots
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = deployment_snapshots.project_id
          AND p.organization_id = deployment_snapshots.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = deployment_snapshots.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Members can create deployment snapshots" ON public.deployment_snapshots
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = deployment_snapshots.project_id
            AND p.organization_id = deployment_snapshots.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = deployment_snapshots.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments dep
        WHERE dep.id = deployment_snapshots.deployment_id
          AND dep.project_id = deployment_snapshots.project_id
          AND dep.organization_id IS NOT DISTINCT FROM deployment_snapshots.organization_id
      )
    )
    AND (
      environment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_environments pe
        WHERE pe.id = deployment_snapshots.environment_id
          AND pe.project_id = deployment_snapshots.project_id
          AND pe.organization_id IS NOT DISTINCT FROM deployment_snapshots.organization_id
      )
    )
    AND (
      previous_deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments pdep
        WHERE pdep.id = deployment_snapshots.previous_deployment_id
          AND pdep.project_id = deployment_snapshots.project_id
          AND pdep.organization_id IS NOT DISTINCT FROM deployment_snapshots.organization_id
      )
    )
    AND (
      release_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.releases r
        WHERE r.id = deployment_snapshots.release_id
          AND r.project_id = deployment_snapshots.project_id
          AND r.organization_id IS NOT DISTINCT FROM deployment_snapshots.organization_id
      )
    )
  );

CREATE POLICY "Members can update deployment snapshots" ON public.deployment_snapshots
  FOR UPDATE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = deployment_snapshots.project_id
          AND p.organization_id = deployment_snapshots.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = deployment_snapshots.project_id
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
          WHERE p.id = deployment_snapshots.project_id
            AND p.organization_id = deployment_snapshots.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = deployment_snapshots.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments dep
        WHERE dep.id = deployment_snapshots.deployment_id
          AND dep.project_id = deployment_snapshots.project_id
          AND dep.organization_id IS NOT DISTINCT FROM deployment_snapshots.organization_id
      )
    )
    AND (
      environment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_environments pe
        WHERE pe.id = deployment_snapshots.environment_id
          AND pe.project_id = deployment_snapshots.project_id
          AND pe.organization_id IS NOT DISTINCT FROM deployment_snapshots.organization_id
      )
    )
    AND (
      previous_deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments pdep
        WHERE pdep.id = deployment_snapshots.previous_deployment_id
          AND pdep.project_id = deployment_snapshots.project_id
          AND pdep.organization_id IS NOT DISTINCT FROM deployment_snapshots.organization_id
      )
    )
    AND (
      release_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.releases r
        WHERE r.id = deployment_snapshots.release_id
          AND r.project_id = deployment_snapshots.project_id
          AND r.organization_id IS NOT DISTINCT FROM deployment_snapshots.organization_id
      )
    )
  );

-- ==============================================================================
-- 4. P85-FIND-04: Cross-Tenant Project & Foreign Key Injection Remediation
-- ==============================================================================

-- 4A. public.issue_remediation_analyses
DROP POLICY IF EXISTS "Remediation analyses read by org members or owners" ON public.issue_remediation_analyses;
DROP POLICY IF EXISTS "Remediation analyses insert by org members or owners" ON public.issue_remediation_analyses;
DROP POLICY IF EXISTS "Remediation analyses update by org members or owners" ON public.issue_remediation_analyses;

CREATE POLICY "Remediation analyses read by org members or owners" ON public.issue_remediation_analyses
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = issue_remediation_analyses.project_id
          AND p.organization_id = issue_remediation_analyses.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = issue_remediation_analyses.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Remediation analyses insert by org members or owners" ON public.issue_remediation_analyses
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = issue_remediation_analyses.project_id
            AND p.organization_id = issue_remediation_analyses.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = issue_remediation_analyses.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.issues iss
      WHERE iss.id = issue_remediation_analyses.issue_id
        AND iss.project_id = issue_remediation_analyses.project_id
        AND iss.organization_id IS NOT DISTINCT FROM issue_remediation_analyses.organization_id
    )
    AND (
      campaign_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.qa_campaigns qc
        WHERE qc.id = issue_remediation_analyses.campaign_id
          AND qc.project_id = issue_remediation_analyses.project_id
          AND qc.organization_id IS NOT DISTINCT FROM issue_remediation_analyses.organization_id
      )
    )
    AND (
      test_run_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.test_runs tr
        WHERE tr.id = issue_remediation_analyses.test_run_id
          AND tr.project_id = issue_remediation_analyses.project_id
          AND tr.organization_id IS NOT DISTINCT FROM issue_remediation_analyses.organization_id
      )
    )
  );

CREATE POLICY "Remediation analyses update by org members or owners" ON public.issue_remediation_analyses
  FOR UPDATE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = issue_remediation_analyses.project_id
          AND p.organization_id = issue_remediation_analyses.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = issue_remediation_analyses.project_id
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
          WHERE p.id = issue_remediation_analyses.project_id
            AND p.organization_id = issue_remediation_analyses.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = issue_remediation_analyses.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.issues iss
      WHERE iss.id = issue_remediation_analyses.issue_id
        AND iss.project_id = issue_remediation_analyses.project_id
        AND iss.organization_id IS NOT DISTINCT FROM issue_remediation_analyses.organization_id
    )
    AND (
      campaign_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.qa_campaigns qc
        WHERE qc.id = issue_remediation_analyses.campaign_id
          AND qc.project_id = issue_remediation_analyses.project_id
          AND qc.organization_id IS NOT DISTINCT FROM issue_remediation_analyses.organization_id
      )
    )
    AND (
      test_run_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.test_runs tr
        WHERE tr.id = issue_remediation_analyses.test_run_id
          AND tr.project_id = issue_remediation_analyses.project_id
          AND tr.organization_id IS NOT DISTINCT FROM issue_remediation_analyses.organization_id
      )
    )
  );

-- 4B. public.autonomous_decisions
DROP POLICY IF EXISTS "Autonomous decisions read by org members or owners" ON public.autonomous_decisions;
DROP POLICY IF EXISTS "Autonomous decisions insert by org members or owners" ON public.autonomous_decisions;

CREATE POLICY "Autonomous decisions read by org members or owners" ON public.autonomous_decisions
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = autonomous_decisions.project_id
          AND p.organization_id = autonomous_decisions.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = autonomous_decisions.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Autonomous decisions insert by org members or owners" ON public.autonomous_decisions
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = autonomous_decisions.project_id
            AND p.organization_id = autonomous_decisions.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = autonomous_decisions.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      campaign_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.qa_campaigns qc
        WHERE qc.id = autonomous_decisions.campaign_id
          AND qc.project_id = autonomous_decisions.project_id
          AND qc.organization_id IS NOT DISTINCT FROM autonomous_decisions.organization_id
      )
    )
    AND (
      test_run_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.test_runs tr
        WHERE tr.id = autonomous_decisions.test_run_id
          AND tr.project_id = autonomous_decisions.project_id
          AND tr.organization_id IS NOT DISTINCT FROM autonomous_decisions.organization_id
      )
    )
  );

-- 4C. public.autonomous_events
DROP POLICY IF EXISTS "Autonomous events read by org members or owners" ON public.autonomous_events;
DROP POLICY IF EXISTS "Autonomous events insert by org members or owners" ON public.autonomous_events;

CREATE POLICY "Autonomous events read by org members or owners" ON public.autonomous_events
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = autonomous_events.project_id
          AND p.organization_id = autonomous_events.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = autonomous_events.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Autonomous events insert by org members or owners" ON public.autonomous_events
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = autonomous_events.project_id
            AND p.organization_id = autonomous_events.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = autonomous_events.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      campaign_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.qa_campaigns qc
        WHERE qc.id = autonomous_events.campaign_id
          AND qc.project_id = autonomous_events.project_id
          AND qc.organization_id IS NOT DISTINCT FROM autonomous_events.organization_id
      )
    )
    AND (
      test_run_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.test_runs tr
        WHERE tr.id = autonomous_events.test_run_id
          AND tr.project_id = autonomous_events.project_id
          AND tr.organization_id IS NOT DISTINCT FROM autonomous_events.organization_id
      )
    )
    AND (
      issue_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.issues iss
        WHERE iss.id = autonomous_events.issue_id
          AND iss.project_id = autonomous_events.project_id
          AND iss.organization_id IS NOT DISTINCT FROM autonomous_events.organization_id
      )
    )
    AND (
      remediation_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.fix_remediations fr
        WHERE fr.id = autonomous_events.remediation_id
          AND fr.project_id = autonomous_events.project_id
          AND fr.organization_id IS NOT DISTINCT FROM autonomous_events.organization_id
      )
    )
  );

-- 4D. public.source_snapshots
DROP POLICY IF EXISTS "Source snapshots read by org members or owners" ON public.source_snapshots;
DROP POLICY IF EXISTS "Source snapshots insert by org members or owners" ON public.source_snapshots;

CREATE POLICY "Source snapshots read by org members or owners" ON public.source_snapshots
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = source_snapshots.project_id
          AND p.organization_id = source_snapshots.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = source_snapshots.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Source snapshots insert by org members or owners" ON public.source_snapshots
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = source_snapshots.project_id
            AND p.organization_id = source_snapshots.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = source_snapshots.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.project_sources ps
      WHERE ps.id = source_snapshots.project_source_id
        AND ps.project_id = source_snapshots.project_id
        AND ps.organization_id IS NOT DISTINCT FROM source_snapshots.organization_id
    )
  );

-- 4E. public.notification_subscriptions
-- Supports 4 explicit mutually-exclusive modes for owner (clerk_user_id = sub):
--   1. Org project subscription: organization_id + project_id aligned & active org member.
--   2. Personal project subscription: organization_id IS NULL + personal project owned by sub.
--   3. Org-wide project-less subscription: organization_id active member + project_id IS NULL.
--   4. User-only subscription: both organization_id IS NULL and project_id IS NULL.
DROP POLICY IF EXISTS "Users can manage their own notification subscriptions" ON public.notification_subscriptions;

CREATE POLICY "Users can manage their own notification subscriptions" ON public.notification_subscriptions
  FOR ALL TO public
  USING (
    clerk_user_id = (auth.jwt() ->> 'sub')
    AND (
      (
        organization_id IS NOT NULL
        AND project_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = notification_subscriptions.project_id
            AND p.organization_id = notification_subscriptions.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND project_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = notification_subscriptions.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
      OR
      (
        organization_id IS NOT NULL
        AND project_id IS NULL
        AND public.is_org_member(organization_id)
      )
      OR
      (
        organization_id IS NULL
        AND project_id IS NULL
      )
    )
  )
  WITH CHECK (
    clerk_user_id = (auth.jwt() ->> 'sub')
    AND (
      (
        organization_id IS NOT NULL
        AND project_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = notification_subscriptions.project_id
            AND p.organization_id = notification_subscriptions.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND project_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = notification_subscriptions.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
      OR
      (
        organization_id IS NOT NULL
        AND project_id IS NULL
        AND public.is_org_member(organization_id)
      )
      OR
      (
        organization_id IS NULL
        AND project_id IS NULL
      )
    )
  );

-- ==============================================================================
-- 5. P85-FIND-05: Organization Metadata Spoofing Remediation
-- ==============================================================================

-- 5A. public.production_signals
DROP POLICY IF EXISTS "Users can view production signals for their organization" ON public.production_signals;
DROP POLICY IF EXISTS "Members can insert production signals" ON public.production_signals;
DROP POLICY IF EXISTS "Members can update production signals" ON public.production_signals;

CREATE POLICY "Users can view production signals for their organization" ON public.production_signals
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = production_signals.project_id
          AND p.organization_id = production_signals.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = production_signals.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Members can insert production signals" ON public.production_signals
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = production_signals.project_id
            AND p.organization_id = production_signals.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = production_signals.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      environment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_environments pe
        WHERE pe.id = production_signals.environment_id
          AND pe.project_id = production_signals.project_id
          AND pe.organization_id IS NOT DISTINCT FROM production_signals.organization_id
      )
    )
  );

CREATE POLICY "Members can update production signals" ON public.production_signals
  FOR UPDATE TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = production_signals.project_id
          AND p.organization_id = production_signals.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = production_signals.project_id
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
          WHERE p.id = production_signals.project_id
            AND p.organization_id = production_signals.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = production_signals.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      environment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_environments pe
        WHERE pe.id = production_signals.environment_id
          AND pe.project_id = production_signals.project_id
          AND pe.organization_id IS NOT DISTINCT FROM production_signals.organization_id
      )
    )
  );

-- 5B. public.signal_correlations
DROP POLICY IF EXISTS "Users can view signal correlations for their organization" ON public.signal_correlations;
DROP POLICY IF EXISTS "Members can insert signal correlations" ON public.signal_correlations;

CREATE POLICY "Users can view signal correlations for their organization" ON public.signal_correlations
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = signal_correlations.project_id
          AND p.organization_id = signal_correlations.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = signal_correlations.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Members can insert signal correlations" ON public.signal_correlations
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = signal_correlations.project_id
            AND p.organization_id = signal_correlations.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = signal_correlations.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM public.production_signals ps
      WHERE ps.id = signal_correlations.signal_id
        AND ps.project_id = signal_correlations.project_id
        AND ps.organization_id IS NOT DISTINCT FROM signal_correlations.organization_id
    )
  );

-- 5C. public.qa_feedback_memory
DROP POLICY IF EXISTS "Users can view qa feedback memory for their organization" ON public.qa_feedback_memory;
DROP POLICY IF EXISTS "Members can insert qa feedback memory" ON public.qa_feedback_memory;

CREATE POLICY "Users can view qa feedback memory for their organization" ON public.qa_feedback_memory
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = qa_feedback_memory.project_id
          AND p.organization_id = qa_feedback_memory.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = qa_feedback_memory.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Members can insert qa feedback memory" ON public.qa_feedback_memory
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = qa_feedback_memory.project_id
            AND p.organization_id = qa_feedback_memory.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = qa_feedback_memory.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      signal_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.production_signals ps
        WHERE ps.id = qa_feedback_memory.signal_id
          AND ps.project_id = qa_feedback_memory.project_id
          AND ps.organization_id IS NOT DISTINCT FROM qa_feedback_memory.organization_id
      )
    )
  );

-- 5D. public.qa_trigger_decisions
DROP POLICY IF EXISTS "Users can view qa trigger decisions for their organization" ON public.qa_trigger_decisions;
DROP POLICY IF EXISTS "Members can insert qa trigger decisions" ON public.qa_trigger_decisions;

CREATE POLICY "Users can view qa trigger decisions for their organization" ON public.qa_trigger_decisions
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = qa_trigger_decisions.project_id
          AND p.organization_id = qa_trigger_decisions.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = qa_trigger_decisions.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

CREATE POLICY "Members can insert qa trigger decisions" ON public.qa_trigger_decisions
  FOR INSERT TO public
  WITH CHECK (
    (
      (
        organization_id IS NOT NULL
        AND public.is_org_member(organization_id)
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = qa_trigger_decisions.project_id
            AND p.organization_id = qa_trigger_decisions.organization_id
        )
      )
      OR
      (
        organization_id IS NULL
        AND EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = qa_trigger_decisions.project_id
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
        )
      )
    )
    AND (
      deployment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployments dep
        WHERE dep.id = qa_trigger_decisions.deployment_id
          AND dep.project_id = qa_trigger_decisions.project_id
          AND dep.organization_id IS NOT DISTINCT FROM qa_trigger_decisions.organization_id
      )
    )
    AND (
      environment_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.project_environments pe
        WHERE pe.id = qa_trigger_decisions.environment_id
          AND pe.project_id = qa_trigger_decisions.project_id
          AND pe.organization_id IS NOT DISTINCT FROM qa_trigger_decisions.organization_id
      )
    )
    AND (
      event_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.deployment_events de
        WHERE de.id = qa_trigger_decisions.event_id
          AND de.project_id = qa_trigger_decisions.project_id
          AND de.organization_id IS NOT DISTINCT FROM qa_trigger_decisions.organization_id
      )
    )
    AND (
      campaign_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.qa_campaigns qc
        WHERE qc.id = qa_trigger_decisions.campaign_id
          AND qc.project_id = qa_trigger_decisions.project_id
          AND qc.organization_id IS NOT DISTINCT FROM qa_trigger_decisions.organization_id
      )
    )
  );

-- ==============================================================================
-- 6. P85-FIND-06: public.test_evidence Test Run & Project Alignment
-- ==============================================================================

DROP POLICY IF EXISTS "Members can view test evidence" ON public.test_evidence;
DROP POLICY IF EXISTS "Members can insert test evidence" ON public.test_evidence;
DROP POLICY IF EXISTS "Members can delete test evidence" ON public.test_evidence;

CREATE POLICY "Members can view test evidence" ON public.test_evidence
  FOR SELECT TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.projects p
      JOIN public.test_runs tr ON tr.id = test_evidence.test_run_id
      WHERE p.id = test_evidence.project_id
        AND tr.project_id = p.id
        AND tr.organization_id IS NOT DISTINCT FROM p.organization_id
        AND (
          (
            p.organization_id IS NOT NULL
            AND public.is_org_member(p.organization_id)
          )
          OR
          (
            p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
            AND tr.created_by = p.created_by
          )
        )
    )
  );

CREATE POLICY "Members can insert test evidence" ON public.test_evidence
  FOR INSERT TO public
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.projects p
      JOIN public.test_runs tr ON tr.id = test_evidence.test_run_id
      WHERE p.id = test_evidence.project_id
        AND tr.project_id = p.id
        AND tr.organization_id IS NOT DISTINCT FROM p.organization_id
        AND (
          (
            p.organization_id IS NOT NULL
            AND public.is_org_member(p.organization_id)
          )
          OR
          (
            p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
            AND tr.created_by = p.created_by
          )
        )
    )
  );

CREATE POLICY "Members can delete test evidence" ON public.test_evidence
  FOR DELETE TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.projects p
      JOIN public.test_runs tr ON tr.id = test_evidence.test_run_id
      WHERE p.id = test_evidence.project_id
        AND tr.project_id = p.id
        AND tr.organization_id IS NOT DISTINCT FROM p.organization_id
        AND (
          (
            p.organization_id IS NOT NULL
            AND public.is_org_member(p.organization_id)
          )
          OR
          (
            p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
            AND tr.created_by = p.created_by
          )
        )
    )
  );

-- ==============================================================================
-- 7. Additional SELECT & Child Policy Hygiene (Section 13)
-- ==============================================================================

-- 7A. public.notification_incidents SELECT (align with Prompt 81 UPDATE policy)
DROP POLICY IF EXISTS "Org members can view incidents" ON public.notification_incidents;
CREATE POLICY "Org members can view incidents" ON public.notification_incidents
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = notification_incidents.project_id
          AND p.organization_id = notification_incidents.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = notification_incidents.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

-- 7B. public.notification_incident_events SELECT
DROP POLICY IF EXISTS "Org members can view incident events" ON public.notification_incident_events;
CREATE POLICY "Org members can view incident events" ON public.notification_incident_events
  FOR SELECT TO public
  USING (
    EXISTS (
      SELECT 1 FROM public.notification_incidents ni
      JOIN public.projects p ON p.id = ni.project_id
      WHERE ni.id = notification_incident_events.incident_id
        AND (
          (
            ni.organization_id IS NOT NULL
            AND public.is_org_member(ni.organization_id)
            AND p.organization_id = ni.organization_id
          )
          OR
          (
            ni.organization_id IS NULL
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
          )
        )
    )
  );

-- 7C. public.ai_insights SELECT
DROP POLICY IF EXISTS "Members can view AI insights" ON public.ai_insights;
CREATE POLICY "Members can view AI insights" ON public.ai_insights
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = ai_insights.project_id
          AND p.organization_id = ai_insights.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = ai_insights.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

-- 7D. public.change_analyses SELECT
DROP POLICY IF EXISTS "Change analyses read by org members or owners" ON public.change_analyses;
CREATE POLICY "Change analyses read by org members or owners" ON public.change_analyses
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = change_analyses.project_id
          AND p.organization_id = change_analyses.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = change_analyses.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

-- 7E. public.cicd_gate_results SELECT
DROP POLICY IF EXISTS "CICD gate results read by org members or owners" ON public.cicd_gate_results;
CREATE POLICY "CICD gate results read by org members or owners" ON public.cicd_gate_results
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = cicd_gate_results.project_id
          AND p.organization_id = cicd_gate_results.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = cicd_gate_results.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

-- 7F. public.cicd_webhook_events SELECT (supports nullable project_id on org webhooks)
DROP POLICY IF EXISTS "CICD webhook events read by org members or owners" ON public.cicd_webhook_events;
CREATE POLICY "CICD webhook events read by org members or owners" ON public.cicd_webhook_events
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND (
        project_id IS NULL
        OR EXISTS (
          SELECT 1 FROM public.projects p
          WHERE p.id = cicd_webhook_events.project_id
            AND p.organization_id = cicd_webhook_events.organization_id
        )
      )
    )
    OR
    (
      organization_id IS NULL
      AND project_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = cicd_webhook_events.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

-- 7G. public.fix_evidence SELECT & INSERT (explicit project org/NULL alignment)
DROP POLICY IF EXISTS "Fix evidence read by org members or owners" ON public.fix_evidence;
DROP POLICY IF EXISTS "Fix evidence insert by org members or owners" ON public.fix_evidence;

CREATE POLICY "Fix evidence read by org members or owners" ON public.fix_evidence
  FOR SELECT TO public
  USING (
    EXISTS (
      SELECT 1 FROM public.fix_remediations fr
      JOIN public.projects p ON p.id = fr.project_id
      WHERE fr.id = fix_evidence.remediation_id
        AND (
          (
            fr.organization_id IS NOT NULL
            AND public.is_org_member(fr.organization_id)
            AND p.organization_id = fr.organization_id
          )
          OR
          (
            fr.organization_id IS NULL
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
          )
        )
    )
  );

CREATE POLICY "Fix evidence insert by org members or owners" ON public.fix_evidence
  FOR INSERT TO public
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.fix_remediations fr
      JOIN public.projects p ON p.id = fr.project_id
      WHERE fr.id = fix_evidence.remediation_id
        AND (
          (
            fr.organization_id IS NOT NULL
            AND public.is_org_member(fr.organization_id)
            AND p.organization_id = fr.organization_id
          )
          OR
          (
            fr.organization_id IS NULL
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
          )
        )
    )
  );

-- 7H. public.issue_occurrences SELECT
DROP POLICY IF EXISTS "Occurrences read by organization members" ON public.issue_occurrences;
CREATE POLICY "Occurrences read by organization members" ON public.issue_occurrences
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = issue_occurrences.project_id
          AND p.organization_id = issue_occurrences.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = issue_occurrences.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

-- 7I. public.qa_campaign_tasks SELECT
DROP POLICY IF EXISTS "Campaign tasks read by organization members or owners" ON public.qa_campaign_tasks;
CREATE POLICY "Campaign tasks read by organization members or owners" ON public.qa_campaign_tasks
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = qa_campaign_tasks.project_id
          AND p.organization_id = qa_campaign_tasks.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = qa_campaign_tasks.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

-- 7J. public.qa_history_signals SELECT
DROP POLICY IF EXISTS "Signals read by organization members or owners" ON public.qa_history_signals;
CREATE POLICY "Signals read by organization members or owners" ON public.qa_history_signals
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = qa_history_signals.project_id
          AND p.organization_id = qa_history_signals.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = qa_history_signals.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

-- 7K. public.reports SELECT
DROP POLICY IF EXISTS "Members can view reports" ON public.reports;
CREATE POLICY "Members can view reports" ON public.reports
  FOR SELECT TO public
  USING (
    (
      organization_id IS NOT NULL
      AND public.is_org_member(organization_id)
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = reports.project_id
          AND p.organization_id = reports.organization_id
      )
    )
    OR
    (
      organization_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.projects p
        WHERE p.id = reports.project_id
          AND p.organization_id IS NULL
          AND p.created_by = (auth.jwt() ->> 'sub')
      )
    )
  );

-- 7L. public.source_health_observations SELECT & INSERT (explicit project org/NULL alignment)
DROP POLICY IF EXISTS "Source health read by org members or owners" ON public.source_health_observations;
DROP POLICY IF EXISTS "Source health insert by org members or owners" ON public.source_health_observations;

CREATE POLICY "Source health read by org members or owners" ON public.source_health_observations
  FOR SELECT TO public
  USING (
    EXISTS (
      SELECT 1 FROM public.project_sources ps
      JOIN public.projects p ON p.id = ps.project_id
      WHERE ps.id = source_health_observations.project_source_id
        AND (
          (
            ps.organization_id IS NOT NULL
            AND public.is_org_member(ps.organization_id)
            AND p.organization_id = ps.organization_id
          )
          OR
          (
            ps.organization_id IS NULL
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
          )
        )
    )
  );

CREATE POLICY "Source health insert by org members or owners" ON public.source_health_observations
  FOR INSERT TO public
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_sources ps
      JOIN public.projects p ON p.id = ps.project_id
      WHERE ps.id = source_health_observations.project_source_id
        AND (
          (
            ps.organization_id IS NOT NULL
            AND public.is_org_member(ps.organization_id)
            AND p.organization_id = ps.organization_id
          )
          OR
          (
            ps.organization_id IS NULL
            AND p.organization_id IS NULL
            AND p.created_by = (auth.jwt() ->> 'sub')
          )
        )
    )
  );

-- ==============================================================================
-- 8. P85-FIND-07: Scope All 19 Service-Role ALL Policies Strictly TO service_role
-- ==============================================================================

DROP POLICY IF EXISTS "Autonomous decisions service role full access" ON public.autonomous_decisions;
CREATE POLICY "Autonomous decisions service role full access" ON public.autonomous_decisions
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Autonomous events service role full access" ON public.autonomous_events;
CREATE POLICY "Autonomous events service role full access" ON public.autonomous_events
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on change_analyses" ON public.change_analyses;
CREATE POLICY "Service role full access on change_analyses" ON public.change_analyses
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on cicd_gate_results" ON public.cicd_gate_results;
CREATE POLICY "Service role full access on cicd_gate_results" ON public.cicd_gate_results
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on cicd_webhook_events" ON public.cicd_webhook_events;
CREATE POLICY "Service role full access on cicd_webhook_events" ON public.cicd_webhook_events
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Fix evidence service role full access" ON public.fix_evidence;
CREATE POLICY "Fix evidence service role full access" ON public.fix_evidence
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on occurrences" ON public.issue_occurrences;
CREATE POLICY "Service role full access on occurrences" ON public.issue_occurrences
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Remediation analyses service role full access" ON public.issue_remediation_analyses;
CREATE POLICY "Remediation analyses service role full access" ON public.issue_remediation_analyses
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on notification_deliveries" ON public.notification_deliveries;
CREATE POLICY "Service role full access on notification_deliveries" ON public.notification_deliveries
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on notification_delivery_attempts" ON public.notification_delivery_attempts;
CREATE POLICY "Service role full access on notification_delivery_attempts" ON public.notification_delivery_attempts
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on notification_incident_events" ON public.notification_incident_events;
CREATE POLICY "Service role full access on notification_incident_events" ON public.notification_incident_events
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on notification_incidents" ON public.notification_incidents;
CREATE POLICY "Service role full access on notification_incidents" ON public.notification_incidents
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on notification_preferences" ON public.notification_preferences;
CREATE POLICY "Service role full access on notification_preferences" ON public.notification_preferences
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on notification_subscriptions" ON public.notification_subscriptions;
CREATE POLICY "Service role full access on notification_subscriptions" ON public.notification_subscriptions
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on notification_suppressions" ON public.notification_suppressions;
CREATE POLICY "Service role full access on notification_suppressions" ON public.notification_suppressions
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on qa_campaign_tasks" ON public.qa_campaign_tasks;
CREATE POLICY "Service role full access on qa_campaign_tasks" ON public.qa_campaign_tasks
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Service role full access on qa_history_signals" ON public.qa_history_signals;
CREATE POLICY "Service role full access on qa_history_signals" ON public.qa_history_signals
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Source health service role full access" ON public.source_health_observations;
CREATE POLICY "Source health service role full access" ON public.source_health_observations
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

DROP POLICY IF EXISTS "Source snapshots service role full access" ON public.source_snapshots;
CREATE POLICY "Source snapshots service role full access" ON public.source_snapshots
  FOR ALL TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

-- ==============================================================================
-- 9. P85-FIND-09: Database Table Grants Least Privilege & Default ACLs
-- ==============================================================================

-- 9A. Revoke bulk/DDL/trigger/FK-probe privileges across ALL public tables
REVOKE TRUNCATE, TRIGGER, REFERENCES ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- 9B. Revoke unauthenticated write privileges across ALL public tables
--     (SELECT remains RLS-gated returning [] on client-queried tables).
REVOKE INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon;

-- 9C. Revoke client write privileges on backend-written SELECT-only tables
REVOKE INSERT, UPDATE, DELETE ON TABLE
  public.activity_events,
  public.ai_insights,
  public.change_analyses,
  public.cicd_gate_results,
  public.cicd_webhook_events,
  public.issue_occurrences,
  public.notification_deliveries,
  public.notification_delivery_attempts,
  public.notification_incident_events,
  public.notification_suppressions,
  public.qa_campaign_tasks,
  public.qa_history_signals,
  public.reports
FROM PUBLIC, anon, authenticated;

-- 9D. Revoke UPDATE/DELETE on newly audited append-only (INSERT+SELECT) tables
REVOKE UPDATE, DELETE ON TABLE
  public.autonomous_decisions,
  public.autonomous_events,
  public.deployment_events,
  public.fix_evidence,
  public.qa_feedback_memory,
  public.qa_trigger_decisions,
  public.signal_correlations,
  public.source_health_observations,
  public.source_snapshots
FROM PUBLIC, anon, authenticated;

-- 9E. Revoke unused INSERT/DELETE/UPDATE privileges matching table mutation surface
REVOKE INSERT, DELETE ON TABLE
  public.notifications,
  public.profiles
FROM PUBLIC, anon, authenticated;

REVOKE DELETE ON TABLE
  public.deployment_snapshots,
  public.issue_remediation_analyses,
  public.notification_incidents,
  public.production_signals
FROM PUBLIC, anon, authenticated;

REVOKE INSERT ON TABLE
  public.notification_incidents
FROM PUBLIC, anon, authenticated;

REVOKE UPDATE ON TABLE
  public.test_evidence
FROM PUBLIC, anon, authenticated;

-- 9F. Harden default privileges for future objects created by postgres in public
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLES FROM authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon;

COMMIT;
