-- Migration 013: Transactional event outbox, domain events, threshold dedup, and subscriptions (Forced RLS)

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS monthly_sales_threshold_cents INTEGER NOT NULL DEFAULT 100000 CHECK (monthly_sales_threshold_cents >= 0);

CREATE TABLE IF NOT EXISTS public.domain_events (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('order.created', 'sales.threshold_reached')),
  payload_json JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_domain_events_org_occurred
  ON public.domain_events (org_id, occurred_at DESC, event_id DESC);

CREATE TABLE IF NOT EXISTS public.event_outbox (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('order.created', 'sales.threshold_reached')),
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, event_id)
);

CREATE TABLE IF NOT EXISTS public.monthly_threshold_alerts (
  org_id TEXT NOT NULL,
  month_key TEXT NOT NULL,
  threshold_cents INTEGER NOT NULL CHECK (threshold_cents >= 0),
  event_id TEXT NOT NULL,
  month_revenue_cents INTEGER NOT NULL,
  crossed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, month_key, threshold_cents)
);

CREATE TABLE IF NOT EXISTS public.event_subscriptions (
  org_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  event_types TEXT[] NOT NULL,
  delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('poll', 'push', 'webhook')),
  webhook_url TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, subscription_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.domain_events,
  public.event_outbox,
  public.monthly_threshold_alerts,
  public.event_subscriptions
TO stockroom_app;

REVOKE TRUNCATE ON
  public.domain_events,
  public.event_outbox,
  public.monthly_threshold_alerts,
  public.event_subscriptions
FROM PUBLIC, stockroom_app, neondb_owner;

ALTER TABLE public.domain_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.domain_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.domain_events;
CREATE POLICY tenant_isolation ON public.domain_events
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.event_outbox;
CREATE POLICY tenant_isolation ON public.event_outbox
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.monthly_threshold_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monthly_threshold_alerts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.monthly_threshold_alerts;
CREATE POLICY tenant_isolation ON public.monthly_threshold_alerts
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.event_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_subscriptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.event_subscriptions;
CREATE POLICY tenant_isolation ON public.event_subscriptions
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
