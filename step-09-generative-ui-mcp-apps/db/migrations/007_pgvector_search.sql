-- Migration 007: pgvector semantic search tables, product descriptions, HNSW indexes, and Forced RLS

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INTEGER NOT NULL CHECK (line > 0),
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Populate plain-sentence descriptions for existing sample products (e.g. 'demo' company).
UPDATE public.products SET description = 'Handheld wireless 2D barcode scanner with USB charging cradle for rapid retail checkout and stockroom receiving.' WHERE product_id = 'prod-scanner' AND description = '';
UPDATE public.products SET description = 'Adhesive thermal paper barcode label roll containing 500 smudge-resistant shipping and shelf tags.' WHERE product_id = 'prod-labels' AND description = '';
UPDATE public.products SET description = 'Direct thermal desktop label printer producing crisp SKU barcodes and courier shipping labels without ink.' WHERE product_id = 'prod-printer' AND description = '';
UPDATE public.products SET description = 'Cold-chain warehouse temperature and humidity IoT rack sensor engineered to monitor refrigerated rooms, vaccines, and chilled pharmaceuticals.' WHERE product_id = 'prod-sensor' AND description = '';
UPDATE public.products SET description = 'Industrial steel floor pallet scale weighing up to 2,000 kg with digital RS-232 freight readout.' WHERE product_id = 'prod-scale' AND description = '';
UPDATE public.products SET description = 'Compact high-speed USB thermal receipt printer with auto-cutter for point-of-sale counters.' WHERE product_id = 'prod-receipt-printer' AND description = '';
UPDATE public.products SET description = 'Heavy-duty five-slot steel POS cash drawer with RJ11 kick trigger and lockable bill tray.' WHERE product_id = 'prod-drawer' AND description = '';
UPDATE public.products SET description = 'UHF RFID warehouse gate starter kit with 100 reusable pallet tags for automated dock-door inventory counts.' WHERE product_id = 'prod-rfid-kit' AND description = '';

-- HNSW cosine distance indexes for fast approximate nearest-neighbour search at scale.
CREATE INDEX IF NOT EXISTS idx_policy_passages_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_products_desc_hnsw
  ON public.products USING hnsw (description_embedding vector_cosine_ops);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.policy_documents, public.policy_passages TO stockroom_app;
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_app, neondb_owner;

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_documents;
CREATE POLICY tenant_isolation ON public.policy_documents
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_passages;
CREATE POLICY tenant_isolation ON public.policy_passages
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
