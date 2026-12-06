-- Migration 008: Per-company plain-data playbook fields (with Forced RLS)
-- Applied identically across shared Neon and dedicated enterprise databases.

CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id TEXT NOT NULL PRIMARY KEY,
  sales_targets TEXT NOT NULL CHECK (char_length(sales_targets) BETWEEN 1 AND 300),
  product_terms TEXT NOT NULL CHECK (char_length(product_terms) BETWEEN 1 AND 300),
  signoff_steps TEXT NOT NULL CHECK (char_length(signoff_steps) BETWEEN 1 AND 300),
  updated_by_user_id TEXT NOT NULL DEFAULT 'system',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON public.company_playbooks FROM PUBLIC, stockroom_app, neondb_owner;

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.company_playbooks;
CREATE POLICY tenant_isolation ON public.company_playbooks
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
