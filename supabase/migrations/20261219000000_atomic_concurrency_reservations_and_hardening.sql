-- ==============================================================================
-- Migration: 20261219000000_atomic_concurrency_reservations_and_hardening.sql
-- Description: Prompt 93 Security & Concurrency Hardening:
--   - Phase B: Tighten storage.objects RLS on `test-evidence` to exact folder
--              depths (`= 4` for org, `= 3` for personal) and reject backslashes.
--   - Phase C: Deterministic oldest-first expired window cleanup in
--              `consume_rate_limit()` and atomic advisory-locked execution
--              concurrency slot reservation table & service_role RPCs
--              (`private.execution_concurrency_reservations`).
--   - Phase E: Index on `private.account_deletion_audit_logs (actor_user_id, created_at DESC)`.
-- Target: LOCAL PostgreSQL development stack (do not push to production without
--         Prompt 91 Phase A production migration checklist).
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Phase B — Tighten `test-evidence` Storage RLS exact depth & separator rules
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Tenant members can view test-evidence objects" ON storage.objects;
CREATE POLICY "Tenant members can view test-evidence objects"
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'test-evidence'
    AND name !~ '[\\]'
    AND name !~ '(^|/)\.\.(/|$)'
    AND (
      (
        array_length(storage.foldername(name), 1) = 4
        AND (storage.foldername(name))[1] = 'org'
        AND (storage.foldername(name))[2] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND (storage.foldername(name))[3] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND (storage.foldername(name))[4] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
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
        array_length(storage.foldername(name), 1) = 3
        AND (storage.foldername(name))[1] = 'personal'
        AND (storage.foldername(name))[2] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND (storage.foldername(name))[3] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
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

-- ------------------------------------------------------------------------------
-- 2. Phase C — Deterministic rate-limit cleanup ordering
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.consume_rate_limit(
  p_bucket_key text,
  p_limit integer,
  p_window_seconds integer
)
RETURNS TABLE(
  allowed boolean,
  current_count integer,
  remaining integer,
  reset_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $function$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_epoch bigint := floor(extract(epoch from v_now))::bigint;
  v_window bigint := GREATEST(COALESCE(p_window_seconds, 60), 1);
  v_limit integer := GREATEST(COALESCE(p_limit, 1), 1);
  v_window_start_epoch bigint := (v_epoch / v_window) * v_window;
  v_window_start timestamptz := to_timestamp(v_window_start_epoch);
  v_reset_at timestamptz := to_timestamp(v_window_start_epoch + v_window);
  v_count integer;
BEGIN
  IF COALESCE(auth.jwt() ->> 'role', '') IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'permission denied: consume_rate_limit requires service_role authorization'
      USING ERRCODE = '42501';
  END IF;

  IF p_bucket_key IS NULL OR length(trim(p_bucket_key)) = 0 OR length(p_bucket_key) > 256 THEN
    RAISE EXCEPTION 'invalid rate limit bucket key'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO private.api_rate_limits (bucket_key, window_start, expires_at, hit_count, updated_at)
  VALUES (p_bucket_key, v_window_start, v_reset_at, 1, v_now)
  ON CONFLICT (bucket_key, window_start) DO UPDATE
  SET
    hit_count = private.api_rate_limits.hit_count + 1,
    expires_at = GREATEST(private.api_rate_limits.expires_at, EXCLUDED.expires_at),
    updated_at = v_now
  RETURNING private.api_rate_limits.hit_count INTO v_count;

  DELETE FROM private.api_rate_limits
  WHERE (bucket_key, window_start) IN (
    SELECT rl.bucket_key, rl.window_start
    FROM private.api_rate_limits rl
    WHERE rl.expires_at < v_now - interval '5 minutes'
    ORDER BY rl.expires_at ASC
    LIMIT 50
  );

  allowed := v_count <= v_limit;
  current_count := v_count;
  remaining := GREATEST(v_limit - v_count, 0);
  reset_at := v_reset_at;
  RETURN NEXT;
END;
$function$;

REVOKE ALL ON FUNCTION public.consume_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_rate_limit(text, integer, integer) TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Phase C — Atomic concurrency reservations (`private.execution_concurrency_reservations`)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private.execution_concurrency_reservations (
  slot_key text PRIMARY KEY,
  user_id text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('TEST_RUN_USER', 'CAMPAIGN_USER', 'CAMPAIGN_PROJECT')),
  resource_id uuid,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_private_concurrency_user_scope_exp
  ON private.execution_concurrency_reservations (user_id, scope, expires_at);

CREATE INDEX IF NOT EXISTS idx_private_concurrency_resource
  ON private.execution_concurrency_reservations (resource_id)
  WHERE resource_id IS NOT NULL;

ALTER TABLE private.execution_concurrency_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.execution_concurrency_reservations FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE private.execution_concurrency_reservations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE private.execution_concurrency_reservations TO service_role;

DROP POLICY IF EXISTS "Service role only on private.execution_concurrency_reservations" ON private.execution_concurrency_reservations;
CREATE POLICY "Service role only on private.execution_concurrency_reservations"
  ON private.execution_concurrency_reservations
  FOR ALL
  TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

CREATE OR REPLACE FUNCTION public.acquire_execution_concurrency_slot(
  p_user_id text,
  p_scope text,
  p_slot_key text,
  p_limit integer,
  p_ttl_seconds integer DEFAULT 1800
)
RETURNS TABLE(
  acquired boolean,
  active_count integer,
  limit_value integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $function$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_limit integer := GREATEST(COALESCE(p_limit, 1), 1);
  v_ttl integer := GREATEST(COALESCE(p_ttl_seconds, 1800), 10);
  v_reservation_count integer := 0;
  v_untracked_live_count integer := 0;
  v_total_active integer := 0;
BEGIN
  IF COALESCE(auth.jwt() ->> 'role', '') IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'permission denied: acquire_execution_concurrency_slot requires service_role authorization'
      USING ERRCODE = '42501';
  END IF;

  IF p_user_id IS NULL OR length(trim(p_user_id)) = 0 THEN
    RAISE EXCEPTION 'invalid concurrency user_id' USING ERRCODE = '22023';
  END IF;

  IF p_scope NOT IN ('TEST_RUN_USER', 'CAMPAIGN_USER', 'CAMPAIGN_PROJECT') THEN
    RAISE EXCEPTION 'invalid concurrency scope' USING ERRCODE = '22023';
  END IF;

  IF p_slot_key IS NULL OR length(trim(p_slot_key)) = 0 OR length(p_slot_key) > 256 THEN
    RAISE EXCEPTION 'invalid concurrency slot_key' USING ERRCODE = '22023';
  END IF;

  -- Serialize concurrent callers targeting the same user/project scope
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_user_id || ':' || p_scope));

  -- Reap expired reservations globally (bounded) and completed/cancelled resources for this user/scope
  DELETE FROM private.execution_concurrency_reservations r
  WHERE r.expires_at < v_now
    OR (
      r.user_id = p_user_id
      AND r.scope = p_scope
      AND r.resource_id IS NOT NULL
      AND (
        (
          p_scope = 'TEST_RUN_USER'
          AND NOT EXISTS (
            SELECT 1 FROM public.test_runs tr
            WHERE tr.id = r.resource_id AND tr.status IN ('queued', 'running')
          )
        )
        OR
        (
          p_scope IN ('CAMPAIGN_USER', 'CAMPAIGN_PROJECT')
          AND NOT EXISTS (
            SELECT 1 FROM public.qa_campaigns c
            WHERE c.id = r.resource_id AND c.status IN ('QUEUED', 'PLANNING', 'RUNNING')
          )
        )
      )
    );

  SELECT count(*)::integer INTO v_reservation_count
  FROM private.execution_concurrency_reservations r
  WHERE r.user_id = p_user_id
    AND r.scope = p_scope
    AND r.slot_key <> p_slot_key
    AND r.expires_at >= v_now;

  -- Include any live active rows not yet tracked by a reservation row
  IF p_scope = 'TEST_RUN_USER' THEN
    SELECT count(*)::integer INTO v_untracked_live_count
    FROM public.test_runs tr
    WHERE tr.created_by = p_user_id
      AND tr.status IN ('queued', 'running')
      AND NOT EXISTS (
        SELECT 1 FROM private.execution_concurrency_reservations r
        WHERE r.resource_id = tr.id AND r.scope = 'TEST_RUN_USER'
      );
  ELSIF p_scope = 'CAMPAIGN_USER' THEN
    SELECT count(*)::integer INTO v_untracked_live_count
    FROM public.qa_campaigns c
    JOIN public.projects p ON p.id = c.project_id
    WHERE p.created_by = p_user_id
      AND c.status IN ('QUEUED', 'PLANNING', 'RUNNING')
      AND NOT EXISTS (
        SELECT 1 FROM private.execution_concurrency_reservations r
        WHERE r.resource_id = c.id AND r.scope = 'CAMPAIGN_USER'
      );
  ELSIF p_scope = 'CAMPAIGN_PROJECT' THEN
    SELECT count(*)::integer INTO v_untracked_live_count
    FROM public.qa_campaigns c
    WHERE c.project_id::text = p_user_id
      AND c.status IN ('QUEUED', 'PLANNING', 'RUNNING')
      AND NOT EXISTS (
        SELECT 1 FROM private.execution_concurrency_reservations r
        WHERE r.resource_id = c.id AND r.scope = 'CAMPAIGN_PROJECT'
      );
  END IF;

  v_total_active := v_reservation_count + v_untracked_live_count;

  IF v_total_active >= v_limit THEN
    acquired := false;
    active_count := v_total_active;
    limit_value := v_limit;
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO private.execution_concurrency_reservations (slot_key, user_id, scope, expires_at)
  VALUES (p_slot_key, p_user_id, p_scope, v_now + (v_ttl || ' seconds')::interval)
  ON CONFLICT (slot_key) DO UPDATE
  SET expires_at = EXCLUDED.expires_at;

  acquired := true;
  active_count := v_total_active + 1;
  limit_value := v_limit;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.attach_concurrency_slot_resource(
  p_slot_key text,
  p_resource_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $function$
BEGIN
  IF COALESCE(auth.jwt() ->> 'role', '') IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'permission denied: attach_concurrency_slot_resource requires service_role authorization'
      USING ERRCODE = '42501';
  END IF;

  UPDATE private.execution_concurrency_reservations
  SET resource_id = p_resource_id
  WHERE slot_key = p_slot_key;
END;
$function$;

CREATE OR REPLACE FUNCTION public.release_execution_concurrency_slot(
  p_slot_key text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $function$
BEGIN
  IF COALESCE(auth.jwt() ->> 'role', '') IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'permission denied: release_execution_concurrency_slot requires service_role authorization'
      USING ERRCODE = '42501';
  END IF;

  DELETE FROM private.execution_concurrency_reservations
  WHERE slot_key = p_slot_key;
END;
$function$;

REVOKE ALL ON FUNCTION public.acquire_execution_concurrency_slot(text, text, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_execution_concurrency_slot(text, text, text, integer, integer) TO service_role;

REVOKE ALL ON FUNCTION public.attach_concurrency_slot_resource(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_concurrency_slot_resource(text, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.release_execution_concurrency_slot(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_execution_concurrency_slot(text) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Phase E — Actor audit index
-- ------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_private_deletion_audit_actor
  ON private.account_deletion_audit_logs (actor_user_id, created_at DESC);

COMMIT;
