-- Semantic Search for Supplier Terms & Product Catalog (pgvector bge-m3 1024-dim + Forced RLS)

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.supplier_policy_passages (
  passage_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  doc_slug TEXT NOT NULL,
  doc_title TEXT NOT NULL,
  supplier_name TEXT NOT NULL DEFAULT 'General',
  line_number INTEGER NOT NULL CHECK (line_number >= 1),
  content TEXT NOT NULL,
  embedding vector(1024),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, doc_slug, line_number)
);

CREATE TABLE IF NOT EXISTS public.catalog_passages (
  passage_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES public.products(product_id) ON DELETE CASCADE,
  sku TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  embedding vector(1024),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_policy_passages_vec
  ON public.supplier_policy_passages USING ivfflat (embedding vector_cosine_ops) WITH (lists = 10);

CREATE INDEX IF NOT EXISTS idx_catalog_passages_vec
  ON public.catalog_passages USING ivfflat (embedding vector_cosine_ops) WITH (lists = 10);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.supplier_policy_passages TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.catalog_passages TO stockroom_app;

ALTER TABLE public.supplier_policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.supplier_policy_passages;
CREATE POLICY tenant_isolation_policy ON public.supplier_policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.catalog_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.catalog_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.catalog_passages;
CREATE POLICY tenant_isolation_policy ON public.catalog_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
