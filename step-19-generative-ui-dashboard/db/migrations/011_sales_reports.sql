-- Migration 011: Durable year-end sales report runs & Forced RLS

CREATE TABLE IF NOT EXISTS public.sales_reports (
  org_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  started_by_user_id TEXT NOT NULL,
  fiscal_year INTEGER NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2100),
  status TEXT NOT NULL CHECK (
    status IN (
      'running',
      'awaiting_approval',
      'published',
      'rejected',
      'refused',
      'timed_out',
      'failed'
    )
  ),
  current_step TEXT NOT NULL DEFAULT 'queued',
  summary_json JSONB,
  approved_by_user_id TEXT,
  approval_note TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, run_id)
);

CREATE INDEX IF NOT EXISTS idx_sales_reports_org_created
  ON public.sales_reports (org_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.sales_reports TO stockroom_app;
REVOKE TRUNCATE ON public.sales_reports FROM PUBLIC, stockroom_app, neondb_owner;

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.sales_reports;
CREATE POLICY tenant_isolation ON public.sales_reports
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
