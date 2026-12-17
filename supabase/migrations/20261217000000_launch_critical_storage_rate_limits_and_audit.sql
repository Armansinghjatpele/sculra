-- ==============================================================================
-- Migration: 20261217000000_launch_critical_storage_rate_limits_and_audit.sql
-- Description: Prompt 92 Launch-Critical Implementation:
--   - Phase B: Provision private `test-evidence` Supabase Storage bucket with
--              10 MiB object cap, strict MIME allowlist, and tenant-scoped
--              storage.objects RLS policies (org/<org>/<proj>/<run>/... and
--              personal/<proj>/<run>/...).
--   - Phase D: Add private.api_rate_limits and service-role atomic RPC
--              public.consume_rate_limit(text, integer, integer) for durable
--              distributed server-side rate limiting.
--   - Phase E: Add private.account_deletion_audit_logs for fail-closed project
--              and account deletion traceability without retaining customer PII.
-- Target: LOCAL PostgreSQL development stack (do not apply directly to prod
--         without running the Prompt 91 Phase A production migration checklist).
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Phase B — Private `test-evidence` Storage bucket & tenant-scoped RLS
-- ------------------------------------------------------------------------------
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

-- Strictly scope object reads to active organization members or personal project
-- owners matching the deterministic folder hierarchy:
--   org/<organization_uuid>/<project_uuid>/<run_uuid>/<timestamp>_<filename>
--   personal/<project_uuid>/<run_uuid>/<timestamp>_<filename>
DROP POLICY IF EXISTS "Tenant members can view test-evidence objects" ON storage.objects;
CREATE POLICY "Tenant members can view test-evidence objects"
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'test-evidence'
    AND name !~ '(^|/)\.\.(/|$)'
    AND (
      (
        array_length(storage.foldername(name), 1) >= 4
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
        array_length(storage.foldername(name), 1) >= 3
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

-- Restrict object writes/updates/deletes strictly to trusted service_role backend workers & API handlers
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

-- ------------------------------------------------------------------------------
-- 2. Phase D — Private distributed rate limit store & atomic RPC
-- ------------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS private;

CREATE TABLE IF NOT EXISTS private.api_rate_limits (
  bucket_key text NOT NULL,
  window_start timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  hit_count integer NOT NULL DEFAULT 1 CHECK (hit_count >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket_key, window_start)
);

CREATE INDEX IF NOT EXISTS idx_private_api_rate_limits_expires_at
  ON private.api_rate_limits (expires_at);

ALTER TABLE private.api_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.api_rate_limits FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE private.api_rate_limits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE private.api_rate_limits TO service_role;

DROP POLICY IF EXISTS "Service role only on private.api_rate_limits" ON private.api_rate_limits;
CREATE POLICY "Service role only on private.api_rate_limits"
  ON private.api_rate_limits
  FOR ALL
  TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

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

  -- Bounded cleanup of expired windows to keep table compact without lock spikes.
  DELETE FROM private.api_rate_limits
  WHERE (bucket_key, window_start) IN (
    SELECT rl.bucket_key, rl.window_start
    FROM private.api_rate_limits rl
    WHERE rl.expires_at < v_now - interval '5 minutes'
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
-- 3. Phase E — Private deletion audit log (non-PII operational traceability)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private.account_deletion_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target_type text NOT NULL CHECK (target_type IN ('PROJECT', 'ACCOUNT')),
  target_id text NOT NULL,
  actor_user_id text NOT NULL,
  organization_id uuid,
  status text NOT NULL CHECK (status IN ('STARTED', 'COMPLETED', 'FAILED', 'BLOCKED')),
  storage_objects_deleted integer NOT NULL DEFAULT 0,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_private_deletion_audit_target
  ON private.account_deletion_audit_logs (target_type, target_id, created_at DESC);

ALTER TABLE private.account_deletion_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.account_deletion_audit_logs FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE private.account_deletion_audit_logs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE private.account_deletion_audit_logs TO service_role;

DROP POLICY IF EXISTS "Service role only on private.account_deletion_audit_logs" ON private.account_deletion_audit_logs;
CREATE POLICY "Service role only on private.account_deletion_audit_logs"
  ON private.account_deletion_audit_logs
  FOR ALL
  TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

CREATE OR REPLACE FUNCTION public.record_deletion_audit(
  p_target_type text,
  p_target_id text,
  p_actor_user_id text,
  p_organization_id uuid,
  p_status text,
  p_storage_objects_deleted integer DEFAULT 0,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $function$
DECLARE
  v_id uuid;
BEGIN
  IF COALESCE(auth.jwt() ->> 'role', '') IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'permission denied: record_deletion_audit requires service_role authorization'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO private.account_deletion_audit_logs (
    target_type,
    target_id,
    actor_user_id,
    organization_id,
    status,
    storage_objects_deleted,
    metadata,
    completed_at
  )
  VALUES (
    p_target_type,
    p_target_id,
    p_actor_user_id,
    p_organization_id,
    p_status,
    GREATEST(COALESCE(p_storage_objects_deleted, 0), 0),
    COALESCE(p_metadata, '{}'::jsonb),
    CASE WHEN p_status IN ('COMPLETED', 'FAILED', 'BLOCKED') THEN pg_catalog.now() ELSE NULL END
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.record_deletion_audit(text, text, text, uuid, text, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_deletion_audit(text, text, text, uuid, text, integer, jsonb) TO service_role;

COMMIT;
