-- Self-Serve SaaS Plans & Stripe Test-Mode Billing (Forced RLS + Narrow Webhook Lookup)

CREATE TABLE IF NOT EXISTS public.billing_plans (
  plan_id TEXT PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  display_name TEXT NOT NULL,
  monthly_price_cents INTEGER NOT NULL CHECK (monthly_price_cents >= 0),
  monthly_call_limit INTEGER NOT NULL CHECK (monthly_call_limit > 0),
  max_import_rows INTEGER NOT NULL CHECK (max_import_rows > 0),
  monthly_report_limit INTEGER NOT NULL CHECK (monthly_report_limit > 0)
);

INSERT INTO public.billing_plans (
  plan_id, display_name, monthly_price_cents, monthly_call_limit, max_import_rows, monthly_report_limit
) VALUES
  ('free', 'Stockroom Inventory Free', 0, 50, 10, 5),
  ('pro', 'Stockroom Inventory Pro', 4900, 2000, 100, 50),
  ('team', 'Stockroom Inventory Team', 14900, 10000, 500, 250)
ON CONFLICT (plan_id) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  monthly_price_cents = EXCLUDED.monthly_price_cents,
  monthly_call_limit = EXCLUDED.monthly_call_limit,
  max_import_rows = EXCLUDED.max_import_rows,
  monthly_report_limit = EXCLUDED.monthly_report_limit;

CREATE TABLE IF NOT EXISTS public.company_subscriptions (
  org_id TEXT PRIMARY KEY REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES public.billing_plans(plan_id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'cancelled')),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  last_event_created_at BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.billing_checkout_sessions (
  session_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  initiated_by_user_id TEXT NOT NULL,
  target_plan_id TEXT NOT NULL REFERENCES public.billing_plans(plan_id),
  checkout_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'expired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.processed_stripe_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  stripe_created_at BIGINT NOT NULL DEFAULT 0,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT ON public.billing_plans TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON public.company_subscriptions TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON public.billing_checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON public.processed_stripe_events TO stockroom_app;

ALTER TABLE public.company_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_subscriptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.company_subscriptions;
CREATE POLICY tenant_isolation_policy ON public.company_subscriptions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.billing_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_checkout_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.billing_checkout_sessions;
CREATE POLICY tenant_isolation_policy ON public.billing_checkout_sessions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE OR REPLACE FUNCTION public.resolve_billing_checkout_session(p_session_id TEXT)
RETURNS TABLE(
  org_id TEXT,
  target_plan_id TEXT,
  session_status TEXT,
  tenant_tier TEXT,
  tenant_binding TEXT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT bcs.org_id,
         bcs.target_plan_id,
         bcs.status AS session_status,
         COALESCE(t.tier, 'shared') AS tenant_tier,
         COALESCE(t.database_binding, 'HYPERDRIVE') AS tenant_binding
  FROM public.billing_checkout_sessions bcs
  LEFT JOIN public.tenants t ON t.org_id = bcs.org_id
  WHERE bcs.session_id = p_session_id
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.resolve_billing_subscription_org(p_subscription_id TEXT)
RETURNS TABLE(
  org_id TEXT,
  plan_id TEXT,
  subscription_status TEXT,
  tenant_tier TEXT,
  tenant_binding TEXT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT cs.org_id,
         cs.plan_id,
         cs.status AS subscription_status,
         COALESCE(t.tier, 'shared') AS tenant_tier,
         COALESCE(t.database_binding, 'HYPERDRIVE') AS tenant_binding
  FROM public.company_subscriptions cs
  LEFT JOIN public.tenants t ON t.org_id = cs.org_id
  WHERE cs.stripe_subscription_id = p_subscription_id
     OR cs.stripe_customer_id = p_subscription_id
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.resolve_billing_checkout_session(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_billing_checkout_session(TEXT) TO stockroom_app;

REVOKE ALL ON FUNCTION public.resolve_billing_subscription_org(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_billing_subscription_org(TEXT) TO stockroom_app;
