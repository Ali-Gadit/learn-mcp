-- Migration 015: SaaS billing plans, company subscriptions, checkout sessions,
-- idempotent webhook ledger, and narrow SECURITY DEFINER session lookup helpers.

CREATE TABLE IF NOT EXISTS public.billing_plans (
  plan_id TEXT PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  display_name TEXT NOT NULL,
  monthly_price_cents INTEGER NOT NULL CHECK (monthly_price_cents >= 0),
  monthly_call_limit INTEGER NOT NULL CHECK (monthly_call_limit > 0),
  max_import_rows INTEGER NOT NULL CHECK (max_import_rows > 0),
  monthly_report_limit INTEGER NOT NULL CHECK (monthly_report_limit >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.billing_plans (
  plan_id,
  display_name,
  monthly_price_cents,
  monthly_call_limit,
  max_import_rows,
  monthly_report_limit
)
VALUES
  ('free', 'Stockroom Free', 0, 50, 25, 2),
  ('pro', 'Stockroom Pro', 2900, 1000, 250, 25),
  ('team', 'Stockroom Team', 9900, 10000, 500, 200)
ON CONFLICT (plan_id) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  monthly_price_cents = EXCLUDED.monthly_price_cents,
  monthly_call_limit = EXCLUDED.monthly_call_limit,
  max_import_rows = EXCLUDED.max_import_rows,
  monthly_report_limit = EXCLUDED.monthly_report_limit,
  updated_at = NOW();

GRANT SELECT ON public.billing_plans TO stockroom_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.billing_plans FROM PUBLIC, stockroom_app;

CREATE TABLE IF NOT EXISTS public.company_subscriptions (
  org_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL DEFAULT 'free' REFERENCES public.billing_plans(plan_id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'cancelled')),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  last_event_created_at BIGINT NOT NULL DEFAULT 0 CHECK (last_event_created_at >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_company_subscriptions_stripe_sub
  ON public.company_subscriptions (stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.billing_checkout_sessions (
  session_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  initiated_by_user_id TEXT NOT NULL,
  target_plan_id TEXT NOT NULL REFERENCES public.billing_plans(plan_id),
  checkout_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'expired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_billing_checkout_org_created
  ON public.billing_checkout_sessions (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.processed_stripe_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  stripe_created_at BIGINT NOT NULL CHECK (stripe_created_at >= 0),
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.company_subscriptions,
  public.billing_checkout_sessions
TO stockroom_app;

GRANT SELECT, INSERT ON public.processed_stripe_events TO stockroom_app;

REVOKE TRUNCATE ON
  public.company_subscriptions,
  public.billing_checkout_sessions,
  public.processed_stripe_events
FROM PUBLIC, stockroom_app, neondb_owner;

ALTER TABLE public.company_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_subscriptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.company_subscriptions;
CREATE POLICY tenant_isolation ON public.company_subscriptions
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.billing_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_checkout_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.billing_checkout_sessions;
CREATE POLICY tenant_isolation ON public.billing_checkout_sessions
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.processed_stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.processed_stripe_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.processed_stripe_events;
CREATE POLICY tenant_isolation ON public.processed_stripe_events
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Narrow webhook lookup helpers: Stripe webhooks arrive without a user session or
-- tenant GUC and must resolve org_id strictly from server-recorded session/subscription IDs,
-- never from spoofable webhook payload metadata.
CREATE OR REPLACE FUNCTION public.resolve_billing_checkout_session(p_session_id TEXT)
RETURNS TABLE (
  org_id TEXT,
  target_plan_id TEXT,
  session_status TEXT,
  tenant_tier TEXT,
  tenant_binding TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    b.org_id,
    b.target_plan_id,
    b.status AS session_status,
    COALESCE(t.tier, 'shared') AS tenant_tier,
    COALESCE(t.database_binding, 'HYPERDRIVE') AS tenant_binding
  FROM public.billing_checkout_sessions b
  LEFT JOIN public.tenants t ON t.org_id = b.org_id
  WHERE b.session_id = p_session_id
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.resolve_billing_subscription_org(p_stripe_subscription_id TEXT)
RETURNS TABLE (
  org_id TEXT,
  plan_id TEXT,
  subscription_status TEXT,
  tenant_tier TEXT,
  tenant_binding TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    c.org_id,
    c.plan_id,
    c.status AS subscription_status,
    COALESCE(t.tier, 'shared') AS tenant_tier,
    COALESCE(t.database_binding, 'HYPERDRIVE') AS tenant_binding
  FROM public.company_subscriptions c
  LEFT JOIN public.tenants t ON t.org_id = c.org_id
  WHERE c.stripe_subscription_id = p_stripe_subscription_id
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.resolve_billing_checkout_session(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_billing_subscription_org(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_billing_checkout_session(TEXT) TO stockroom_app;
GRANT EXECUTE ON FUNCTION public.resolve_billing_subscription_org(TEXT) TO stockroom_app;
