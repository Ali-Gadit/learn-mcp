-- Migration 006: Per-database tenant registry + company settings (with Forced RLS)
-- Applied identically across both the shared Neon database and every dedicated enterprise database.

CREATE TABLE IF NOT EXISTS public.tenants (
  org_id TEXT NOT NULL PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'dedicated')),
  database_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT NOT NULL PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  high_value_threshold_cents INTEGER NOT NULL DEFAULT 50000 CHECK (high_value_threshold_cents >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.tenants, public.company_settings TO stockroom_app;
REVOKE TRUNCATE ON public.tenants, public.company_settings FROM PUBLIC, stockroom_app, neondb_owner;

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.tenants;
CREATE POLICY tenant_isolation ON public.tenants
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
