-- ==============================================================================
-- Prompt 90 Phase 5: Webhook Idempotency & Project-Scoped Signal Deduplication
-- Target: LOCAL PostgreSQL development stack only (never run against production)
-- ==============================================================================

-- 1. Durable Clerk webhook delivery idempotency ledger (`svix-id` dedup + status tracking)
CREATE TABLE IF NOT EXISTS public.clerk_webhook_events (
  svix_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PROCESSING', 'PROCESSED', 'FAILED')),
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ
);

ALTER TABLE public.clerk_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.clerk_webhook_events FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.clerk_webhook_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.clerk_webhook_events TO service_role;

DROP POLICY IF EXISTS "Service role full access on clerk_webhook_events" ON public.clerk_webhook_events;
CREATE POLICY "Service role full access on clerk_webhook_events"
  ON public.clerk_webhook_events
  FOR ALL
  TO service_role
  USING ((auth.jwt() ->> 'role') = 'service_role')
  WITH CHECK ((auth.jwt() ->> 'role') = 'service_role');

CREATE INDEX IF NOT EXISTS idx_clerk_webhook_events_status_created
  ON public.clerk_webhook_events (status, created_at DESC);

-- 2. Scope production_signals deduplication index by project_id so different
-- tenants/projects never collide on provider_signal_id.
DROP INDEX IF EXISTS public.idx_production_signals_provider_id;
CREATE UNIQUE INDEX IF NOT EXISTS idx_production_signals_project_provider_id
  ON public.production_signals (project_id, provider, provider_signal_id)
  WHERE provider_signal_id IS NOT NULL;
