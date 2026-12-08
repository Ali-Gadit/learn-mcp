-- Stockroom Inventory Core Schema (3NF, Multi-Tenant, Forced RLS)

CREATE TABLE IF NOT EXISTS public.tenants (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared')),
  database_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE' CHECK (database_binding IN ('HYPERDRIVE')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  default_low_stock_threshold INTEGER NOT NULL DEFAULT 15 CHECK (default_low_stock_threshold >= 0),
  large_adjustment_threshold INTEGER NOT NULL DEFAULT 50 CHECK (large_adjustment_threshold >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.suppliers (
  supplier_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  contact_email TEXT NOT NULL,
  lead_time_days INTEGER NOT NULL DEFAULT 5 CHECK (lead_time_days >= 0),
  payment_terms TEXT NOT NULL DEFAULT 'Net 30',
  notes TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.products (
  product_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  primary_supplier_id TEXT NOT NULL REFERENCES public.suppliers(supplier_id),
  unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
  stock_on_hand INTEGER NOT NULL DEFAULT 0 CHECK (stock_on_hand >= 0),
  reorder_point INTEGER NOT NULL DEFAULT 15 CHECK (reorder_point >= 0),
  reorder_quantity INTEGER NOT NULL DEFAULT 25 CHECK (reorder_quantity > 0),
  unit TEXT NOT NULL DEFAULT 'units',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, sku)
);

CREATE TABLE IF NOT EXISTS public.stock_movements (
  movement_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES public.products(product_id) ON DELETE CASCADE,
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('initial_seed', 'po_receipt', 'manual_adjustment', 'damaged', 'cycle_count')),
  reference_id TEXT,
  note TEXT NOT NULL DEFAULT '',
  recorded_by_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.purchase_orders (
  po_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  supplier_id TEXT NOT NULL REFERENCES public.suppliers(supplier_id),
  status TEXT NOT NULL CHECK (status IN ('pending_approval', 'approved', 'awaiting_delivery', 'received', 'cancelled')),
  total_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  requested_by_user_id TEXT NOT NULL,
  approved_by_user_id TEXT,
  workflow_instance_id TEXT,
  idempotency_key TEXT,
  notes TEXT NOT NULL DEFAULT '',
  expected_delivery_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.purchase_order_items (
  item_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  po_id TEXT NOT NULL REFERENCES public.purchase_orders(po_id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES public.products(product_id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
  received_quantity INTEGER NOT NULL DEFAULT 0 CHECK (received_quantity >= 0),
  UNIQUE (org_id, po_id, product_id)
);

CREATE TABLE IF NOT EXISTS public.audit_logs (
  audit_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  outcome TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_suppliers_org ON public.suppliers (org_id, active);
CREATE INDEX IF NOT EXISTS idx_products_org_stock ON public.products (org_id, stock_on_hand, reorder_point);
CREATE INDEX IF NOT EXISTS idx_stock_movements_org_prod ON public.stock_movements (org_id, product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_po_org_status ON public.purchase_orders (org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_po_items_org_po ON public.purchase_order_items (org_id, po_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_org_created ON public.audit_logs (org_id, created_at DESC);

-- Non-superuser connector role for runtime Hyperdrive queries (never BYPASSRLS)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOBYPASSRLS;
  ELSE
    ALTER ROLE stockroom_app NOBYPASSRLS;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stockroom_app;

-- Forced RLS across every business table
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'tenants',
    'company_settings',
    'suppliers',
    'products',
    'stock_movements',
    'purchase_orders',
    'purchase_order_items',
    'audit_logs'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON public.%I USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      tbl
    );
  END LOOP;
END $$;
