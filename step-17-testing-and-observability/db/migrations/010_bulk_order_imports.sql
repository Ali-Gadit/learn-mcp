-- Migration 010: Bulk CSV order imports & idempotent row results (with Forced RLS)

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS import_id TEXT,
  ADD COLUMN IF NOT EXISTS import_row_number INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS orders_org_import_row_unique
  ON public.orders (org_id, import_id, import_row_number)
  WHERE import_id IS NOT NULL AND import_row_number IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  started_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused')),
  total_rows INTEGER NOT NULL CHECK (total_rows >= 0),
  done_rows INTEGER NOT NULL DEFAULT 0 CHECK (done_rows >= 0),
  failed_rows INTEGER NOT NULL DEFAULT 0 CHECK (failed_rows >= 0),
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS public.import_row_results (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number >= 1),
  outcome TEXT NOT NULL CHECK (outcome IN ('done', 'failed')),
  order_id TEXT,
  error_reason TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id, row_number)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.imports,
  public.import_row_results
TO stockroom_app;

REVOKE TRUNCATE ON
  public.imports,
  public.import_row_results
FROM PUBLIC, stockroom_app, neondb_owner;

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.imports;
CREATE POLICY tenant_isolation ON public.imports
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_row_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_row_results FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.import_row_results;
CREATE POLICY tenant_isolation ON public.import_row_results
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
